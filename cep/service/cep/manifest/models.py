"""Manifest 账本记录的数据契约（cep.manifest.models）。

字段严格对齐 08 文档「阶段 6：Manifest 节选」，并服从 V3.2 的两条硬约束：

    原则 7（Engine 不自算 token）：除 RuntimeUsage 之外，任何模型都不带 token 类
    数值字段；RuntimeUsage 的 input_tokens 只允许由 Runtime 或模型网关回写，
    CEP 只记录、不计算。为防误用，装载前会显式拦截 token、estimate 一类未知
    字段名并给出中文说明，而不是抛 pydantic 的通用报错。
    原则 6（能力供给）：Manifest 记录的是「预载了哪些稳定段、供给了哪些工具」，
    业务数据原文不进记录，因此本模块里没有 Fragment 或任何业务数据字段。

为什么 BudgetDeclaredRecord 与 RuntimeUsage 是两个类型：
    budget_declared 是 Spec 声明的上限，属于「意图」；runtime_usage 是调用后
    网关回写的实测值，属于「事实」。两者混进一个类型后，审计时便分不清某个
    数字是 CEP 声明的还是运行时测到的，而消除这种双口径正是 V3.2 的目的。

为什么 hash 要排除 ts 与 hash 自身：
    ts 是落盘时刻，hash 是内容摘要。若摘要覆盖 ts，则两条内容相同、只是落盘
    时刻不同的记录会得到不同摘要，无法用于「同一事实是否被改写」的判断；若
    覆盖 hash 自身，则形成自引用。因此摘要只覆盖业务字段。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping
from datetime import date, datetime, timedelta, timezone
from typing import Any, Final
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

__all__ = [
    "MANIFEST_TIMEZONE_NAME",
    "RUNTIME_USAGE_EVENT",
    "OUTCOMES",
    "FORBIDDEN_ESTIMATE_FIELD_HINTS",
    "check_manifest_id",
    "now_iso",
    "parse_ts",
    "local_date_of",
    "content_digest",
    "is_event_line",
    "is_runtime_usage_event",
    "PreloadedEntry",
    "ToolSupplied",
    "BudgetDeclaredRecord",
    "RuntimeUsage",
    "LatencyMs",
    "ManifestRecord",
]

#: Manifest 时间戳与日期分目录统一使用的时区。
#:
#: 分目录（按日期）与记录时间戳（ISO 8601）必须共用同一时区，否则跨零点的记录
#: 会落到与自身时间戳不同的日期目录里，按日期检索就会出现「记录不在自己的目录」。
MANIFEST_TIMEZONE_NAME: Final[str] = "Asia/Shanghai"

try:
    _MANIFEST_TZ: timezone | ZoneInfo = ZoneInfo(MANIFEST_TIMEZONE_NAME)
except (ZoneInfoNotFoundError, KeyError):  # pragma: no cover - 精简镜像可能无 tzdata
    # 上海自 1991 年起不再使用夏令时，固定 +08:00 与真实时区完全等价，
    # 因此缺少 tzdata 时退化为固定偏移不会产生任何时间歧义。
    _MANIFEST_TZ = timezone(timedelta(hours=8), MANIFEST_TIMEZONE_NAME)

#: 回写运行时用量的账本事件类型。
RUNTIME_USAGE_EVENT: Final[str] = "runtime_usage"

#: outcome 的固定词表。词表固定才能保证按结果聚合时不需要额外归一化。
OUTCOMES: Final[tuple[str, ...]] = ("success", "degraded", "blocked")

#: 记录里禁止出现的字段名片段（小写比较）。
#:
#: 这些片段都指向「CEP 自己算了一份用量」这件事。检查只作用于模型声明之外的
#: 未知键：runtime_usage 是声明字段，其内部 input_tokens 属于网关回写值，
#: 不能被这条规则误伤。
FORBIDDEN_ESTIMATE_FIELD_HINTS: Final[tuple[str, ...]] = (
    "token",
    "estimate",
    "estimated",
    "char_count",
    "char_length",
    "usage",
)

#: manifest_id 中禁止出现的字符：它们会让「标识即文件名」的约定被路径穿越破坏。
_FORBIDDEN_ID_CHARS: Final[tuple[str, ...]] = ("/", "\\", "\x00")

#: 摘要字段与时间戳字段名：计算内容摘要时必须排除。
_DIGEST_EXCLUDED_KEYS: Final[frozenset[str]] = frozenset({"hash", "ts"})


def _reject_estimate_field_names(
    data: Any,
    *,
    known: frozenset[str],
    scope: str,
) -> Any:
    """拦截「CEP 自算用量」一类的字段名，并给出可执行的中文说明。

    参数:
        data: 待装载的原始输入；非映射类型（例如已是模型实例）直接放行。
        known: 该模型声明的合法字段名集合。
        scope: 出错位置的中文描述，用于拼装错误信息。

    返回:
        原样返回输入，交由后续校验继续处理。

    异常:
        ValueError: 出现命中禁止片段的未知字段名时抛出。
    """

    if not isinstance(data, Mapping):
        return data

    hits = sorted(
        str(key)
        for key in data
        if str(key) not in known
        and any(hint in str(key).lower() for hint in FORBIDDEN_ESTIMATE_FIELD_HINTS)
    )
    if hits:
        raise ValueError(
            f"{scope} 不接受与 token 用量相关的字段：{'、'.join(hits)}。"
            "V3.2 原则 7 规定 Engine 不自算 token：budget_declared 只记录 Spec "
            "声明的上限，实际用量由 Runtime 或模型网关在调用后回写 runtime_usage，"
            "CEP 只记录不计算。若确需记录实测值，请走 ManifestWriter 的回写事件"
        )

    return data


class _StrictRecord(BaseModel):
    """账本内所有结构体的公共基类：禁止额外字段，并统一拦截用量字段名。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    @model_validator(mode="before")
    @classmethod
    def _check_field_names(cls, data: Any) -> Any:
        """装载前先给出「不许自算 token」的针对性提示，再交给 pydantic 校验。"""

        return _reject_estimate_field_names(
            data,
            known=frozenset(cls.model_fields),
            scope=cls.__name__,
        )


def check_manifest_id(manifest_id: str) -> str:
    """校验 manifest_id 可以直接充当文件名，返回原值。

    manifest_id 同时是账本文件名，因此不允许出现路径分隔符与上跳片段：
    否则「同一标识对应同一文件」的约定会被路径穿越打破，写入可能落到账本
    根目录之外。

    参数:
        manifest_id: 待校验的标识。

    返回:
        原样返回该标识。

    异常:
        ValueError: 标识为空、含路径分隔符或含上跳片段时抛出。
    """

    if not manifest_id:
        raise ValueError(
            "manifest_id 不能为空：它是账本的文件名与检索主键，"
            "空值会让所有记录挤进同一个无法索引的位置"
        )
    if ".." in manifest_id or any(char in manifest_id for char in _FORBIDDEN_ID_CHARS):
        raise ValueError(
            f"manifest_id 不能包含路径分隔符、空字符或上跳片段，当前值：{manifest_id}。"
            "标识直接充当账本文件名，含这些字符会让写入越过账本根目录"
        )
    return manifest_id


def now_iso() -> str:
    """返回当前时刻的 ISO 8601 字符串（带时区偏移，精确到微秒）。

    使用微秒而不是秒，是为了让同秒内连续落盘的多条记录仍可按时间戳排序。
    """

    return datetime.now(_MANIFEST_TZ).isoformat(timespec="microseconds")


def parse_ts(value: str) -> datetime:
    """把 ISO 8601 时间戳解析为带时区的 datetime。

    参数:
        value: 待解析的时间戳字符串；允许以 Z 结尾表示 UTC。

    返回:
        带时区信息的 datetime。

    异常:
        ValueError: 不是合法 ISO 8601，或缺少时区偏移。
    """

    text = value.strip()
    if not text:
        raise ValueError(
            "时间戳不能为空：Manifest 的 ts 是检索与审计的时间锚点，"
            "缺失后无法回答「这次组装发生在什么时候」"
        )
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00") if text.endswith("Z") else text)
    except ValueError as exc:
        raise ValueError(f"时间戳不是合法的 ISO 8601 字符串，当前值：{value}") from exc
    if parsed.tzinfo is None:
        raise ValueError(
            f"时间戳必须带时区偏移，当前值：{value}。"
            "不带偏移的时间在不同时区的机器上会被解释成不同时刻，"
            "跨机器检索时顺序会错乱"
        )
    return parsed


def local_date_of(ts: str) -> date:
    """把时间戳换算成 Manifest 统一时区下的日期，用于日期分目录与按日检索。"""

    return parse_ts(ts).astimezone(_MANIFEST_TZ).date()


def content_digest(payload: Mapping[str, Any] | BaseModel) -> str:
    """计算记录内容的摘要，返回形如 sha256:十六进制的字符串。

    摘要覆盖除 hash 与 ts 之外的全部字段，序列化参数与 JSONL 落盘一致
    （ensure_ascii=False、separators 紧凑、sort_keys 排序），因此同样的内容
    在任何机器、任何字典插入顺序下都得到同一个摘要。

    参数:
        payload: 一条记录的字典表示，或任意账本模型实例。
            【契约】传字典时，必须是本模块模型 model_dump(mode="json") 的结果，
            不能是手工拼的原始值。摘要按落盘字节算，而模型会把字段归一化
            （例如 float 字段的 1 变成 1.0、枚举变成值），手拼的字典与归一化
            后的结果序列化不同，算出的摘要与 verify_digest 永远对不上。

    返回:
        sha256: 前缀加小写十六进制摘要。
    """

    if isinstance(payload, BaseModel):
        data: dict[str, Any] = payload.model_dump(mode="json")
    else:
        data = dict(payload)

    stripped = {key: value for key, value in data.items() if key not in _DIGEST_EXCLUDED_KEYS}
    canonical = json.dumps(
        stripped,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    )
    return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def is_event_line(line: Mapping[str, Any]) -> bool:
    """判断一行 JSONL 是回写事件还是主记录。

    账本约定：只有事件行带 event 字段；主记录由 ManifestRecord 的 extra=forbid
    保证写不进 event，因此这个判据不会把主记录误判成事件。
    """

    return "event" in line


def is_runtime_usage_event(line: Mapping[str, Any]) -> bool:
    """判断一行是否是运行时用量回写事件。"""

    return line.get("event") == RUNTIME_USAGE_EVENT


class PreloadedEntry(_StrictRecord):
    """一条被预载进 Bundle 的稳定段。

    属性:
        section: 段名，与 Spec 声明的段名一一对应（如 role_and_constraints）。
        source: 该稳定段的来源标识；为 None 表示尚无可追溯出处。
        reason: 预载理由，稳定段固定为 stable。
    """

    section: str = Field(min_length=1, description="稳定段名，与 Spec 声明一致")
    source: str | None = Field(
        default=None,
        description="该稳定段的来源标识，例如 spec://timeliness-analysis@1.0.0#stable",
    )
    reason: str = Field(
        default="stable",
        min_length=1,
        description="预载理由；稳定段固定为 stable",
    )


class ToolSupplied(_StrictRecord):
    """一个下发给 Agent 的只读工具及其约束与鉴权声明。

    属性:
        name: 工具名，即 Agent 侧看到的可调用名称。
        constraints: 调用约束，指标类工具会带口径三键（measure、definition_version 等）。
        authz: 鉴权声明，含 scope 与 readonly，只读约束在此体现。
    """

    name: str = Field(min_length=1, description="工具名")
    constraints: dict[str, Any] = Field(
        default_factory=dict,
        description="调用约束，原样记录下发给 Agent 的内容",
    )
    authz: dict[str, Any] = Field(
        default_factory=dict,
        description="鉴权声明，含 scope 与 readonly",
    )


class BudgetDeclaredRecord(_StrictRecord):
    """本次组装声明的上下文预算上限（属于意图，不是用量）。

    属性:
        max_input: Spec 声明的输入预算上限。
        output_reserve: 为模型输出预留的额度，必须小于 max_input。
        degrade_order: Spec 声明的降级顺序，供 Runtime 报超窗时按序裁剪。
    """

    max_input: int = Field(gt=0, description="Spec 声明的输入预算上限")
    output_reserve: int = Field(ge=0, description="Spec 声明的输出预留额度")
    degrade_order: list[str] = Field(
        default_factory=list,
        description="Spec 声明的降级顺序",
    )

    @model_validator(mode="after")
    def _check_reserve(self) -> BudgetDeclaredRecord:
        """output_reserve 必须严格小于 max_input，与 Spec 侧校验保持一致。

        记录层重复这一条，是因为 Manifest 可能由调用方直接构造：若允许两个额度
        重叠，审计时会把「预留输出」误读成「可用输入」的一部分。
        """

        if self.max_input <= self.output_reserve:
            raise ValueError(
                f"budget_declared.max_input（{self.max_input}）必须大于 "
                f"output_reserve（{self.output_reserve}）：两者互不重叠，"
                "预留输出不能占用输入额度"
            )
        return self


class RuntimeUsage(_StrictRecord):
    """Runtime 或模型网关在调用后回写的实际 token 用量。

    字段来源（这条是整条约束的关键，改动前请先读 V3.2 原则 7）:
        input_tokens 的值只能由 Runtime 或模型网关在真实调用之后写入，
        通常经 ManifestWriter.attach_runtime_usage 以追加事件的形式落到账本。
        CEP 自己绝不计算、绝不估算这个数值——Engine 不调 LLM 完成组装，
        自建 tokenizer 只会与计费侧形成双口径。

    因此本类没有、也不允许新增任何「CEP 侧估算」字段：CEP 侧唯一合法的时间点
    是「收到网关回报」，在此之前 runtime_usage 保持为 None。

    属性:
        input_tokens: 网关或 Runtime 实测的输入用量，计费侧权威值。
        source: 回写方标识，例如 model_gateway。
        measured_by: 计量实现标识，例如 claude-agent-sdk。
    """

    input_tokens: int = Field(
        ge=0,
        description=(
            "输入用量实测值，只能由 Runtime 或模型网关回写（计费侧权威值），"
            "CEP 不自算、不估算"
        ),
    )
    source: str = Field(
        min_length=1,
        description="回写方标识，例如 model_gateway",
    )
    measured_by: str = Field(
        min_length=1,
        description="计量实现标识，例如 claude-agent-sdk",
    )


class LatencyMs(_StrictRecord):
    """本次组装的各阶段耗时（毫秒）。

    用浮点而不是整数：这三个阶段全是进程内纯内存操作，实测在亚毫秒量级。
    取整会把它们全部压成 0，于是账本里有一组永远为 0 的耗时字段——有字段但
    没有值，比没有字段更糟，因为读的人会以为「已经测过了，就是很快」。
    保留三位小数后 0.042 这样的真实量级就能看出来。

    属性:
        resolve: 阶段 1 场景解析耗时。
        route: 阶段 3 语义路由耗时。
        build: 阶段 4 上下文组装耗时。
        total: 端到端总耗时。
    """

    resolve: float = Field(default=0.0, ge=0, description="场景解析耗时，毫秒，保留三位小数")
    route: float = Field(default=0.0, ge=0, description="语义路由耗时，毫秒，保留三位小数")
    build: float = Field(default=0.0, ge=0, description="上下文组装耗时，毫秒，保留三位小数")
    total: float = Field(default=0.0, ge=0, description="端到端总耗时，毫秒，保留三位小数")

    @staticmethod
    def from_timings(*, resolve: float, route: float, build: float, total: float) -> LatencyMs:
        """把秒为单位的实测耗时换算成毫秒并保留三位小数。

        统一在这里换算，避免各调用点各写一遍 round 而出现口径不一致
        （有人保留两位、有人保留四位，账本里的数字就不可横向比较）。
        """

        return LatencyMs(
            resolve=round(resolve * 1000, 3),
            route=round(route * 1000, 3),
            build=round(build * 1000, 3),
            total=round(total * 1000, 3),
        )

    @model_validator(mode="after")
    def _check_total(self) -> LatencyMs:
        """总耗时不得小于各阶段耗时之和。

        三个阶段在本流水线里是顺序执行的，总和是总耗时的下界。允许总耗时更小，
        等于允许一份自相矛盾的耗时记录进入账本，事后按耗时做容量分析时结论会失真。
        """

        stages = self.resolve + self.route + self.build
        # 四项各自 round 到三位小数，相加后的误差最多是四项各半个末位。
        # 不留这点余量，真实的「total 略小于分项之和」会被误判成矛盾记录——
        # 那不是数据错了，是四次独立取整的必然结果。
        tolerance = 1e-3 * len(("resolve", "route", "build", "total")) / 2
        if self.total + tolerance < stages:
            raise ValueError(
                f"latency_ms.total（{self.total}）不能小于各阶段耗时之和（{stages}）："
                "三个阶段顺序执行，总耗时必然不小于分项之和。"
                f"已按取整容差 {tolerance} 放宽，超出说明记录本身矛盾"
            )
        return self


class ManifestRecord(_StrictRecord):
    """一次正式组装留下的账本记录。

    Manifest 只追加不覆盖：任何后到的信息（如运行时用量）都以回写事件追加到
    同一文件，绝不回改已有行。因此本模型描述的是「落盘那一刻的事实」。

    属性:
        manifest_id: 本次组装的记录标识，同时是账本文件名。
        bundle_id: 关联的上下文包标识。
        spec_version: 本次锁定的 Spec 版本。
        profile: 场景名，便于按场景检索。
        principal_ref: 请求主体引用，例如 sub:u-chenxf@sf。
        resolved_by: 场景解析命中的优先级层级，让「为什么走这个场景」可追溯。
        preloaded: 预载的稳定段清单。
        tools_supplied: 下发给 Agent 的只读工具清单。
        decisions: 决策留痕，如 route 与 degraded。
        conflicts: 口径冲突与缺失留痕，不阻断分析。
        dropped: 被剔除的来源及原因，供审计。
        budget_declared: Spec 声明的预算上限，不是用量。
        runtime_usage: 网关回写的实测用量；落盘时通常为 None，事后以事件回写。
        latency_ms: 各阶段耗时。
        outcome: 本次组装结果，取 success、degraded、blocked 之一。
        error: 拦截原因（错误码与说明），仅非 success 时出现。
        hash: 该记录内容的 sha256 摘要，计算时排除 hash 与 ts。
        ts: 落盘时刻的 ISO 8601 时间戳，带时区。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    manifest_id: str = Field(
        min_length=1,
        description="本次组装的记录标识，同时是账本文件名",
    )
    bundle_id: str = Field(min_length=1, description="关联的上下文包标识")
    spec_version: str = Field(min_length=1, description="本次锁定的 Spec 版本")
    profile: str = Field(min_length=1, description="场景名，便于按场景检索")
    principal_ref: str = Field(min_length=1, description="请求主体引用")
    resolved_by: str = Field(
        min_length=1,
        description="场景解析命中的优先级层级，取值来自 ResolvedBy",
    )
    preloaded: list[PreloadedEntry] = Field(
        default_factory=list,
        description="预载的稳定段清单",
    )
    tools_supplied: list[ToolSupplied] = Field(
        default_factory=list,
        description="下发给 Agent 的只读工具清单",
    )
    decisions: dict[str, Any] = Field(
        default_factory=dict,
        description="决策留痕，例如 route 与 degraded",
    )
    conflicts: list[dict[str, Any]] = Field(
        default_factory=list,
        description="口径冲突与缺失留痕",
    )
    dropped: list[dict[str, Any]] = Field(
        default_factory=list,
        description="被剔除的来源及原因",
    )
    budget_declared: BudgetDeclaredRecord = Field(
        description="Spec 声明的预算上限，不是用量",
    )
    runtime_usage: RuntimeUsage | None = Field(
        default=None,
        description="网关回写的实测用量；落盘时通常为 None，事后以事件回写",
    )
    latency_ms: LatencyMs = Field(
        default_factory=LatencyMs,
        description="各阶段耗时，毫秒",
    )
    outcome: str = Field(
        default="success",
        description="本次组装结果：success、degraded 或 blocked",
    )
    error: dict[str, Any] | None = Field(
        default=None,
        description="拦截原因，含错误码与说明，仅非 success 时出现",
    )
    hash: str = Field(
        min_length=1,
        description="记录内容摘要，形如 sha256:十六进制，计算时排除 hash 与 ts",
    )
    ts: str = Field(
        min_length=1,
        description="落盘时刻的 ISO 8601 时间戳，带时区偏移",
    )

    @field_validator("manifest_id")
    @classmethod
    def _check_id(cls, value: str) -> str:
        """标识必须能直接充当文件名。"""

        return check_manifest_id(value)

    @field_validator("outcome")
    @classmethod
    def _check_outcome(cls, value: str) -> str:
        """结果必须取固定词表内的值。"""

        if value not in OUTCOMES:
            raise ValueError(
                f"outcome 必须为 {'、'.join(OUTCOMES)} 之一，当前值：{value}。"
                "词表固定才能按结果聚合统计成功率与降级率"
            )
        return value

    @field_validator("ts")
    @classmethod
    def _check_ts(cls, value: str) -> str:
        """时间戳必须是带时区的 ISO 8601，否则按时间检索会失真。"""

        parse_ts(value)
        return value

    @model_validator(mode="after")
    def _check_error_consistency(self) -> ManifestRecord:
        """error 与 outcome 必须自洽，避免出现「成功但有拦截原因」这类记录。"""

        if self.outcome == "blocked" and self.error is None:
            raise ValueError(
                "outcome 为 blocked 时必须提供 error："
                "阻断结论若不写明错误码与说明，审计时无法回答「为什么这次没有产出」"
            )
        if self.outcome == "success" and self.error is not None:
            raise ValueError(
                "outcome 为 success 时不允许携带 error："
                "成功与拦截原因同时出现，会让账本对同一次组装给出两种结论"
            )
        return self

    def verify_digest(self) -> bool:
        """校验本条记录的 hash 是否与内容一致。

        返回:
            True 表示摘要与内容吻合；False 表示记录在落盘后被改写过，或摘要
            不是按本模块的规则算出来的。

        说明:
            这是可选的完整性检查，读取层不会强制调用：账本是追加式的，历史
            记录的摘要一旦对不上，调用方通常需要的是「把差异报出来」，而不是
            让整条检索直接失败。
        """

        return content_digest(self) == self.hash

    def to_jsonl_line(self) -> str:
        """序列化为规范化单行 JSON（不含换行符）。

        序列化参数：ensure_ascii=False 保证中文原样落盘，separators 去掉多余
        空格，sort_keys 固定键序，因此同一内容在任何机器上都得到同一行字节，
        便于行级 diff 与摘录复核。
        """

        return json.dumps(
            self.model_dump(mode="json"),
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        )

    @staticmethod
    def from_jsonl_line(line: str) -> ManifestRecord:
        """从一行 JSONL 还原记录。

        参数:
            line: 单行 JSON 文本，允许首尾空白。

        返回:
            校验通过的 ManifestRecord。

        异常:
            ValueError: 空行、不是合法 JSON、含额外字段、或该行实际是回写事件。
        """

        text = line.strip()
        if not text:
            raise ValueError(
                "空行不是合法的 Manifest 记录：账本只允许主记录行与回写事件行"
            )
        try:
            payload = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValueError(
                f"该行不是合法 JSON（第 {exc.colno} 列）：{exc.msg}"
            ) from exc
        if not isinstance(payload, dict):
            raise ValueError(
                f"该行不是 JSON 对象，而是 {type(payload).__name__}："
                "Manifest 记录必须是对象"
            )
        if is_event_line(payload):
            raise ValueError(
                f"该行是账本事件（event={payload.get('event')}），不是主记录："
                "请用 ManifestReader 读取，由它负责把事件合并进记录视图"
            )
        return ManifestRecord.model_validate(payload)

"""场景解析的意图规则：把任务里的关键词与实体确定性地映射到 Profile。

设计约束（对齐 V3.2 与 08 文档「阶段 0 场景解析的优先级链」）：

    - 只做关键词子串匹配与实体子串匹配，不调模型、不用向量。同一任务必须
      每次解析出同一结果，Manifest 才可回放；
    - 规则文件里 status 为 planned 的条目只登记「将来复用哪个场景」，不参与命中。
      这样配置评审能区分「漏建 Profile」与「有意排期」，不会静默指向不存在的场景；
    - 命中顺序完全由确定性规则决定：先按 priority 降序，同 priority 保持规则文件里
      的书写顺序。这一条依赖 Python sorted 的稳定性，不要改成先塞集合或字典再遍历，
      否则同优先级规则的先后会随哈希种子变化，解析结果不可复现。

规则文件的结构（config/rules/intent-rules.yaml）：

    apiVersion: cep/v3
    kind: IntentRules
    note: 规则按 priority 降序匹配；同分时按规则文件顺序
    rules:
      - profile: timeliness-analysis
        status: active
        keywords: [时效, 转运, 延误]
        entities: [华南区域, 转运中心]
        priority: 100

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, Final

import yaml
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    ValidationInfo,
    field_validator,
)

from ..core.errors import CEPError, CEPErrorCode

__all__ = [
    "RULES_API_VERSION",
    "RULES_KIND",
    "ACTIVE_STATUS",
    "KNOWN_STATUSES",
    "IntentRule",
    "IntentRuleSet",
]

#: 规则文件要求的 API 版本，与 ContextSpec 的 V7 同源（均为 cep/v3）。
RULES_API_VERSION: Final[str] = "cep/v3"

#: 规则文件的资源类型。写错类型说明拿错了文件（例如误传了 Spec），必须报错。
RULES_KIND: Final[str] = "IntentRules"

#: 参与命中的状态。其余状态（planned 等）只登记复用方向，不进入候选项。
ACTIVE_STATUS: Final[str] = "active"

#: 规则文件允许出现的状态取值。
#:
#: 刻意限定为两个已知取值：状态拼写错误（例如 activ）若被放过，该规则会被
#: 静默过滤，表现为「明明配了规则却永远不命中」，属于最难排查的一类配置错误。
KNOWN_STATUSES: Final[frozenset[str]] = frozenset({"active", "planned"})

#: 规则文件允许出现的顶层字段。多出的字段一律报错而不是静默忽略：
#: 拼写错误的键不会生效，却会让使用者以为规则已经起作用。
ALLOWED_TOP_KEYS: Final[frozenset[str]] = frozenset(
    {"apiVersion", "kind", "note", "rules"}
)


def _validate_patterns(value: list[str], field_name: str) -> list[str]:
    """校验并规范化一组匹配模式（关键词与实体共用，合法性要求一致）。

    规则:
        - 逐项去掉首尾空白，空串直接拒绝：空模式是任意文本的子串，
          会让该规则无条件命中；
        - 拒绝英文逗号：规则串以英文逗号分隔命中项（如 keyword:时效,转运），
          模式自身带逗号会让 Manifest 里的审计记录无法还原；
        - 拒绝重复项：重复项会同时抬高分母与命中数，使打分失真。

    参数:
        value: 原始模式列表。
        field_name: 字段名，仅用于拼装可定位的中文错误信息。

    返回:
        去空白后的新列表，保持书写顺序。

    异常:
        ValueError: 出现空串、英文逗号或重复项时抛出。
    """

    stripped = [item.strip() for item in value]

    seen: set[str] = set()
    duplicates: list[str] = []
    for item in stripped:
        if not item:
            raise ValueError(
                f"{field_name} 不允许出现空字符串：空模式是任意文本的子串，"
                "会让该规则对所有任务无条件命中，等于绕过场景解析"
            )
        if "," in item:
            raise ValueError(
                f"{field_name} 里的条目 {item} 含有英文逗号：规则串以英文逗号"
                "分隔命中项（例如 keyword:时效,转运），模式自带逗号会让"
                "Manifest 中的审计记录无法还原为原始命中列表"
            )
        if item in seen:
            duplicates.append(item)
        seen.add(item)

    if duplicates:
        raise ValueError(
            f"{field_name} 存在重复条目：{'、'.join(duplicates)}。"
            "重复项会同时抬高分母与命中数，使 score 失真且无法解释，"
            "请合并为一条"
        )

    return stripped


class IntentRule(BaseModel):
    """一条意图规则：把一组关键词与实体映射到一个 Profile。

    profile 是规则的输出（场景名，必须与 Spec 的 metadata.name 一致）；
    keywords 与 entities 是规则的输入信号；priority 只用于候选排序与同分裁决，
    不单独构成命中依据（没有任何关键词或实体命中的规则不产生候选）。

    属性:
        profile: 目标场景名，例如 timeliness-analysis。
        status: 生命周期状态，active 参与命中，planned 只登记复用方向。
        keywords: 关键词列表，子串命中。
        entities: 实体列表，子串命中；用于二次确认区域、节点等范围。
        priority: 规则优先级，数值越大越优先。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    profile: str = Field(
        min_length=1,
        description="目标场景名，必须与 Spec 的 metadata.name 一致",
    )
    status: str = Field(
        default=ACTIVE_STATUS,
        description="生命周期状态：active 参与命中，planned 只登记复用方向",
    )
    keywords: list[str] = Field(
        default_factory=list,
        description="关键词列表，对任务文本做子串命中",
    )
    entities: list[str] = Field(
        default_factory=list,
        description="实体列表，对任务文本做子串命中，用于确认区域与节点范围",
    )
    priority: int = Field(
        default=0,
        description="规则优先级，数值越大越优先；参与排序与打分加成",
    )

    @field_validator("status")
    @classmethod
    def _check_status(cls, value: str) -> str:
        """校验状态取值，避免拼写错误导致规则被静默过滤。"""

        if value not in KNOWN_STATUSES:
            raise ValueError(
                f"status 只能是 {'、'.join(sorted(KNOWN_STATUSES))}，当前值：{value}。"
                "状态拼写错误会让规则被静默过滤，表现为配置了规则却永远不命中"
            )
        return value

    @field_validator("keywords", "entities")
    @classmethod
    def _check_patterns(cls, value: list[str], info: ValidationInfo) -> list[str]:
        """校验关键词与实体列表，规则见 _validate_patterns。"""

        return _validate_patterns(value, str(info.field_name))

    @property
    def is_active(self) -> bool:
        """是否参与命中。"""

        return self.status == ACTIVE_STATUS


class IntentRuleSet:
    """一组已完成校验并按优先级排好序的意图规则。

    集合只持有 active 规则（按 priority 降序、同优先级保持文件顺序），
    被过滤掉的 planned 规则仍保留在 inactive_rules 中，供 validate 与 explain
    说明「这条规则为什么没参与命中」，而不是让它凭空消失。
    """

    def __init__(self, rules: Sequence[IntentRule]) -> None:
        """过滤非 active 规则并稳定排序。

        参数:
            rules: 原始规则序列，顺序即规则文件中的书写顺序。

        注意:
            这里只做过滤与排序，不重复做 pydantic 校验——调用方（from_file）
            已保证每条规则都是通过校验的 IntentRule 实例。
        """

        declared = list(rules)
        active = [rule for rule in declared if rule.is_active]

        # sorted 是稳定排序，因此同 priority 的规则会保持文件书写顺序；
        # 用 -priority 而不是 reverse=True，是为了让「升序键 + 稳定排序」的
        # 意图在代码上一眼可见，避免后来者误改成 reverse 后同分顺序被翻转。
        ordered = sorted(active, key=lambda rule: -rule.priority)

        self._rules: tuple[IntentRule, ...] = tuple(ordered)
        self._inactive: tuple[IntentRule, ...] = tuple(
            rule for rule in declared if not rule.is_active
        )

    @property
    def rules(self) -> tuple[IntentRule, ...]:
        """参与命中的规则，按 priority 降序、同优先级按文件顺序。"""

        return self._rules

    @property
    def inactive_rules(self) -> tuple[IntentRule, ...]:
        """未参与命中的规则（planned 等），仅用于审计与解释。"""

        return self._inactive

    def __len__(self) -> int:
        """参与命中的规则条数。"""

        return len(self._rules)

    @classmethod
    def from_file(cls, path: Path) -> IntentRuleSet:
        """从 YAML 规则文件装载规则集。

        参数:
            path: 规则文件路径，通常是 config/rules/intent-rules.yaml。

        返回:
            已完成校验、过滤与排序的规则集。

        异常:
            CEPError: 文件不存在或不可读、YAML 语法错误、顶层结构或字段非法。
                统一用 SPEC_VERSION_INVALID：规则文件是场景解析的唯一依据，
                读不出可用规则时任何任务都无法确定性映射到 Profile，
                此时必须 Fail Closed，而不是按零规则继续跑。
        """

        target = Path(path)
        try:
            text = target.read_text(encoding="utf-8")
        except OSError as exc:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"无法读取场景解析规则文件 {target}：{exc.strerror or exc}。"
                "规则文件是场景解析的唯一依据，缺失时任何任务都无法确定性映射到"
                " Profile，因此立即失败而不是按零规则继续解析",
                details={"path": str(target), "reason": "read_failed"},
            ) from exc

        try:
            raw = yaml.safe_load(text)
        except yaml.YAMLError as exc:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"场景解析规则文件 {target} 的 YAML 语法错误：{exc}。"
                "请修正缩进或引号后重新装载",
                details={"path": str(target), "reason": "yaml_syntax_error"},
            ) from exc

        return cls(_parse_rules(raw, target))


def _parse_rules(raw: Any, source: Path) -> list[IntentRule]:
    """把 safe_load 的结果解析为规则列表，并把所有结构问题翻译成中文错误。

    参数:
        raw: yaml.safe_load 的返回值。
        source: 文件路径，仅用于错误信息与审计字段。

    返回:
        通过校验的 IntentRule 列表，顺序与文件一致（过滤排序由 IntentRuleSet 负责）。

    异常:
        CEPError: 顶层不是映射、出现未知字段、apiVersion 或 kind 不符、
            rules 缺失或不是列表、任一规则校验失败。
    """

    if not isinstance(raw, Mapping):
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"场景解析规则文件 {source} 的顶层必须是键值映射，"
            f"当前解析结果为 {type(raw).__name__}。空文件或纯列表都无法表达"
            " apiVersion、kind 与 rules 三个必需结构",
            details={"path": str(source), "reason": "top_level_not_mapping"},
        )

    unknown = sorted(set(raw) - ALLOWED_TOP_KEYS)
    if unknown:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"场景解析规则文件 {source} 出现未知顶层字段：{'、'.join(unknown)}。"
            f"允许的字段为 {'、'.join(sorted(ALLOWED_TOP_KEYS))}："
            "未知字段不会生效却会让人误以为配置已起效，因此直接报错",
            details={
                "path": str(source),
                "reason": "unknown_top_keys",
                "unknown": unknown,
            },
        )

    if raw.get("apiVersion") != RULES_API_VERSION:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"场景解析规则文件 {source} 的 apiVersion 必须是 {RULES_API_VERSION}，"
            f"当前值：{raw.get('apiVersion')}。版本不一致说明规则是按旧契约写的，"
            "字段语义可能已经变化，禁止按当前契约强行解析",
            details={"path": str(source), "reason": "api_version_mismatch"},
        )

    if raw.get("kind") != RULES_KIND:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"场景解析规则文件 {source} 的 kind 必须是 {RULES_KIND}，"
            f"当前值：{raw.get('kind')}。类型不符通常意味着传错了文件",
            details={"path": str(source), "reason": "kind_mismatch"},
        )

    if "rules" not in raw:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"场景解析规则文件 {source} 缺少 rules 字段。规则文件没有规则等于"
            "场景解析永远零命中，必须在装载阶段就暴露，而不是等到请求时才失败",
            details={"path": str(source), "reason": "rules_missing"},
        )

    items = raw["rules"]
    if not isinstance(items, list):
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"场景解析规则文件 {source} 的 rules 必须是列表，"
            f"当前为 {type(items).__name__}",
            details={"path": str(source), "reason": "rules_not_list"},
        )

    rules: list[IntentRule] = []
    for index, item in enumerate(items):
        try:
            rules.append(IntentRule.model_validate(item))
        except ValidationError as exc:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"场景解析规则文件 {source} 的第 {index + 1} 条规则校验失败："
                f"{_format_errors(exc)}。规则错误会让该场景静默失去命中能力，"
                "必须修正后重新装载",
                details={
                    "path": str(source),
                    "reason": "rule_invalid",
                    "index": index,
                    "errors": _brief_errors(exc),
                },
            ) from exc

    return rules


def _format_errors(exc: ValidationError) -> str:
    """把 pydantic 校验错误拼成一句中文可读的说明。"""

    parts: list[str] = []
    for error in exc.errors(include_url=False):
        location = ".".join(str(item) for item in error.get("loc", ()))
        parts.append(f"{location}：{error.get('msg', '')}")
    return "；".join(parts)


def _brief_errors(exc: ValidationError) -> list[dict[str, Any]]:
    """抽取可 JSON 序列化的错误摘要（去掉 ctx 里的异常对象与文档链接）。"""

    return [
        {
            "loc": [str(item) for item in error.get("loc", ())],
            "msg": str(error.get("msg", "")),
            "type": str(error.get("type", "")),
        }
        for error in exc.errors(include_url=False)
    ]

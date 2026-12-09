"""Provider 的公共契约与夹具型实现的公共骨架。

本模块回答两个问题：一个 Provider 对外长什么样（Provider 协议），
以及「读 YAML 夹具、按 scope 放行、按规则筛条目、量真实耗时」这套公共流程
怎么写才不会在三个实现里各漂移一份（FixtureProvider）。

为什么 Provider 不预取数据塞进 Bundle（约束 C2）：
    能力供给模式下，Provider 是「Agent 主模型 just-in-time 调工具时」的后端，
    不是 CEP 预取数据的通道。阶段 4 只把工具名与口径约束打进 Bundle.tools，
    业务数据原文要等阶段 7 主模型自主决定调用工具后才产生。因此本模块的
    fetch 只被 MCP Facade 调用，产出直接作为工具结果返回，绝不进入
    ContextBundle.turn——依赖方向上 cep.provider 只依赖 cep.core，
    不依赖 cep.builder，也没有任何反向注入入口。

为什么鉴权失败返回空结果而不是抛异常：
    Provider 只负责「按平台级 scope 拦一道」。scope 不足时要返回
    空片段加 filtered_out 加 warning，把「这次取数为空，原因是权限」这件事
    作为事实交给上层；由上层按 Spec 的 criticality 决定是阻断（critical）
    还是降级并在结论里标注知识不完整（important）。若在这里抛异常，
    上层拿到的是一条异常而不是一次「可解释的空结果」，关键来源与非关键来源
    的处置就都退化成同一种失败。

为什么装载阶段就逐条试构造 Fragment：
    坏夹具（缺 source_uri、日期写成 2026/11/01、敏感度拼错）如果拖到取数时
    才报错，表现是「Agent 调工具时突然失败」，而配置评审看到的是「文件存在」。
    装载期一次性暴露全部结构问题，才能做到「非法配置启动即报错」。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import time
from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from datetime import date, datetime
from pathlib import Path
from typing import Any, Final, Protocol, runtime_checkable

import yaml

from ..core.ids import new_ulid
from ..core.types import Criticality, EvidenceAuthority, Sensitivity
from .errors import ProviderError
from .models import (
    INSTRUCTION_CHANNEL_EVIDENCE,
    Fragment,
    ProviderRequest,
    ProviderResult,
)

__all__ = [
    "FIXTURE_API_VERSION",
    "FIXTURE_KIND",
    "FIXTURE_SUFFIXES",
    "PROVIDER_DOCUMENT_KEYS",
    "DEFAULT_CONTENT_REF",
    "Provider",
    "FixtureProvider",
]

#: 夹具文件的 apiVersion 取值，与 Spec、目录配置同源。
#:
#: 三者同为 cep/v3 不是巧合：夹具、目录、Spec 描述的是同一套配置体系的不同
#: 侧面，版本号不一致就无法判断某份夹具是否适用于当前解析规则。
FIXTURE_API_VERSION: Final[str] = "cep/v3"

#: 夹具文件的 kind 取值。每种配置只认自己的资源类型，混放必须报错。
FIXTURE_KIND: Final[str] = "ProviderFixture"

#: 被识别为夹具的文件后缀（大小写不敏感）。
FIXTURE_SUFFIXES: Final[tuple[str, ...]] = (".yaml", ".yml")

#: 夹具文档允许出现的顶层字段，其余一律拒绝。
PROVIDER_DOCUMENT_KEYS: Final[frozenset[str]] = frozenset(
    {"apiVersion", "kind", "provider_id", "entries"}
)

#: 内容默认内联。MVP 不开放受控引用读取，保留该字段是为了让将来的
#: 「按引用读取」不必改动 Fragment 契约。
DEFAULT_CONTENT_REF: Final[str] = "inline"


@runtime_checkable
class Provider(Protocol):
    """Provider 的对外契约：给定一次请求，返回带来源元数据的证据片段。

    用 Protocol 而不是 ABC 声明契约，是为了让测试替身与第三方 Provider
    不必继承本层基类：只要求具备这两个类属性与 fetch 方法即可被装配链接受，
    避免「为了可测而继承一个用不到的实现」。
    """

    #: 提供方标识，必须与 config/providers 下注册文件的 provider_id 一致。
    provider_id: str

    #: 本 Provider 需要的能力域 scope（L1 平台级授权）。
    required_scope: str

    def fetch(self, request: ProviderRequest) -> ProviderResult:
        """执行一次取数。

        参数:
            request: 取数请求，含已鉴权的 scope 与工具口径约束。

        返回:
            取数结果；无数据或无权限时 fragments 为空，不抛异常。

        异常:
            ProviderError: 入参非法、请求打错 Provider 或下游取数失败。
        """

        ...


class FixtureProvider(ABC):
    """夹具型 Provider 的公共实现。

    子类只需要给出四个类属性（provider_id、required_scope、criticality、
    entry_fields，必要时再给 identity_field 与 evidence_authority），
    并实现两个方法：

        - _build_fragment：把一条夹具条目映射成 Fragment；
        - _select_entries：按本 Provider 的筛选规则从条目里挑出本次要返回的。

    装载、鉴权、耗时、字段校验与错误翻译都在本类里做一次，三个实现不会各写
    一套「读 YAML 的方式」与「报错的中文措辞」。

    属性:
        provider_id: 提供方标识。
        required_scope: 本 Provider 需要的能力域 scope。
        criticality: 返回片段的关键度，由来源性质决定（指标与本体为关键事实，
            案例类可降级）。
        evidence_authority: 返回片段的权威性，与 config/providers 下的声明一致。
        identity_field: 条目身份字段名（measure / entity / doc_id）；只用于
            装载期校验与报错定位，不是 Fragment 字段。
        entry_fields: 条目允许出现的字段名集合；出现其它字段说明键名写错，
            必须报错而不是静默忽略。
    """

    #: 提供方标识。子类必须覆盖。
    provider_id: str = ""

    #: 需要的能力域 scope。子类必须覆盖。
    required_scope: str = ""

    #: 返回片段的关键度，默认可降级。
    criticality: Criticality = Criticality.IMPORTANT

    #: 返回片段的权威性，默认官方文档级。
    evidence_authority: EvidenceAuthority = EvidenceAuthority.OFFICIAL

    #: 条目身份字段名，仅用于装载期校验与报错定位。
    identity_field: str = ""

    #: 条目允许出现的字段名集合。
    entry_fields: frozenset[str] = frozenset()

    def __init__(self, fixture_path: Path) -> None:
        """记录夹具路径，不做任何文件 IO。

        构造即读盘会让「创建注册表」与「读取配置」两件事耦合在一起：
        调用方无法先构造再决定何时装载，测试也必须先准备磁盘文件才能构造对象。
        与 cep.catalog 的装载器保持同一约定：构造只记路径，load_all 才读盘。
        """

        self._fixture_path: Path = Path(fixture_path)
        self._entries: tuple[dict[str, Any], ...] | None = None

    # -- 只读视图 ---------------------------------------------------------

    @property
    def fixture_path(self) -> Path:
        """夹具文件路径，用于报错定位与注册表去重提示。"""

        return self._fixture_path

    @property
    def loaded(self) -> bool:
        """是否已装载。未装载时 fetch 会自动补一次装载。"""

        return self._entries is not None

    def __repr__(self) -> str:
        """调试表示：带上提供方标识与夹具路径，便于在日志里区分实例。"""

        return (
            f"<{type(self).__name__} provider_id={self.provider_id!r} "
            f"fixture={str(self._fixture_path)!r}>"
        )

    # -- 装载 -------------------------------------------------------------

    def load_all(self) -> None:
        """读取并校验夹具文件，成功后原子替换条目快照。

        校验分三层，任何一层失败都抛 ProviderError 且带文件路径：
            1. 文档层：顶层是映射、无未知字段、apiVersion 与 kind 正确、
               provider_id 与实现一致；
            2. 条目层：entries 是列表、每条是映射、无未知字段；
            3. 字段层：逐条试构造 Fragment，把缺字段、非法日期、非法敏感度
               一次性暴露在装载阶段。

        异常:
            ProviderError: 文件不可读、YAML 非法、文档头不符或条目字段非法。
        """

        self._check_declaration()
        path = self._fixture_path

        try:
            text = path.read_text(encoding="utf-8")
        except FileNotFoundError as exc:
            raise ProviderError(
                self.provider_id,
                f"夹具不存在：{path}。"
                "请确认 config/fixtures 下存在声明该 provider_id 的夹具文件，"
                "缺失时该来源只能整段降级",
                cause=exc,
            ) from exc
        except OSError as exc:
            raise ProviderError(
                self.provider_id,
                f"夹具无法读取：{path}（{exc.strerror or exc}）",
                cause=exc,
            ) from exc

        try:
            payload = yaml.safe_load(text)
        except yaml.YAMLError as exc:
            # YAML 语法错误没有字段位置，直接把解析器给出的行列信息带出去，
            # 否则使用者只知道「错了」却不知道错在哪一行。
            raise ProviderError(
                self.provider_id,
                f"夹具不是合法的 YAML：{path}\n  解析器信息：{exc}",
                cause=exc,
            ) from exc

        if not isinstance(payload, Mapping):
            raise ProviderError(
                self.provider_id,
                f"夹具顶层必须是映射（形如 key: value）：{path}，"
                f"实际解析结果为 {type(payload).__name__}。"
                "空文件或只含列表的 YAML 无法表达 apiVersion、kind 与 entries 三段结构",
            )

        self._check_document(payload, path=path)

        raw_entries = payload.get("entries")
        if not isinstance(raw_entries, list):
            raise ProviderError(
                self.provider_id,
                f"夹具的 entries 必须是列表：{path}，"
                f"实际为 {type(raw_entries).__name__}。"
                "entries 承载一条条可用证据，写成映射会让取数结果的顺序不确定",
            )

        entries: list[dict[str, Any]] = []
        for index, item in enumerate(raw_entries, start=1):
            entries.append(self._validate_entry(item, index=index, path=path))

        # 先构建完整新快照再原子替换：任一条非法都不留下「装载了一半」的
        # 可用状态，与 SpecRegistry、Catalog 的装载语义一致。
        self._entries = tuple(entries)

    def _check_declaration(self) -> None:
        """校验子类是否声明了必填类属性。

        空 provider_id 会让产出的 Fragment 直接过不了 min_length 校验，但报错
        会指向字段而不是「子类忘了覆盖类属性」；空 required_scope 更糟——它
        恒等于「永远已授权」，权限拦截会静默失效。两者都属于实现错误，
        必须在这里显式失败。
        """

        missing = [
            name
            for name in ("provider_id", "required_scope")
            if not str(getattr(self, name, "") or "").strip()
        ]
        if missing:
            raise ProviderError(
                self.provider_id or type(self).__name__,
                f"{type(self).__name__} 未声明类属性：{'、'.join(missing)}。"
                "provider_id 用于来源追溯，required_scope 是平台级鉴权的唯一依据，"
                "缺任一项都会让权限拦截静默失效",
            )

    def _check_document(self, payload: Mapping[str, Any], *, path: Path) -> None:
        """校验夹具文档头。

        三层检查各自的后果不同：未知字段多半是键名写错（如把 entries 写成
        entry），apiVersion 与 kind 写错说明文件放错了位置或用了旧版语义，
        provider_id 不一致会把 A 提供方的数据标成 B 提供方的来源。
        """

        unknown = sorted(str(key) for key in payload if key not in PROVIDER_DOCUMENT_KEYS)
        if unknown:
            raise ProviderError(
                self.provider_id,
                f"夹具出现未知的顶层字段：{'、'.join(unknown)}（{path}）。"
                f"ProviderFixture 只允许 {'、'.join(sorted(PROVIDER_DOCUMENT_KEYS))}；"
                "字段名写错会被静默忽略，表现为整份夹具「没有任何数据」",
            )

        api_version = payload.get("apiVersion")
        if api_version != FIXTURE_API_VERSION:
            raise ProviderError(
                self.provider_id,
                f"夹具的 apiVersion 必须为 {FIXTURE_API_VERSION}，"
                f"当前值：{api_version}（{path}）。"
                "夹具字段语义以 cep/v3 为契约基准，旧版本的字段含义不同，"
                "混用会解析出错误的来源元数据",
            )

        kind = payload.get("kind")
        if kind != FIXTURE_KIND:
            raise ProviderError(
                self.provider_id,
                f"夹具的 kind 必须为 {FIXTURE_KIND}，当前值：{kind}（{path}）。"
                "每种配置只认自己的资源类型，把其它类型的文件放进 fixtures 目录"
                "会被解析成结构不符的夹具",
            )

        declared = payload.get("provider_id")
        if declared != self.provider_id:
            raise ProviderError(
                self.provider_id,
                f"夹具声明的 provider_id 为 {declared}，"
                f"与实现的 provider_id {self.provider_id} 不一致（{path}）。"
                "取数时会把 A 提供方的数据标成 B 提供方的来源，来源追溯因此失真，"
                "必须显式失败而不是将错就错",
            )

    def _validate_entry(self, item: Any, *, index: int, path: Path) -> dict[str, Any]:
        """校验单条夹具条目，返回原样拷贝。

        最终成功返回的是 dict(item) 而不是原始映射：YAML 可能给出 OrderedDict
        一类的映射实现，复制成普通 dict 可以让后续按 key 取值的语义稳定，
        也避免调用方改到解析结果本身。
        """

        location = f"夹具 {path} 第 {index} 条"

        if not isinstance(item, Mapping):
            raise ProviderError(
                self.provider_id,
                f"{location}必须是映射（形如 key: value），"
                f"实际为 {type(item).__name__}",
            )

        unknown = sorted(str(key) for key in item if key not in self.entry_fields)
        if unknown:
            raise ProviderError(
                self.provider_id,
                f"{location}出现未知字段：{'、'.join(unknown)}。"
                f"{self.provider_id} 的条目只允许 "
                f"{'、'.join(sorted(self.entry_fields))}；"
                "字段名写错会被静默忽略，取数结果里就会缺掉来源或正文",
            )

        # 逐条试构造：把缺字段、非法日期、非法敏感度都拦在装载阶段，
        # 而不是等到 Agent 调工具时才失败。本次产出的 fragment_id 直接丢弃，
        # 取数时会重新生成，保证每条返回记录都是新的账本条目。
        try:
            self._require_identity(item)
            self._build_fragment(item)
        except ProviderError as exc:
            raise ProviderError(
                self.provider_id,
                f"{location}非法：{exc.message}",
                cause=exc,
            ) from exc

        return dict(item)

    def _ensure_loaded(self) -> tuple[dict[str, Any], ...]:
        """取条目快照，未装载时自动补一次装载。

        自动补装载与 cep.catalog 保持一致：调用方不应因为「忘了先 load_all」
        而拿到一个空快照并误判为「没有数据」。装载失败会抛 ProviderError，
        不会静默返回空。
        """

        entries = self._entries
        if entries is None:
            self.load_all()
            entries = self._entries
        if entries is None:
            raise ProviderError(
                self.provider_id,
                "夹具装载完成后条目快照仍为空，属于实现错误：load_all 成功即应完成赋值",
            )
        return entries

    # -- 取数 -------------------------------------------------------------

    def fetch(self, request: ProviderRequest) -> ProviderResult:
        """按请求取数：先判 scope，再按子类规则筛条目，最后映射成 Fragment。

        耗时用 perf_counter 实测并写入 latency_ms。它和 token 不是一回事：
        token 属于「CEP 算不准、必须由 Runtime 统计」的量（约束 C1），
        而耗时是本进程能精确测量的真实值，可以直接与 Provider 侧监控对齐。

        参数:
            request: 取数请求。

        返回:
            取数结果；scope 未授权时返回空片段、filtered_out 为 1 且带 warning。

        异常:
            ProviderError: 请求的 provider_id 与实现不一致，或夹具装载失败。
        """

        started = time.perf_counter()
        entries = self._ensure_loaded()

        if request.provider_id != self.provider_id:
            raise ProviderError(
                self.provider_id,
                f"请求的 provider_id 为 {request.provider_id}，"
                f"与 Provider 的 provider_id {self.provider_id} 不一致："
                "按错误的提供方取数会返回他人的数据，且结果看起来完全合法，"
                "必须在取数前显式失败",
            )

        if not request.has_scope(self.required_scope):
            return ProviderResult(
                provider_id=self.provider_id,
                fragments=[],
                filtered_out=1,
                latency_ms=self._elapsed_ms(started),
                warnings=[
                    f"能力域 scope 未授权：{self.provider_id} 需要 "
                    f"{self.required_scope}，本次已授权 "
                    f"{self._format_scopes(request.granted_scopes)}。"
                    "本次未取回任何条目，也不确认受限内容是否存在；"
                    "是否阻断由上层按 Spec 声明的 criticality 裁决",
                ],
            )

        fragments = [
            self._build_fragment(entry) for entry in self._select_entries(request, entries)
        ]

        return ProviderResult(
            provider_id=self.provider_id,
            fragments=fragments,
            filtered_out=0,
            latency_ms=self._elapsed_ms(started),
        )

    @staticmethod
    def _elapsed_ms(started: float) -> int:
        """把 perf_counter 的起止差换算成毫秒整数。

        四舍五入而不是截断：极快的本地取数常在 1 毫秒以内，截断会一律显示 0，
        看起来像「没有测量」。四舍五入至少能反映量级。
        """

        return max(0, int(round((time.perf_counter() - started) * 1000)))

    @staticmethod
    def _format_scopes(scopes: Sequence[str]) -> str:
        """把 scope 列表渲染成便于阅读的中文串。"""

        return "、".join(sorted(scopes)) or "（无）"

    # -- 子类契约 ---------------------------------------------------------

    @abstractmethod
    def _build_fragment(self, entry: Mapping[str, Any]) -> Fragment:
        """把一条夹具条目映射成 Fragment。

        参数:
            entry: 已通过字段名校验的夹具条目。

        返回:
            带来源元数据的证据片段；fragment_id 由 new_ulid 生成。

        异常:
            ProviderError: 必填字段缺失或取值非法。
        """

        raise NotImplementedError

    @abstractmethod
    def _select_entries(
        self,
        request: ProviderRequest,
        entries: Sequence[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """按本 Provider 的筛选规则挑出本次要返回的条目。

        条目作为参数传入而不是从 self 上取：筛选是纯函数式的「输入到输出」，
        不依赖实例的可变状态，测试可以直接喂一份条目列表验证规则，
        不必先准备磁盘夹具。

        参数:
            request: 取数请求，筛选规则所需的约束与基准日期都从这里取。
            entries: 已装载的条目快照。

        返回:
            按夹具原始顺序排列的选中条目。

        异常:
            ProviderError: 约束取值非法。
        """

        raise NotImplementedError

    # -- 公共工具 ---------------------------------------------------------

    def _make_fragment(
        self,
        entry: Mapping[str, Any],
        *,
        version: str | None = None,
        valid_from: date | None = None,
        valid_to: date | None = None,
    ) -> Fragment:
        """按统一口径把条目映射成 Fragment。

        安全属性（criticality、sensitivity、evidence_authority、
        instruction_channel、taint）的取值规则集中在这里，三个实现只负责
        「版本与有效期从哪几个键取」，不会各自写一套默认值。

        参数:
            entry: 夹具条目。
            version: 来源版本号；None 表示该来源未声明条目级版本。
            valid_from: 生效起始日期；None 表示不限起点。
            valid_to: 生效结束日期；None 表示不限终点。

        返回:
            新的证据片段，fragment_id 为本次新生成的 ULID。

        异常:
            ProviderError: 正文或来源缺失、敏感度与污染标记取值非法。
        """

        return Fragment(
            fragment_id=new_ulid(),
            provider_id=self.provider_id,
            source_uri=self._require_text(entry, "source_uri"),
            content=self._require_content(entry),
            content_ref=self._optional_text(entry, "content_ref") or DEFAULT_CONTENT_REF,
            version=version,
            valid_from=valid_from,
            valid_to=valid_to,
            criticality=self.criticality,
            sensitivity=self._sensitivity(entry),
            evidence_authority=self.evidence_authority,
            instruction_channel=INSTRUCTION_CHANNEL_EVIDENCE,
            taint=self._flag(entry, "taint"),
        )

    def _require_identity(self, entry: Mapping[str, Any]) -> str:
        """取条目身份字段的值，用于装载期必填校验。"""

        if not self.identity_field:
            return ""
        return self._require_text(entry, self.identity_field)

    def _require_text(self, entry: Mapping[str, Any], key: str) -> str:
        """取必填文本字段，去掉首尾空白后返回。

        去除空白是必要的：来源 URI 带尾随空格时，引用遵循率统计、去重与
        Manifest 回指都会按不同字符串处理，表现为「同一条证据出现两次」。
        """

        value = entry.get(key)
        if not isinstance(value, str) or not value.strip():
            raise ProviderError(
                self.provider_id,
                f"条目字段 {key} 必须是非空字符串，当前值：{value!r}。"
                "来源与版本类字段缺失会让证据无法被引用与追溯",
            )
        return value.strip()

    def _require_content(self, entry: Mapping[str, Any]) -> str:
        """取正文，原样返回（不裁剪首尾空白）。

        正文不裁剪：Markdown 列表缩进、代码块前导空格都是语义的一部分，
        裁剪后评审看到的内容会与 Agent 实际读到的不一致。
        """

        value = entry.get("content")
        if not isinstance(value, str) or not value.strip():
            raise ProviderError(
                self.provider_id,
                f"条目字段 content 必须是非空字符串，当前值：{value!r}。"
                "没有正文的证据只会污染上下文，不能作为有效片段返回",
            )
        return value

    def _optional_text(self, entry: Mapping[str, Any], key: str) -> str | None:
        """取可选文本字段；未声明返回 None，声明了但为空或非字符串则报错。"""

        if key not in entry or entry[key] is None:
            return None

        value = entry[key]
        if not isinstance(value, str) or not value.strip():
            raise ProviderError(
                self.provider_id,
                f"条目字段 {key} 必须是非空字符串或省略，当前值：{value!r}。"
                "空串与「未声明」在语义上不同，用一个空串占位会让下游误判为已声明",
            )
        return value.strip()

    def _coerce_date(self, entry: Mapping[str, Any], key: str) -> date | None:
        """取可选日期字段，兼容 YAML 原生日期与 ISO 字符串两种写法。

        YAML 里不加引号的 2026-11-01 会被解析成 datetime.date，加引号则是字符串；
        两种写法语义相同，不能因为写法差异让配置看起来「有时生效有时不生效」。
        """

        if key not in entry or entry[key] is None:
            return None

        raw = entry[key]
        if isinstance(raw, datetime):
            return raw.date()
        if isinstance(raw, date):
            return raw
        if isinstance(raw, str):
            try:
                return date.fromisoformat(raw.strip())
            except ValueError as exc:
                raise ProviderError(
                    self.provider_id,
                    f"条目字段 {key} 必须是 YYYY-MM-DD 日期，当前值：{raw!r}。"
                    "日期解析失败时按 on_date 过滤永远不会命中，表现为证据静默消失",
                    cause=exc,
                ) from exc

        raise ProviderError(
            self.provider_id,
            f"条目字段 {key} 必须是日期或 YYYY-MM-DD 字符串，"
            f"当前值：{raw!r}（{type(raw).__name__}）",
        )

    def _flag(self, entry: Mapping[str, Any], key: str) -> bool:
        """取布尔标记字段，未声明时返回 False。

        不做真值猜测：字符串 "true"、"1"、"yes" 一律拒绝。污染标记是安全属性，
        「看起来像真」与「确实是真」在安全语义上没有中间地带，写错必须报错。
        """

        if key not in entry or entry[key] is None:
            return False

        value = entry[key]
        if not isinstance(value, bool):
            raise ProviderError(
                self.provider_id,
                f"条目字段 {key} 必须是布尔值，当前值：{value!r}。"
                "污染标记是安全属性，按真值猜测会把字符串 true 静默当成已标记",
            )
        return value

    def _sensitivity(self, entry: Mapping[str, Any]) -> Sensitivity:
        """取敏感度，未声明时按内部级处理。

        默认 internal 而不是 public：敏感度沿血缘继承，缺省应取更保守的一档，
        漏标一条机密内容的代价远大于多标一条内部内容。
        """

        raw = entry.get("sensitivity")
        if raw is None:
            return Sensitivity.INTERNAL

        if not isinstance(raw, str):
            raise ProviderError(
                self.provider_id,
                f"条目字段 sensitivity 必须是字符串，当前值：{raw!r}",
            )

        try:
            return Sensitivity(raw.strip())
        except ValueError as exc:
            allowed = "、".join(item.value for item in Sensitivity)
            raise ProviderError(
                self.provider_id,
                f"条目字段 sensitivity 取值非法：{raw!r}，只允许 {allowed}。"
                "敏感度决定访问与缓存策略，拼错会被当成更宽松的等级",
                cause=exc,
            ) from exc

    def _constraint_text(self, request: ProviderRequest, key: str) -> str | None:
        """取字符串型工具约束；未传返回 None，传了非法值则报错。

        约束来自 Bundle 的 tools[].constraints（如 measure、domain），取值非法
        时不能猜意图继续取数：猜错会返回错误的指标口径或错误的区域实体，
        而且结果看起来完全正常。
        """

        raw = request.constraints.get(key)
        if raw is None:
            return None

        if not isinstance(raw, str) or not raw.strip():
            raise ProviderError(
                self.provider_id,
                f"约束 {key} 必须是非空字符串，当前值：{raw!r}。"
                "约束取值非法时猜测意图会返回看似正常的错误结果，必须显式失败",
            )
        return raw.strip()

    def _constraint_positive_int(
        self,
        request: ProviderRequest,
        key: str,
        *,
        default: int,
    ) -> int:
        """取正整数型工具约束；未传返回默认值。

        显式排除布尔值：Python 里 True 与 1 相等，放过它会让条数静默变成 1，
        调用方以为传了「开」，实际只拿到一条结果。
        """

        raw = request.constraints.get(key)
        if raw is None:
            # 与字符串型约束一致：显式的 null 视为「未提供」，取默认值。
            return default

        if isinstance(raw, bool) or not isinstance(raw, int):
            raise ProviderError(
                self.provider_id,
                f"约束 {key} 必须是正整数，当前值：{raw!r}。"
                "布尔值不是合法条数：True 与 1 相等，放过它会让条数静默变成 1",
            )
        if raw <= 0:
            raise ProviderError(
                self.provider_id,
                f"约束 {key} 必须为正整数，当前值：{raw}。"
                "取 0 或负数取不回任何证据；不限制条数时应省略该约束以取默认值",
            )
        return raw

    @staticmethod
    def _within_window(
        *,
        valid_from: date | None,
        valid_to: date | None,
        on_date: date | None,
    ) -> bool:
        """判断某条目在基准日期当天是否生效（两端均含）。

        与路由阶段 A3 的生效判断同源：起止都含端点，未声明的一端视为无界。
        基准日期为 None 表示不按日期过滤——这条路径只用于调试与回放，
        生产语义必须传真实日期，否则「未来才生效」的口径会被当成当前权威口径。
        """

        if on_date is None:
            return True
        if valid_from is not None and on_date < valid_from:
            return False
        if valid_to is not None and on_date > valid_to:
            return False
        return True

"""CEP 五步流水线的进程内编排入口。

本模块对应 V3.2 五步流水线，把前序模块按顺序串起来，自己不实现任何业务规则：

    ① 上下文定义      SpecRegistry 装载并锁定场景规格（达到 published 版本）；
    ② 身份与权限      调用方在 ResolveRequest 里给出已鉴权的 granted_scopes；
    ③ 上下文获取      SemanticRouter 按 Spec 声明与 scope 收敛出 RouteDecision；
    ④ 上下文组装      ContextBuilder 按路由决策拼出 ContextBundle；
    ⑤ 注入与记录      Bundle 与 Manifest 标识由调用方注入，本模块不写任何状态。

为什么只做编排，不写 Manifest：
    Manifest 是「已发生事实」的账本，写入时机属于调用方的注入环节（阶段 5）。
    流水线如果顺手追加一行 JSONL，同一个请求在重放、重试、测试里就会留下多份
    重复记录，账本从「一次请求一行」退化成「一次调用一行」，无法与请求一一对应。
    因此 resolve 是纯函数式的：给定同一请求与同一组注入标识，产物逐字节相同。

三个标识为什么必须注入：
    bundle_id、manifest_id、route_id 若由内部自行生成，同一输入每次都会产出不同
    Bundle，快照测试与 Manifest 回指同时失效。确定性是回归基线的前提，所以本模块
    一处随机数都不用，全部标识由调用方给出并在产物中原样带回。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import date
from time import perf_counter
from pathlib import Path
from typing import Any, Final

import yaml
from pydantic import BaseModel, ConfigDict, Field

from .builder import ContextBuilder, ContextBundle
from .manifest.models import LatencyMs
from .catalog import CatalogError, MeasureCatalog, PromptCatalog, ToolCatalog
from .core.errors import CEPError, CEPErrorCode
from .provider.declaration import ProviderDeclaration, ProviderDeclarationRegistry
from .resolver import IntentRuleSet, Resolution, SceneResolver
from .router import RouteDecision, SemanticRouter
from .spec.loader import LoadError, load_config
from .spec.registry import SpecRegistry

__all__ = [
    "CONFIG_FILENAME",
    "INTENT_RULES_FILENAME",
    "ResolveRequest",
    "ResolveResult",
    "ContextPipeline",
]

#: 全局配置文件名，固定放在配置目录根部。
CONFIG_FILENAME: Final[str] = "cep.config.yaml"

#: 场景解析规则文件名，优先按该名字在规则目录里查找。
INTENT_RULES_FILENAME: Final[str] = "intent-rules.yaml"

#: 规则文件的备用后缀（Windows 平台上常见，保持与 Spec 装载器一致）。
INTENT_RULES_FALLBACK: Final[str] = "intent-rules.yml"

#: 配置文件中声明的六类资产根目录字段。
ROOT_KEYS: Final[tuple[str, ...]] = (
    "specs_root",
    "providers_root",
    "rules_root",
    "tools_root",
    "measures_root",
    "prompts_root",
)

#: Provider 注册表文件的扫描后缀。
PROVIDER_SUFFIXES: Final[tuple[str, ...]] = (".yaml", ".yml")


class ResolveRequest(BaseModel):
    """一次上下文解析请求：把「谁、要做什么、有什么权限」收成一个对象。

    字段刻意保持扁平：请求对象只承载输入，不承载任何中间产物，便于直接序列化
    进日志或在测试里复用同一份请求对象跑两次，验证确定性。

    属性:
        agent_id: 发起请求的 Agent 标识，用于审计与身份校验。
        task: 用户任务原文，场景解析与度量匹配都读它。
        session_id: 会话标识，用于把同一会话的多次解析串起来。
        scene_hint: 用户显式选择的场景名；None 表示未选择，交给解析链推断。
        default_profile: Agent 创建时配置的默认场景；None 表示未配置。
        granted_scopes: 阶段 2 已鉴权的能力域 scope 列表；为空表示未授予任何能力域。
        runtime: Runtime 侧的补充信息（如注入点、运行环境），本阶段只透传不解释。
    """

    model_config = ConfigDict(extra="forbid")

    agent_id: str = Field(description="发起请求的 Agent 标识")
    task: str = Field(description="用户任务原文")
    session_id: str = Field(description="会话标识")
    scene_hint: str | None = Field(default=None, description="用户显式选择的场景名")
    default_profile: str | None = Field(default=None, description="Agent 默认场景名")
    granted_scopes: list[str] = Field(
        default_factory=list,
        description="已鉴权的能力域 scope 列表",
    )
    runtime: dict[str, Any] = Field(
        default_factory=dict,
        description="Runtime 侧补充信息，本阶段只透传不解释",
    )


class ResolveResult(BaseModel):
    """一次流水线执行的完整产物：解析结果、路由决策与上下文包。

    三者一起返回而不是只返回 Bundle，是因为审计要回答三个不同的问题：
    resolution 回答「为什么是这个场景」，decision 回答「为什么用这些来源与口径」，
    bundle 回答「Agent 最终拿到了什么」。缺任何一项，回放时都要重新计算一遍，
    而重新计算依赖的配置可能已经变更，结论就不可复现了。

    属性:
        resolution: 阶段 1 的场景解析结果。
        decision: 阶段 3 的语义路由决策。
        bundle: 阶段 4 的上下文包。
    """

    model_config = ConfigDict(extra="forbid")

    resolution: Resolution = Field(description="场景解析结果")
    decision: RouteDecision = Field(description="语义路由决策")
    bundle: ContextBundle = Field(description="上下文包")
    # 耗时随产物一起返回：落账那一步不必自己再计一遍，两处各计时必然对不上。
    latency_ms: LatencyMs = Field(
        default_factory=LatencyMs,
        description="各阶段实测耗时；三段都在进程内，故为亚毫秒量级",
    )


def _resolve_root(
    config_dir: Path,
    config: dict[str, Any],
    key: str,
) -> Path:
    """把配置里的相对目录解析成绝对路径，并确认目录存在。

    相对路径按「配置目录的上一级」为基准解释：cep.config.yaml 里写的是
    config/specs 这类以仓库根为起点的路径，而配置文件本身位于仓库的 config
    子目录内，因此基准是 config_dir.parent 而不是 config_dir。

    参数:
        config_dir: 配置目录（含 cep.config.yaml 的目录）。
        config: 全局配置映射。
        key: 目录字段名，例如 specs_root。

    返回:
        已确认存在的绝对目录路径。

    异常:
        CEPError: 字段缺失、类型非法或目录不存在。目录缺失会让下游装载器
            在更晚的时机报出更难定位的错误，因此这里统一提前暴露。
    """

    raw = config.get(key)
    if not isinstance(raw, str) or not raw.strip():
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"全局配置缺少目录字段 {key} 或取值非法：当前值 {raw!r}。"
            "六类资产目录（specs、providers、rules、tools、measures、prompts）"
            "是流水线装配的唯一入口，缺失时无法确定从哪装载配置",
            details={"config_key": key, "reason": "root_missing"},
        )

    candidate = Path(raw.strip())
    if not candidate.is_absolute():
        candidate = config_dir.parent / candidate

    if not candidate.is_dir():
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"全局配置的 {key} 指向的目录不存在：{candidate}（原始值 {raw}）。"
            "相对路径以配置目录的上一级为基准解释，请确认目录结构与配置一致",
            details={
                "config_key": key,
                "raw": raw,
                "resolved": str(candidate),
                "reason": "root_not_found",
            },
        )

    return candidate


def _locate_rules_file(rules_root: Path) -> Path:
    """在规则目录中定位意图规则文件。

    优先按约定文件名查找；约定名不存在时，若目录内只有一个 YAML 文件，
    也接受它（便于按环境重命名规则集）。多于一个候选时直接报错：
    任选一个会让「实际生效的规则」取决于目录遍历顺序，解析结果不可复现。

    参数:
        rules_root: 规则目录。

    返回:
        规则文件路径。

    异常:
        CEPError: 找不到规则文件，或存在多个候选而无法确定性选择。
    """

    for name in (INTENT_RULES_FILENAME, INTENT_RULES_FALLBACK):
        candidate = rules_root / name
        if candidate.is_file():
            return candidate

    candidates = sorted(
        path
        for path in rules_root.rglob("*")
        if path.is_file() and path.suffix.lower() in PROVIDER_SUFFIXES
    )

    if len(candidates) == 1:
        return candidates[0]

    raise CEPError(
        CEPErrorCode.SPEC_VERSION_INVALID,
        f"规则目录 {rules_root} 中没有 {INTENT_RULES_FILENAME}，"
        f"且可选的规则文件不是唯一一份（共 {len(candidates)} 份）。"
        "场景解析只允许一份生效规则集，多份并存会让实际命中的规则随目录顺序变化",
        details={
            "rules_root": str(rules_root),
            "candidates": [str(path) for path in candidates],
            "reason": "rules_file_ambiguous",
        },
    )


def _load_registered_providers(providers_root: Path) -> set[str]:
    """读取 Provider 注册表，收集全部已注册的 provider_id。

    本函数只读 provider_id，不解析端点、鉴权与健康检查等字段：那些字段的服务端
    实现属于 Provider 适配层（后续里程碑），流水线只需要知道「哪些提供方存在」，
    以便路由阶段把未注册的来源剔除并留痕。

    参数:
        providers_root: Provider 注册表根目录。

    返回:
        已注册的 provider_id 集合。

    异常:
        CEPError: 目录下没有任何文件、文件不可读、YAML 非法、顶层不是映射，
            或缺少非空的 provider_id。注册表读不出来时路由会把所有来源判为未注册，
            最终表现为「关键来源被剔除」，报错点远离真实原因，因此必须在这里暴露。
    """

    files = sorted(
        path
        for path in providers_root.rglob("*")
        if path.is_file() and path.suffix.lower() in PROVIDER_SUFFIXES
    )

    if not files:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"Provider 注册表目录 {providers_root} 下没有任何 YAML 文件。"
            "注册表为空时路由会把 Spec 声明的全部来源判为未注册，"
            "请求必然以关键来源缺失失败，请先补齐 Provider 注册文件",
            details={"providers_root": str(providers_root), "reason": "registry_empty"},
        )

    registered: set[str] = set()
    for path in files:
        try:
            text = path.read_text(encoding="utf-8")
        except OSError as exc:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"Provider 注册文件无法读取：{path}（{exc.strerror or exc}）",
                details={"path": str(path), "reason": "read_failed"},
            ) from exc

        try:
            payload = yaml.safe_load(text)
        except yaml.YAMLError as exc:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"Provider 注册文件不是合法的 YAML：{path}。请修正缩进或引号后重新装载",
                details={"path": str(path), "reason": "yaml_syntax_error"},
            ) from exc

        if not isinstance(payload, dict):
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"Provider 注册文件 {path} 的顶层必须是键值映射，"
                f"当前解析结果为 {type(payload).__name__}。空文件无法声明 provider_id",
                details={"path": str(path), "reason": "top_level_not_mapping"},
            )

        provider_id = payload.get("provider_id")
        if not isinstance(provider_id, str) or not provider_id.strip():
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"Provider 注册文件 {path} 缺少非空的 provider_id。"
                "注册表的唯一作用是回答「哪些提供方存在」，缺少该字段的文件无法参与注册",
                details={"path": str(path), "reason": "provider_id_missing"},
            )

        registered.add(provider_id.strip())

    return registered


class ContextPipeline:
    """五步流水线的进程内编排器。

    编排器持有六个只读依赖，全部在装配阶段装载完成，请求路径不做文件 IO：
    注册表、规则集、三个目录与 Provider 注册表集合。解析器、路由器与组装器
    也在这里一次性构造，避免每个请求重复装配。

    属性:
        registry: Spec 版本注册表。
        rules: 场景解析规则集。
        resolver: 场景解析器。
        router: 语义路由器。
        builder: 上下文组装器。
        registered_providers: 已注册的 provider_id 集合。
        provider_declarations: Provider 注册声明（config/providers）的已装载视图。
    """

    def __init__(
        self,
        registry: SpecRegistry,
        rules: IntentRuleSet,
        tool_catalog: ToolCatalog,
        measure_catalog: MeasureCatalog,
        prompt_catalog: PromptCatalog,
        registered_providers: set[str],
        provider_declarations: Mapping[str, ProviderDeclaration] | None = None,
        providers_root: Path | None = None,
    ) -> None:
        """装配流水线。

        参数:
            registry: 已装载的 Spec 版本注册表。
            rules: 已装载的意图规则集。
            tool_catalog: 已装载的工具目录。
            measure_catalog: 已装载的度量目录。
            prompt_catalog: 已装载的提示词目录。
            registered_providers: 已注册的 provider_id 集合。
            provider_declarations: 已装载的 Provider 注册声明；None 表示由
                providers_root 惰性装载（或确实没有声明）。
            providers_root: 注册声明目录；None 表示该实例没有配置目录。

        说明:
            这里刻意不做任何装载动作：装载失败应该在 from_config 阶段暴露，
            直接构造的实例默认调用方已经把六个依赖准备完毕。两个新参数都是
            可选的，不传时行为与改造前完全一致（provider_declarations 为空映射）。
        """

        self._registry: SpecRegistry = registry
        self._rules: IntentRuleSet = rules
        self._resolver: SceneResolver = SceneResolver(registry, rules)
        self._router: SemanticRouter = SemanticRouter(
            tool_catalog,
            measure_catalog,
            registered_providers,
        )
        self._builder: ContextBuilder = ContextBuilder(tool_catalog, prompt_catalog)
        self._registered_providers: frozenset[str] = frozenset(registered_providers)
        self._provider_declarations: dict[str, ProviderDeclaration] | None = (
            dict(provider_declarations) if provider_declarations is not None else None
        )
        self._providers_root: Path | None = (
            Path(providers_root) if providers_root is not None else None
        )

    # -- 只读视图 ---------------------------------------------------------

    @property
    def registry(self) -> SpecRegistry:
        """Spec 版本注册表。"""

        return self._registry

    @property
    def rules(self) -> IntentRuleSet:
        """场景解析规则集。"""

        return self._rules

    @property
    def resolver(self) -> SceneResolver:
        """场景解析器。"""

        return self._resolver

    @property
    def router(self) -> SemanticRouter:
        """语义路由器。"""

        return self._router

    @property
    def builder(self) -> ContextBuilder:
        """上下文组装器。"""

        return self._builder

    @property
    def registered_providers(self) -> frozenset[str]:
        """已注册的 provider_id 集合。"""

        return self._registered_providers

    @property
    def provider_declarations(self) -> dict[str, ProviderDeclaration]:
        """Provider 注册声明（config/providers）的已装载视图，按 provider_id 升序。

        为什么由流水线透出而不是让调用方自己再装一遍：Profile 编译需要每个
        Provider 的接入通道（channel）与接入参数（channel_config），而这三处
        调用点（HTTP 端点的 Profile 编译、cep compile、以及将来的直连分发）用的是
        同一个配置目录。让每个调用点各自拼路径、各自装载，等于把「声明在哪」
        这条约定复制成多份，漏改一处就会静默拿不到接入方式。

        为什么惰性装载：只有 Profile 编译这一个消费者，服务启动时多读一遍目录没有
        收益；而直接构造的实例（测试、嵌入式调用）可能根本没有配置目录，此时返回
        空映射表示「本实例不声明任何接入方式」，与 registered_providers 的语义一致。

        返回:
            provider_id 到声明的映射；没有配置目录或目录为空时为空字典。

        异常:
            ProviderError: 配置目录下的声明非法（字段校验失败等）。这类错误必须在
                编译 Profile 之前暴露：带着非法声明编译出的产物会缺接入方式，
                运行时接不上时看到的却是「连接失败」。
        """

        if self._provider_declarations is None:
            if self._providers_root is None:
                self._provider_declarations = {}
            else:
                registry = ProviderDeclarationRegistry(self._providers_root)
                registry.load_all()
                self._provider_declarations = registry.declarations
        return dict(self._provider_declarations)

    # -- 装配 -------------------------------------------------------------

    @classmethod
    def from_config(cls, config_dir: Path) -> ContextPipeline:
        """从配置目录装配整条流水线。

        装配顺序固定为「全局配置 → 六类目录 → 注册表、规则集与三个目录」，
        每一层的失败都带上可定位的路径与修正提示。任何一处失败都直接抛错，
        不做「缺一部分也能跑」的降级：配置资产是流水线的唯一事实来源，
        缺件运行只会把错误推迟到某个具体请求上，且表现为静默的上下文缺失。

        参数:
            config_dir: 配置目录，其下应有 cep.config.yaml。

        返回:
            装配完成、可直接处理请求的流水线实例。

        异常:
            CEPError: 配置目录、全局配置、规则文件、Provider 注册表或三个目录
                任一装载失败（错误码统一为 SPEC_VERSION_INVALID）。
        """

        config_dir = Path(config_dir)
        if not config_dir.is_dir():
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"配置目录不存在或不是目录：{config_dir}。"
                "流水线装配需要一个包含 cep.config.yaml 的配置目录",
                details={"config_dir": str(config_dir), "reason": "config_dir_missing"},
            )

        config_path = config_dir / CONFIG_FILENAME
        try:
            config = load_config(config_path)
        except LoadError as exc:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"全局配置装载失败：{exc.message}",
                details={
                    "path": str(config_path),
                    "reason": "config_load_failed",
                },
            ) from exc

        specs_root = _resolve_root(config_dir, config, "specs_root")
        providers_root = _resolve_root(config_dir, config, "providers_root")
        rules_root = _resolve_root(config_dir, config, "rules_root")
        tools_root = _resolve_root(config_dir, config, "tools_root")
        measures_root = _resolve_root(config_dir, config, "measures_root")
        prompts_root = _resolve_root(config_dir, config, "prompts_root")

        # ① 上下文定义：一次性装载全部 Spec 快照，之后请求路径不再读盘。
        registry = SpecRegistry(specs_root)
        try:
            registry.load_all()
        except LoadError as exc:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"Spec 装载失败：{exc.message}",
                details={"specs_root": str(specs_root), "reason": "spec_load_failed"},
            ) from exc

        # ② 身份与权限：规则集只负责场景映射，权限由请求携带。
        rules_path = _locate_rules_file(rules_root)
        rules = IntentRuleSet.from_file(rules_path)

        # ③ 上下文获取：三个目录与 Provider 注册表都是路由的前置输入。
        tool_catalog = cls._load_catalog(ToolCatalog, tools_root, "工具目录")
        measure_catalog = cls._load_catalog(MeasureCatalog, measures_root, "度量目录")
        prompt_catalog = cls._load_catalog(PromptCatalog, prompts_root, "提示词目录")
        registered_providers = _load_registered_providers(providers_root)

        return cls(
            registry=registry,
            rules=rules,
            tool_catalog=tool_catalog,
            measure_catalog=measure_catalog,
            prompt_catalog=prompt_catalog,
            registered_providers=registered_providers,
            # 记录目录而不是当场装载：Profile 编译是唯一消费者，装载推迟到
            # provider_declarations 首次被读取时，启动路径不为它多读一遍盘。
            providers_root=providers_root,
        )

    @staticmethod
    def _load_catalog(
        catalog_cls: type[Any],
        root: Path,
        label: str,
    ) -> Any:
        """装载一个目录类资产，并把目录层错误翻译成统一错误码。

        参数:
            catalog_cls: 目录类型，例如 ToolCatalog。
            root: 目录根路径。
            label: 中文标签，用于错误信息。

        返回:
            已完成 load_all 的目录实例。

        异常:
            CEPError: 目录装载失败。原始错误信息保留在 details 里，
                因为目录层已经给出了可操作的中文修正提示。
        """

        catalog = catalog_cls(root)
        try:
            catalog.load_all()
        except CatalogError as exc:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"{label}装载失败：{exc.message}",
                details={
                    "root": str(root),
                    "reason": "catalog_load_failed",
                    "detail": exc.message,
                },
            ) from exc
        return catalog

    # -- 主流程 -----------------------------------------------------------

    def resolve(
        self,
        request: ResolveRequest,
        *,
        bundle_id: str,
        manifest_id: str,
        route_id: str,
        on_date: date | None = None,
    ) -> ResolveResult:
        """按五步顺序执行一次解析，返回三阶段产物。

        步骤与模块的对应关系：
            ① 上下文定义    SceneResolver 锁定 Profile 与 Spec 版本；
            ② 身份与权限    直接采用请求携带的 granted_scopes；
            ③ 上下文获取    SemanticRouter 产出 RouteDecision；
            ④ 上下文组装    ContextBuilder 产出 ContextBundle；
            ⑤ 注入与记录    三个标识原样写进产物，本方法不落盘。

        版本锁定方式：解析结果带回 spec_version，这里按「场景名加版本号」重新
        取一次 Spec，而不是只按场景名取最高已发布版本。两者只在注册表被并发
        热更新时才会不同，但正是这种时刻必须保证轮次段与路由决策来自同一份版本，
        否则 Bundle 的 profile_version 与 decision 描述的来源可能不是同一份配置。

        参数:
            request: 解析请求，含任务原文、场景提示与已鉴权 scope。
            bundle_id: Bundle 标识，由调用方注入。
            manifest_id: Manifest 标识，由调用方注入。
            route_id: 路由标识，由调用方注入。
            on_date: 度量口径的生效判断基准日。省略时按当天判断（生产语义）；
                历史回放或测试需要可复现时显式注入，否则随着日历推进，
                同一份配置可能因为新的 active 版本生效而产出不同结果。

        返回:
            ResolveResult：解析结果、路由决策与上下文包。

        异常:
            CEPError: 场景无法确定（SPEC_VERSION_INVALID）、关键来源缺失
                （CRITICAL_CONTEXT_MISSING）或稳定段缺失（CRITICAL_CONTEXT_MISSING）。
            ValueError: 三个注入标识为空，属于调用方编程错误。
        """

        started = perf_counter()

        # ① 上下文定义：L1 至 L4 优先级链锁定 Profile 与版本。
        resolution = self._resolver.resolve(
            task=request.task,
            scene_hint=request.scene_hint,
            default_profile=request.default_profile,
        )

        # 按解析结果锁定的版本取 Spec，保证后续两阶段读到同一份配置。
        spec = self._registry.require_published(
            resolution.resolved_profile,
            resolution.spec_version,
        )
        after_resolve = perf_counter()

        # ② 身份与权限 → ③ 上下文获取：scope 作为路由的过滤输入。
        decision = self._router.route(
            task=request.task,
            spec=spec,
            granted_scopes=list(request.granted_scopes),
            route_id=route_id,
            on_date=on_date,
        )

        after_route = perf_counter()

        # ④ 上下文组装：只读打包，不改写决策与规格。
        bundle = self._builder.build(
            decision=decision,
            spec=spec,
            bundle_id=bundle_id,
            manifest_id=manifest_id,
        )

        finished = perf_counter()

        # ⑤ 注入与记录：标识已随产物返回，落盘由调用方在注入环节完成。
        # 耗时随产物一起返回，让落账那一步不必自己再计一遍——
        # 两处各计时会出现「Manifest 的 total 与流水线实际耗时对不上」。
        return ResolveResult(
            resolution=resolution,
            decision=decision,
            bundle=bundle,
            latency_ms=LatencyMs.from_timings(
                resolve=after_resolve - started,
                route=after_route - after_resolve,
                build=finished - after_route,
                total=finished - started,
            ),
        )

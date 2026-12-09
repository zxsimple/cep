"""阶段 3 语义路由：把已锁定的 Spec 收敛成一次确定性的 RouteDecision。

本模块回答一个问题：这次任务实际用哪几个来源、遵守哪一版口径、下发哪些工具。
它不选 Profile（那是阶段 1 场景解析的事，见 cep.resolver），也不取任何业务数据
（那是阶段 4 之后的事）。路由是「决定模型看到什么」的关键判断，一期刻意不用模型：
规则与目录匹配可解释、可复现，同一输入在任意机器、任意时刻得到同一结果。

四个输入各有分工，缺一不可：

    - task：只用来命中度量别名，不做语义推理；
    - spec：决定性约束，Spec 的 sources 已声明该场景要哪些来源、关键度与用途，
      路由九成的答案在 Spec 里，路由只负责确认与过滤；
    - granted_scopes：阶段 2 已鉴权的能力域，缺哪个 scope 就剔除哪个来源；
    - measure_catalog 与 tool_catalog：权威口径、以及用途到工具的映射表。

六个步骤严格按序执行（编号 A1 至 A6，与 08 文档「阶段 3」及实现注释一一对应）：

    A1  逐条确认 Spec 声明的来源：未注册的 provider 剔除，缺 scope 的剔除，
        其余转成 ProviderRoute（required 由关键度派生，超时按关键度取默认值兜底）。
    A0  准入判定：调用方一个能力域 scope 都没有时，抛 PERMISSION_DENIED。
        这是「连门都没进」，与「进了门但关键源取不到」是两件事——前者要权限
        管理员开通，后者要数据源负责人补齐，处置人不同，错误码必须分开。
    A2  Fail Closed：被剔除的来源里只要有一条是 critical，立即抛
        CRITICAL_CONTEXT_MISSING。关键来源缺失不能降级继续分析。
    A3  度量约束：口径有两个来源——Spec 的 context.measures 声明的场景级常量，
        以及任务文本的确定性子串命中。两者按指标名去重合并，Spec 声明优先；
        任务命中的指标按 on_date 的生效窗口锁定版本，命中但当天没有任何生效版本时
        留痕不中断。
    A4  工具清单：用途解析成工具名，去重后按名字升序。
    A5  Fail Closed：一个来源都没留下时抛 CRITICAL_CONTEXT_MISSING，
        没有来源的供给链没有意义。
    A6  cache_hit 恒为 False（W2 无缓存层）。

A4 的用途来源为什么是「Spec 声明的用途」加「本次保留来源的用途」的并集：
阶段 4 要给 Agent 下发的是「这次真正能用上的工具」，而工具能不能用取决于来源有没有
通过鉴权。只按 rendering.tools 下发，会出现「来源已被 scope 剔除、工具却仍在清单里」
的自相矛盾，Agent 一调就是权限失败；只按来源下发，又会漏掉 Spec 显式声明的用途。
两者取并集并去重升序，才能同时满足 Spec 意图与鉴权结果。二者重叠时自然收敛成同一份
清单，不会产生重复工具。

工具缺失的留痕规则也由此而来：只有当用途是 Spec 显式声明（rendering.tools）却查不到
工具时，才记 tool_missing 冲突——那是配置缺陷；而来源用途查不到工具是合法状态
（relevant_memory 的记忆召回由 Provider 内部完成，刻意不向 Agent 暴露入口），
记成冲突只会制造噪声。

A3 的口径为什么必须双源合并：只靠任务文本推导口径，遇到不含指标名的句子就失效。
多轮对话的 follow-up（例如「那改善建议呢」）里没有指标名，命中的指标集合为空，
下发到模型视野里的口径约束也就是空的，模型会不带版本去调指标工具，取回同一指标
多个版本的片段，口径随即脱轨。Spec 的 context.measures 把口径写成场景级常量，
与本轮任务文本无关；任务文本命中则保留原有的按日期锁版本能力。两者合并时
Spec 声明优先：Spec 说的是「本场景用哪一版」，是业务裁决出来的常量；
任务文本只说明「这一次在问什么」，是自然语言里可能过时或含糊的说法。
两者指向同一指标的版本不同时，保留 Spec 版本并把差异写进 conflicts 留痕，
而不是静默取其一——否则任务措辞与场景口径长期不一致（例如工单模板还写着旧版本）
会一直没人发现。输出顺序固定为 Spec 声明顺序在前、任务命中的新增指标按原有
确定性顺序在后，保证同一输入在任意机器上得到同一份决策。

A3 为什么要显式带一个查询日期：口径的权威性不止取决于 status，还取决于生效窗口。
只在目录里标 active 而不看 valid_from／valid_to，会让「未来才生效」的版本被当成
今天的权威口径下发——配置层面完全合法，业务结论却建立在尚未生效的定义上，属于
V3.2「指标定义必须是当前生效版本」明确禁止的形态。因此路由必须按 on_date 判断
生效窗口：生产语义取调用当天，测试注入固定日期以保证结果不随运行日期漂移。

命中但当天没有任何生效版本的度量，按 A3 的既有留痕策略记 measure_not_effective：
它不像关键来源缺失那样必然摧毁结论，而是「该度量本次口径不可确认」，所以只留痕
不中断，是否阻断交由 GOV 层裁决。注意这里刻意不用度量目录 resolve_versions 的
on_date 窗口过滤：那个过滤是静默丢弃命中，一旦使用，路由就只看得见「口径可确认」
的指标，上面这条留痕永远写不出来，等于把「不可确认」伪装成「未被提及」。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from datetime import date
from typing import Any, Final

from ..catalog import CatalogError, MeasureCatalog, MeasureDef, MeasureVersion, ToolCatalog
from ..catalog.measures import MEASURE_STATUS_ACTIVE
from ..core.errors import CEPError, CEPErrorCode
from ..core.types import Criticality
from ..spec.loader import LoadedSpec
from ..spec.models import ContextSection, DeclaredMeasure, Rendering
from .models import (
    DROP_REASON_PROVIDER_UNREGISTERED,
    DROP_REASON_SCOPE_DENIED,
    DroppedSource,
    MeasureConstraint,
    ProviderRoute,
    RouteDecision,
)

__all__ = [
    "SemanticRouter",
    "DEFAULT_TIMEOUT_MS",
    "TOOL_CONFLICT_MISSING",
    "MEASURE_CONFLICT_MULTI_ACTIVE",
    "MEASURE_CONFLICT_NO_ACTIVE",
    "MEASURE_CONFLICT_NOT_EFFECTIVE",
    "MEASURE_CONFLICT_SPEC_OVERRIDE",
]

#: 各关键度下未声明超时时的默认超时（毫秒）。
#:
#: critical 给 3000：关键来源要在整轮预算里尽早暴露失败，超时即按关键事实缺失处理；
#: important 给 4000：检索类链路较长，给足时间再谈降级；optional 给 2000：
#: 可有可无的上下文不值得占用关键来源的等待时间。
DEFAULT_TIMEOUT_MS: Final[dict[Criticality, int]] = {
    Criticality.CRITICAL: 3000,
    Criticality.IMPORTANT: 4000,
    Criticality.OPTIONAL: 2000,
}

#: conflicts 里的类型：Spec 显式声明的用途没有任何工具承担。
TOOL_CONFLICT_MISSING: Final[str] = "tool_missing"

#: conflicts 里的类型：同一指标出现多个 active 版本，口径无法确定性裁决。
MEASURE_CONFLICT_MULTI_ACTIVE: Final[str] = "measure_conflict"

#: conflicts 里的类型：指标没有任何 active 版本，无从锁定版本号。
MEASURE_CONFLICT_NO_ACTIVE: Final[str] = "measure_no_active_version"

#: conflicts 里的类型：任务命中了该指标，但它在查询日期上没有任何生效版本。
#:
#: 与 measure_no_active_version 的区别在于问题出在时间而不是配置：目录里存在
#: active 版本，只是它的 valid_from 还没到（或 valid_to 已过），因此当天不存在
#: 任何可裁决的口径。这种情况必须留痕而不是挑一个最近版本顶替——把未来才生效的
#: 口径当成今天的权威依据，正是 V3.2 要防的事故形态。
MEASURE_CONFLICT_NOT_EFFECTIVE: Final[str] = "measure_not_effective"

#: conflicts 里的类型：任务文本命中的口径版本与 Spec 声明的场景级口径不一致。
#:
#: 合并且以 Spec 为准时，任务命中的版本不能被静默丢弃，否则看不出「任务措辞还在
#: 说旧版本」这类长期不一致——例如工单模板里仍写着按 v2.2 解释，而场景早已锁定
#: v2.3，口径差异会一直没人发现。留痕只记录不阻断：任务文本不是权威来源，
#: 版本仍按 Spec 下发，是否要改任务措辞或改 Spec 交由业务侧裁决。
MEASURE_CONFLICT_SPEC_OVERRIDE: Final[str] = "measure_spec_override"


def _context_section(spec: LoadedSpec) -> ContextSection:
    """取 Spec 的上下文段（budget、sources、policy、memory）。

    LoadedSpec.spec 是 ContextSpec，ContextSpec.spec 是 SpecBody，来源声明在
    SpecBody.context 里，因此字段路径是两层 spec 嵌套。这里收成函数，
    既避免每处调用都写两层连点，也避免两处各写一遍、错一层还能照常运行。
    """

    return spec.spec.spec.context


def _rendering_section(spec: LoadedSpec) -> Rendering:
    """取 Spec 的渲染段（stable、turn、tools、on_demand）。

    路径说明同 _context_section：SpecBody 同时承载 context 与 rendering 两段。
    """

    return spec.spec.spec.rendering


class SemanticRouter:
    """按 Spec 声明与任务实体做确定性确认与过滤的语义路由器。

    路由器不持有可变状态：三个依赖均为只读快照，因此同一实例可以在并发请求间共享，
    同一输入永远得到同一 RouteDecision（Manifest 可回放的前提）。

    属性:
        tool_catalog: 工具目录，提供「用途到工具名」映射与工具的鉴权 scope。
        measure_catalog: 度量目录，提供权威口径定义与版本。
        registered_providers: 已注册的 provider_id 集合，来自配置层的 Provider 注册表。
    """

    def __init__(
        self,
        tool_catalog: ToolCatalog,
        measure_catalog: MeasureCatalog,
        registered_providers: set[str],
    ) -> None:
        """装配路由器。

        参数:
            tool_catalog: 工具目录，通常已完成 load_all。
            measure_catalog: 度量目录，通常已完成 load_all。
            registered_providers: 已注册的 provider_id 集合。这里复制成 frozenset，
                避免调用方在路由过程中改动集合，让同一请求前后看到两套注册表。
        """

        self._tool_catalog: ToolCatalog = tool_catalog
        self._measure_catalog: MeasureCatalog = measure_catalog
        self._registered_providers: frozenset[str] = frozenset(registered_providers)

    # -- 只读属性 ---------------------------------------------------------

    @property
    def tool_catalog(self) -> ToolCatalog:
        """工具目录。"""

        return self._tool_catalog

    @property
    def measure_catalog(self) -> MeasureCatalog:
        """度量目录。"""

        return self._measure_catalog

    @property
    def registered_providers(self) -> frozenset[str]:
        """已注册的 provider_id 集合。"""

        return self._registered_providers

    # -- 主入口 -----------------------------------------------------------

    def route(
        self,
        *,
        task: str,
        spec: LoadedSpec,
        granted_scopes: list[str],
        route_id: str,
        on_date: date | None = None,
    ) -> RouteDecision:
        """对已锁定的 Spec 做确定性路由，产出 RouteDecision。

        参数:
            task: 用户任务原文，只用于命中度量别名，不参与任何语义推理。
            spec: 已锁定的 Spec，给定装入结果而非裸 YAML，确保读到的是校验过的模型字段。
            granted_scopes: 阶段 2 已鉴权的能力域 scope 列表。
            route_id: 路由标识，必须由调用方注入。本阶段绝不自行生成标识：
                快照测试要求同一输入的 route_id 完全一致，内部生成随机 ULID
                会让每次运行的快照都不同，等于放弃回归能力。
            on_date: 判断口径生效窗口的基准日期。为空时取调用当天（生产语义：
                本次分析看的是今天的业务，口径也必须按今天生效的那一版下发）；
                显式传入时以传入值为准，供测试与历史时段回放注入固定日期，
                避免断言结果随运行日期漂移。

        返回:
            RouteDecision：保留来源、口径约束、工具清单、冲突留痕与剔除记录。

        异常:
            CEPError: CRITICAL_CONTEXT_MISSING，出现在两种情形——被剔除的来源里有
                critical（A2），或一个来源都没留下（A5）。两种情况都不允许继续分析。
            ValueError: route_id 为空。这是编程错误而非业务故障，
                用 ValueError 与业务错误码区分开，避免被当成可重试的运行时故障。
        """

        if not route_id or not route_id.strip():
            raise ValueError(
                "route_id 不能为空：它必须由调用方注入，用于 Manifest 溯源与快照比对。"
                "路由内部自行生成标识会让同一输入的快照每次不同，回归测试失去意义"
            )

        scopes = frozenset(granted_scopes)
        spec_label = f"{spec.name}@{spec.version}"

        # 生效窗口的基准日期：生产按当天判断，测试与历史回放注入固定值。
        effective_date = on_date if on_date is not None else date.today()

        # A1 逐条确认 Spec 声明的来源，得到保留项、剔除项与被剔除的关键项。
        providers, dropped, critical_dropped = self._confirm_sources(spec, scopes)

        # A0 准入判定：零能力域直接判权限拒绝，不要让它被后面的关键缺失盖掉。
        self._raise_if_no_scope(
            scopes=scopes,
            providers=providers,
            dropped=dropped,
            route_id=route_id,
            spec_label=spec_label,
        )

        # A2 Fail Closed：关键来源被剔除即阻断，绝不降级继续分析。
        self._raise_if_critical_dropped(
            critical_dropped=critical_dropped,
            dropped=dropped,
            route_id=route_id,
            spec_label=spec_label,
        )

        # A3 度量约束：Spec 声明的场景级口径与任务文本命中的指标双源合并，
        # 前者优先；任务命中的指标锁定基准日期上生效的版本。
        measure_constraints, conflicts = self._build_measure_constraints(
            task,
            spec,
            on_date=effective_date,
        )

        # A4 工具清单：用途解析成工具名，去重升序；缺工具只留痕、不中断。
        tools = self._collect_tools(providers, spec, conflicts)

        # A5 Fail Closed：没有任何来源可用时，供给链无意义。
        if not providers:
            raise CEPError(
                CEPErrorCode.CRITICAL_CONTEXT_MISSING,
                f"Spec {spec_label} 声明的来源全部被剔除，没有任何可用来源，"
                "无法组装上下文，需先修复鉴权或 Provider 注册",
                details={
                    "route_id": route_id,
                    "spec": spec_label,
                    "dropped": [item.model_dump(mode="json") for item in dropped],
                },
            )

        return RouteDecision(
            route_id=route_id,
            providers=providers,
            measure_constraints=measure_constraints,
            tools=tools,
            conflicts=conflicts,
            # A6 W2 无缓存层，恒为 False；W3 引入缓存后再按实际命中情况赋值。
            cache_hit=False,
            dropped=dropped,
        )

    # -- A1：来源确认 -----------------------------------------------------

    def _confirm_sources(
        self,
        spec: LoadedSpec,
        scopes: frozenset[str],
    ) -> tuple[list[ProviderRoute], list[DroppedSource], list[DroppedSource]]:
        """逐条确认 Spec 声明的来源，返回保留项、全部剔除项与被剔除的关键项。

        两条剔除规则按序判断，且顺序有意义：先判注册表，再判 scope。
        provider 不在注册表时，它连「该用哪个 scope」都无法确定，此时报
        scope_denied 会把配置缺失误报成权限问题，把处置方向指错人。

        参数:
            spec: 已锁定的 Spec。
            scopes: 已鉴权的 scope 集合。

        返回:
            三元组（保留的 ProviderRoute 列表、全部剔除项、其中关键度为 critical 的剔除项）。
            第三个返回值单独给出，是为了让 A2 不必再从 Spec 反查关键度。
        """

        # 映射表只取一次：by_purpose 与 purpose_map 都要遍历工具索引，
        # 每个来源各查一遍会让复杂度随来源数乘以工具数增长，而且可能读到不同快照。
        purpose_map = self._tool_catalog.purpose_map()

        providers: list[ProviderRoute] = []
        dropped: list[DroppedSource] = []
        critical_dropped: list[DroppedSource] = []

        for decl in _context_section(spec).sources:
            if decl.provider not in self._registered_providers:
                item = DroppedSource(
                    provider=decl.provider,
                    purpose=decl.purpose,
                    reason=DROP_REASON_PROVIDER_UNREGISTERED,
                )
                dropped.append(item)
                if decl.criticality == Criticality.CRITICAL:
                    critical_dropped.append(item)
                continue

            required_scope = self._required_scope(decl.purpose, purpose_map)
            if required_scope is not None and required_scope not in scopes:
                item = DroppedSource(
                    provider=decl.provider,
                    purpose=decl.purpose,
                    reason=DROP_REASON_SCOPE_DENIED,
                )
                dropped.append(item)
                if decl.criticality == Criticality.CRITICAL:
                    critical_dropped.append(item)
                continue

            providers.append(
                ProviderRoute(
                    provider=decl.provider,
                    purpose=decl.purpose,
                    criticality=decl.criticality,
                    # required 是派生字段：critical 不可降级，其余允许降级并记录。
                    required=decl.criticality == Criticality.CRITICAL,
                    timeout_ms=self._resolve_timeout(decl.timeout_ms, decl.criticality),
                )
            )

        return providers, dropped, critical_dropped

    def _required_scope(
        self,
        purpose: str,
        purpose_map: dict[str, str],
    ) -> str | None:
        """取该用途要求的鉴权 scope；无需 scope 时返回 None。

        用途没有任何工具承担是合法状态（例如 relevant_memory 的记忆召回由 Provider
        在内部完成，不向 Agent 暴露工具），此时视为不需要 scope，直接保留来源——
        把「没有工具」当「没有权限」会把记忆来源永久剔除。

        同一用途有多个工具时，取 purpose_map 给出的代表入口（名字升序第一个）：
        代表入口是工具目录自己定义的确定性口径，与按文件遍历顺序取首个相比更稳定。

        参数:
            purpose: 来源用途。
            purpose_map: 用途到代表工具名的映射，调用方按请求取一次复用。

        返回:
            代表工具声明的 authz.scope；工具缺失或未声明 scope 时返回 None。
        """

        tool_name = purpose_map.get(purpose)
        if tool_name is None:
            return None

        scope = self._tool_catalog.get(tool_name).authz.get("scope")
        if not isinstance(scope, str) or not scope:
            return None
        return scope

    @staticmethod
    def _resolve_timeout(timeout_ms: int | None, criticality: Criticality) -> int:
        """取本次取数的超时：优先用 Spec 声明值，未声明时按关键度取默认值。

        参数:
            timeout_ms: Spec 声明的超时；None 表示沿用默认值。
            criticality: 关键度，用于选默认值。

        返回:
            以毫秒计的超时时间。
        """

        if timeout_ms is not None:
            return timeout_ms
        return DEFAULT_TIMEOUT_MS[criticality]

    def _raise_if_no_scope(
        self,
        *,
        scopes: frozenset[str],
        providers: list[ProviderRoute],
        dropped: list[DroppedSource],
        route_id: str,
        spec_label: str,
    ) -> None:
        """A0：一个能力域 scope 都没有时抛 PERMISSION_DENIED。

        为什么要把这一条从「关键来源缺失」里拆出来：两者的处置人不同。
        零能力域意味着主体在平台级准入就被拒了——该找权限管理员开通能力域；
        而「有部分能力域、但 critical 源取不到」是数据可达性问题——该找数据源
        负责人补齐。压成同一个错误码，调用方只能把两种情形都报成「上下文缺失」，
        权限问题就被掩盖成数据问题，排查方向从一开始就指错了人。

        这也是 PRD 7.4 的原始语义：PERMISSION_DENIED 指「场景、区域、组织或
        资源权限不足」，CRITICAL_CONTEXT_MISSING 指「关键指标、实体或规则缺失」。
        在此之前本实现只有后者有发射点，前者只是码表里的一行定义。

        判据只看「零 scope」，不看是否还剩下无需 scope 的来源：Spec 里确实可能
        有不暴露为工具、由 Provider 内部召回的记忆源（timeliness-analysis 的
        openviking 就是），零 scope 时它仍会被保留。但保留一条 optional 记忆源
        并不等于供给链可用——V3 规则强制 Spec 至少声明一个 critical 来源，而
        critical 来源都是需要能力域的数据源，零 scope 必然导致它被剔除。
        换句话说，零 scope 时剩下的只是边角，准入实质上已经失败；
        抓「providers 是否为空」反而会因为这条边角而漏判。

        参数:
            scopes: 调用方持有的能力域 scope 集合。
            providers: 通过 A1 筛选后保留的来源。
            dropped: 被剔除的来源，写入 details 供定位。
            route_id: 路由标识，写入 details 供 Manifest 关联。
            spec_label: Spec 名称与版本，写入 details 供定位。

        异常:
            CEPError: PERMISSION_DENIED。
        """

        if scopes:
            return

        reasons = "、".join(
            f"{item.provider}（{item.reason}）" for item in dropped
        ) or "（无来源被剔除）"
        raise CEPError(
            CEPErrorCode.PERMISSION_DENIED,
            f"主体未持有任何能力域 scope，无法进入 {spec_label} 的上下文供给链：{reasons}。"
            "这是平台级准入被拒，需先由权限管理员开通对应能力域；"
            "在没有任何能力域时取不到任何来源，也就无法判断受限内容是否存在",
            details={
                "route_id": route_id,
                "spec": spec_label,
                "granted_scopes": [],
                "dropped": [item.model_dump(mode="json") for item in dropped],
                "reason": "no_capability_scope",
            },
        )

    def _raise_if_critical_dropped(
        self,
        *,
        critical_dropped: list[DroppedSource],
        dropped: list[DroppedSource],
        route_id: str,
        spec_label: str,
    ) -> None:
        """A2：存在被剔除的 critical 来源时抛 CRITICAL_CONTEXT_MISSING。

        为什么不让 critical 降级继续：Spec 把某个来源标为 critical，是业务方对该场景
        「缺了它结论就不可信」的显式判断。降级继续会产出一份看起来完整、实际缺少
        关键事实的上下文，模型无法区分「没有异常」与「没看到数据」，最终把缺失
        当成结论输出——这正是 Fail Closed 要防的事故形态。何况 ErrorSpec 已把
        CRITICAL_CONTEXT_MISSING 的 allow_continue 定为 False。

        details 里同时给出被剔除的关键项与全部剔除项：前者用于定位阻断原因，
        后者用于一次看清是否还有别的来源也走了，省去二次排查。

        参数:
            critical_dropped: 被剔除且关键度为 critical 的来源。
            dropped: 全部被剔除的来源。
            route_id: 路由标识，写入 details 供 Manifest 关联。
            spec_label: Spec 名称与版本，写入 details 供定位。

        异常:
            CEPError: CRITICAL_CONTEXT_MISSING。
        """

        if not critical_dropped:
            return

        names = "、".join(f"{item.provider}（{item.reason}）" for item in critical_dropped)
        raise CEPError(
            CEPErrorCode.CRITICAL_CONTEXT_MISSING,
            f"Spec {spec_label} 的关键来源被剔除：{names}。"
            "关键事实缺失时不得继续分析，需先补齐鉴权或恢复 Provider 注册",
            details={
                "route_id": route_id,
                "spec": spec_label,
                "critical_dropped": [
                    item.model_dump(mode="json") for item in critical_dropped
                ],
                "dropped": [item.model_dump(mode="json") for item in dropped],
            },
        )

    # -- A3：度量约束 -----------------------------------------------------

    def _build_measure_constraints(
        self,
        task: str,
        spec: LoadedSpec,
        *,
        on_date: date,
    ) -> tuple[list[MeasureConstraint], list[dict[str, Any]]]:
        """把场景级口径与任务文本命中合并成口径约束与冲突留痕。

        口径有两个来源，合并规则如下：

            1. Spec 的 context.measures 先构造：它是场景级常量，与本轮任务文本无关，
               因此 follow-up 这类不含指标名的句子也能稳定带上版本号。
               顺序即声明顺序；未声明 definition_version 时按 on_date 取当时生效版本。
            2. 任务文本的命中结果按原有确定性顺序（命中说法长度降序、指标名升序）追加，
               已由 Spec 声明的指标跳过，不产生重复约束。
            3. 同一指标两处指向不同版本时保留 Spec 版本，把差异写进 conflicts 留痕。
            4. 只有任务命中的新增指标才走 measure_not_effective 与 measure_conflict
               等原有留痕路径，语义与本次改造前完全一致。

        为什么需要第一源：只在任务文本里推导口径，多轮对话的 follow-up（例如
        「那改善建议呢」）里没有指标名，约束集合为空，模型会不带版本去调指标工具，
        取回同一指标的多个版本片段，口径脱轨。声明之后口径成为场景级常量。

        为什么任务命中仍然保留：历史时段回放与未声明口径的场景依赖按日期锁版本，
        这条路径的价值没有消失，只是在与声明冲突时让位。

        口径是否可用由两部分共同决定：status 说明这一版是不是「当前口径」，
        生效窗口说明它是不是「此刻的口径」。只看 status 不看窗口，就会把
        valid_from 在未来的 active 版本当成今天的权威依据下发，结论建立在
        尚未生效的定义上。

        active 版本唯一性在度量目录装载时已被强校验，这里仍逐条数一遍 active 版本，
        属于防御性处理：一旦模型被绕过或后续允许动态改写，路由必须给出可审计的决策，
        而不是静默取第一个 active 版本——那等于在不知情的情况下替业务裁决口径。

        版本裁决交给度量目录的 version_on：窗口内的 active 版本优先，其次退回到
        窗口内版本号最高的 superseded 版本（历史时段回放）。这保证了显式传入
        历史日期时口径来自当时真正生效的那一版，而不是未来的版本。

        没有任何 active 版本时只留痕不构造约束：superseded 版本是历史口径，
        拿它顶替当前口径会让结论建立在过期定义上，比缺一条约束更危险。

        命中但当天没有任何生效版本时同样只留痕：这是「口径此刻不可确认」，
        与关键来源缺失不同，不必立即阻断，但要显式写进 conflicts 交 GOV 层裁决。

        为什么不把 on_date 传进度量目录的 resolve_versions：那个参数的语义是
        静默丢弃未命中窗口的指标，路由一旦使用就再也看不到「命中但不可确认」的情况，
        measure_not_effective 永远写不出来，等于把「不可确认」伪装成「未被提及」。
        因此这里取不做窗口过滤的命中集，窗口判断在路由内完成并留痕。

        参数:
            task: 用户任务原文，只用于命中度量别名，不做语义推理。
            spec: 已锁定的 Spec，提供 context.measures 声明的场景级口径。
            on_date: 判断口径生效窗口的基准日期。

        返回:
            二元组（口径约束列表、冲突列表）。约束顺序为 Spec 声明顺序在前、
            任务命中的新增指标按原有确定性顺序在后，不在此重新排序。

        异常:
            CEPError: SPEC_VERSION_INVALID，Spec 声明了度量目录里不存在的指标（V9-1），
                或锁定了不存在、非 active 的口径版本（V9-2）；
                CRITICAL_CONTEXT_MISSING，声明为 required 的场景级口径在基准日期上
                没有任何生效版本。
        """

        spec_label = f"{spec.name}@{spec.version}"
        constraints: list[MeasureConstraint] = []
        conflicts: list[dict[str, Any]] = []

        # 场景级口径：可解析的指标记下锁定版本号，全部声明过的记下标准名。
        # 两个集合分开维护：声明了却暂时不可得的指标也要参与去重，否则任务文本
        # 命中同一指标时会重复写一条 measure_not_effective，把同一件事记两遍。
        declared_names: set[str] = set()
        declared_versions: dict[str, str] = {}

        # 第一源：Spec 声明的场景级口径，顺序即声明顺序，与任务文本无关。
        for decl in _context_section(spec).measures:
            definition = self._require_declared_measure(decl, spec_label)
            if definition.name in declared_names:
                # 一条写标准名、一条写别名时模型层看不出重复（V9-3 只管字符串相同），
                # 这里按声明顺序以第一条为准，保证约束唯一且结果确定。
                continue
            declared_names.add(definition.name)

            version = self._require_declared_version(decl, definition, spec_label)
            if version is None:
                # 未锁定具体版本：按基准日期取当时生效的版本，历史回放走这条路径。
                version = definition.version_on(on_date)
                if version is None:
                    if decl.required:
                        raise CEPError(
                            CEPErrorCode.CRITICAL_CONTEXT_MISSING,
                            f"Spec {spec_label} 声明为必需（required）的场景级口径 "
                            f"{definition.name} 在 {on_date.isoformat()} 上没有任何生效版本："
                            "场景级口径是模型视野里唯一的版本锚点，缺了它模型会不带版本"
                            "调指标工具并取回多个版本的片段，口径随即脱轨，因此不得继续分析。"
                            "请核对度量目录的生效窗口，或把该条声明的 required 改为 false "
                            "以允许降级留痕（V9 场景级口径 Fail Closed）",
                            details={
                                "spec": spec_label,
                                "measure": definition.name,
                                "on_date": on_date.isoformat(),
                                "available_versions": [
                                    item.version for item in definition.versions
                                ],
                                "required": True,
                                "reason": "required_measure_not_effective",
                            },
                        )
                    conflicts.append(
                        {
                            "type": MEASURE_CONFLICT_NOT_EFFECTIVE,
                            "measure": definition.name,
                            "on_date": on_date.isoformat(),
                            "available_versions": [
                                item.version for item in definition.versions
                            ],
                            # 来源标记用于区分「场景口径在当天没发布」与「这次任务提到了它」：
                            # 前者是配置与生效窗口问题，后者只是措辞里出现了指标名。
                            "source": "spec",
                            "required": False,
                        }
                    )
                    continue

            constraints.append(
                MeasureConstraint(
                    measure=definition.name,
                    definition_version=version.version,
                    valid_from=version.valid_from,
                )
            )
            declared_versions[definition.name] = version.version

        # 第二源：任务文本命中的指标，逻辑与本次改造前一致，仅在命中已声明指标时
        # 让位于 Spec 版本并留痕。
        for measure in self._measure_catalog.resolve_versions(task):
            declared_version = declared_versions.get(measure.name)
            if declared_version is not None:
                # Spec 已声明该指标：保留 Spec 版本，任务命中的差异只留痕。
                task_version = measure.version_on(on_date)
                if task_version is not None and task_version.version != declared_version:
                    conflicts.append(
                        {
                            "type": MEASURE_CONFLICT_SPEC_OVERRIDE,
                            "measure": measure.name,
                            "declared_version": declared_version,
                            "task_version": task_version.version,
                            "on_date": on_date.isoformat(),
                        }
                    )
                continue

            if measure.name in declared_names:
                # 已声明但当天不可得（未锁版本且没有生效版本）：前面的留痕已经说明
                # 情况，这里不再重复记一条，避免同一件事在 conflicts 出现两次。
                continue

            actives = [
                item for item in measure.versions if item.status == MEASURE_STATUS_ACTIVE
            ]

            if len(actives) > 1:
                conflicts.append(
                    {
                        "type": MEASURE_CONFLICT_MULTI_ACTIVE,
                        "measure": measure.name,
                        "versions": [item.version for item in actives],
                    }
                )
                continue

            if not actives:
                conflicts.append(
                    {
                        "type": MEASURE_CONFLICT_NO_ACTIVE,
                        "measure": measure.name,
                    }
                )
                continue

            current = measure.version_on(on_date)
            if current is None:
                # 该日期上没有任何版本生效：此刻口径尚未发布或已失效，
                # 不能把未来才生效的版本当成当前权威依据，只留痕不中断。
                conflicts.append(
                    {
                        "type": MEASURE_CONFLICT_NOT_EFFECTIVE,
                        "measure": measure.name,
                        "on_date": on_date.isoformat(),
                        # 按目录声明顺序给出全部版本号，便于一眼看出窗口缺口。
                        "available_versions": [
                            item.version for item in measure.versions
                        ],
                    }
                )
                continue

            constraints.append(
                MeasureConstraint(
                    measure=measure.name,
                    definition_version=current.version,
                    valid_from=current.valid_from,
                )
            )

        return constraints, conflicts

    def _require_declared_measure(
        self,
        decl: DeclaredMeasure,
        spec_label: str,
    ) -> MeasureDef:
        """V9-1：取 Spec 声明指标的口径定义，目录里不存在即报 SPEC_VERSION_INVALID。

        为什么必须在路由阶段报错而不是静默跳过：声明了却定位不到，等于场景级口径
        根本没有生效，模型仍会按任务文本推导版本，follow-up 句子照样拿不到版本，
        改造前的缺陷原样复发；而配置看起来「写了 measures」，排查时最容易被忽略。

        按标准名或别名定位都允许（度量目录 get 的语义），但落到约束里一律用目录的
        标准名：别名只是任务文本的口语说法，约束里的 measure 必须能作为下游的稳定主键。

        参数:
            decl: Spec 的一条场景级口径声明。
            spec_label: Spec 名称与版本，用于错误信息与 details 定位。

        返回:
            该指标在度量目录中的口径定义。

        异常:
            CEPError: SPEC_VERSION_INVALID，指标名与别名都无法定位。
        """

        try:
            return self._measure_catalog.get(decl.measure)
        except CatalogError as exc:
            available = self._measure_catalog.names()
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"Spec {spec_label} 的 context.measures 声明了度量目录里不存在的指标："
                f"{decl.measure}。当前可用指标为 {'、'.join(available) or '（无）'}；"
                "场景级口径必须能在目录里定位到唯一口径，否则该声明不会生效，"
                "模型仍会按任务文本推导版本，不含指标名的 follow-up 句子照旧拿不到版本"
                "（V9-1 场景级口径可定位性）",
                details={
                    "spec": spec_label,
                    "measure": decl.measure,
                    "available_measures": available,
                    "rule": "V9-1",
                },
            ) from exc

    def _require_declared_version(
        self,
        decl: DeclaredMeasure,
        definition: MeasureDef,
        spec_label: str,
    ) -> MeasureVersion | None:
        """V9-2：取声明锁定的口径版本，未锁定版本时返回 None。

        三条判据按序生效：

            1. 未声明 definition_version：返回 None，由调用方按查询日期取当时生效的
               版本，历史时段回放走这条路径。
            2. 声明的版本存在且为 active：直接返回该版本。
            3. 版本不存在，或存在但状态不是 active：报 SPEC_VERSION_INVALID。

        为什么指向 superseded 版本必须报错：superseded 是历史口径，把它锁成场景级常量
        会让每一轮分析都按过期定义解释数据，而且因为声明优先于任务文本，这个错误不会
        被任何其它路径抵消。需要看历史口径时正确做法是留空 definition_version，
        由 on_date 回放当时生效的版本。

        参数:
            decl: Spec 的一条场景级口径声明。
            definition: 该声明对应的口径定义。
            spec_label: Spec 名称与版本，用于错误信息与 details 定位。

        返回:
            锁定的口径版本；声明未锁定版本时返回 None。

        异常:
            CEPError: SPEC_VERSION_INVALID，版本不存在或状态不是 active。
        """

        target = decl.definition_version
        if target is None:
            return None

        available = [item.version for item in definition.versions]

        for version in definition.versions:
            if version.version != target:
                continue
            if version.status != MEASURE_STATUS_ACTIVE:
                raise CEPError(
                    CEPErrorCode.SPEC_VERSION_INVALID,
                    f"Spec {spec_label} 为指标 {definition.name} 锁定的口径版本 {target} "
                    f"状态为 {version.status}，不能作为场景级口径：场景级口径必须锁定"
                    "当前生效版本，历史版本请用 on_date 回放（把 definition_version 留空，"
                    "由查询日期决定当时生效的版本）。锁定已被替代的版本会让每一轮分析都按"
                    "过期定义解释数据，而声明又优先于任务文本，这个错误没有任何路径可以抵消"
                    "（V9-2 场景级口径必须 active）",
                    details={
                        "spec": spec_label,
                        "measure": definition.name,
                        "definition_version": target,
                        "status": version.status,
                        "available_versions": available,
                        "rule": "V9-2",
                    },
                )
            return version

        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"Spec {spec_label} 为指标 {definition.name} 锁定的口径版本 {target} 在度量目录里"
            f"不存在，该指标的可用版本为 {'、'.join(available)}：版本号写错会让锁定静默失效，"
            "因此必须显式报错；若只想按查询日期取当时生效的版本，请把 definition_version 留空"
            "（V9-2 场景级口径版本存在性）",
            details={
                "spec": spec_label,
                "measure": definition.name,
                "definition_version": target,
                "available_versions": available,
                "rule": "V9-2",
            },
        )

    # -- A4：工具清单 -----------------------------------------------------

    def _collect_tools(
        self,
        providers: list[ProviderRoute],
        spec: LoadedSpec,
        conflicts: list[dict[str, Any]],
    ) -> list[str]:
        """把用途解析成工具名，去重后按名字升序返回。

        用途集合取「Spec 声明的 rendering.tools」与「本次保留来源的 purpose」的并集：
        前者表达场景意图，后者保证清单与鉴权结果一致（被剔出来源的工具有 scope 也用不了）。
        去重后升序，是因为快照测试与审计比对都要求工具顺序与配置遍历顺序无关。

        参数:
            providers: A1 保留的来源。
            spec: 已锁定的 Spec。
            conflicts: 冲突列表，就地追加 tool_missing 项。

        返回:
            升序去重的工具名列表。
        """

        declared = list(_rendering_section(spec).tools)
        declared_set = frozenset(declared)

        purposes: list[str] = []
        seen: set[str] = set()
        for purpose in [*declared, *(route.purpose for route in providers)]:
            if purpose in seen:
                continue
            seen.add(purpose)
            purposes.append(purpose)

        names: set[str] = set()
        for purpose in purposes:
            tools = self._tool_catalog.by_purpose(purpose)
            if not tools:
                if purpose in declared_set:
                    conflicts.append(
                        {
                            "type": TOOL_CONFLICT_MISSING,
                            "purpose": purpose,
                        }
                    )
                continue
            names.update(tool.name for tool in tools)

        return sorted(names)

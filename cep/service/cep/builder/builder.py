"""阶段 5 上下文组装器：把 Spec、路由决策与两个目录拼成 ContextBundle。

背景（能力供给模式）：
    Engine 不预取业务数据原文。阶段 4 只供给「可用的只读工具 + 口径约束」，
    阶段 5 把它们与 Spec 声明预载的稳定上下文拼成一个 Bundle：

        stable   Spec 声明预载的稳定上下文（角色约束、稳定规则）；
        turn     只可能含任务上下文，业务知识一律不预载；
        tools    只读工具清单，口径约束随工具下发；
        on_demand 按需检索的只读接口声明；
        budget_declared Spec 声明的上限（不是计算值）。

确定性要求：
    同一份输入必须产出逐字节相同的 Bundle，因此本模块：
        - 不读时钟、不用随机数、不调模型、不查网络，bundle_id 与 manifest_id
          一律由调用方注入（内部生成会让同一输入每次快照都不同）；
        - 列表要么保持 Spec 声明顺序，要么按名字升序，绝不让集合或字典的遍历
          顺序泄漏到产物里；
        - 不修改入参，所有字典与列表都复制后再写入产物。

为什么本模块完全没有 token 计算：
    实际用量只有 Runtime 或模型网关说得准，CEP 自己估一份必然与账单形成双口径
    （tokenizer 版本、系统注入包装都是差异源）。本模块因此在三个层面被封死：
        - 代码层：本文件不导入任何 tokenizer，也没有任何估算函数或折算逻辑，
          预算三个字段只是从 Spec 复制；
        - 模型层：cep.builder.models 的模型禁止额外字段，并显式拦截 token、
          usage、estimate 一类字段名，连传都传不进来；
        - 类型层：预算的类型名是 BudgetDeclared（声明的），不是 Budget（可推算的），
          且不可变，下游无法就地改小上限。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any, Final

from ..catalog import CatalogError, PromptCatalog, ToolCatalog
from ..core.errors import CEPError, CEPErrorCode
from ..core.types import Criticality
from ..router.models import DroppedSource, MeasureConstraint, RouteDecision
from ..spec.loader import LoadedSpec
from ..spec.models import TURN_WHITELIST, SpecBody
from .models import (
    BudgetDeclared,
    BundleContext,
    BundleSection,
    ContextBundle,
    ToolSpec,
)

__all__ = [
    "MEASURE_CONSTRAINT_PURPOSE",
    "TURN_SECTION_ALLOWED",
    "TURN_NOTICE",
    "ContextBuilder",
]

#: 轮次段允许出现的条目，与 Spec 侧 V4 白名单同源，避免两处定义漂移。
TURN_SECTION_ALLOWED: Final[frozenset[str]] = TURN_WHITELIST

#: 轮次段的固定说明。它解释「为什么 turn 里没有业务知识」，属于设计口径而非
#: 本次异常，因此只要轮次段参与组装就随 Bundle 一起下发，便于 Runtime 侧排障。
TURN_NOTICE: Final[str] = "turn 仅含任务上下文；业务知识由 tools 按需取回"

#: 承载权威口径的工具用途。
#:
#: 路由阶段的 measure_constraints 只会针对指标口径产出，因此只有该用途的工具
#: 需要把口径版本落进 constraints。其它用途（业务语义、案例检索）的约束来自
#: 工具目录基线，不能被口径三键污染。
MEASURE_CONSTRAINT_PURPOSE: Final[str] = "metric_definitions"

#: 路由冲突类型到中文短语的映射，用于把结构化的 conflict 转成一句人话。
#: 未登记的类型原样保留 type 值，绝不丢弃——看不懂的冲突更需要被看到。
_CONFLICT_TYPE_LABELS: Final[dict[str, str]] = {
    "metric_definition_conflict": "口径冲突",
    "measure_conflict": "口径冲突",
    "measure_not_found": "指标口径未命中",
    "source_missing": "来源缺失",
    "provider_unregistered": "提供方未注册",
    "tool_missing": "工具缺失",
    "case_time_gap": "历史案例与当前时间存在时间差",
    "time_gap": "历史材料与当前时间存在时间差",
    "budget_tight": "预算偏紧",
}

#: 冲突字典里已用于「类型」的键，转句子时不再重复渲染。
_CONFLICT_TYPE_KEYS: Final[frozenset[str]] = frozenset({"type", "code", "kind"})


def _render_value(value: Any) -> str:
    """把冲突明细里的一个值渲染成稳定文本。

    列表与字典按键名排序后序列化，保证同一份 conflict 每次渲染结果一致；
    日期等无法 JSON 序列化的对象退回 str()，宁可少一些结构也不能让组装失败。
    """

    if isinstance(value, str):
        return value
    if value is None or isinstance(value, (bool, int, float)):
        return str(value)
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True)
    except TypeError:
        return str(value)


def _conflict_warning(conflict: Mapping[str, Any]) -> str:
    """把一条路由冲突转成一句中文说明。

    冲突在路由层是 dict（形如 type 加明细字段），到 Bundle 层必须是人能读懂的
    一句话：否则 Manifest 回放时只能看到一堆键值，无法判断该找谁处理。
    """

    kind = ""
    for key in ("type", "code", "kind"):
        raw = conflict.get(key)
        if isinstance(raw, str) and raw.strip():
            kind = raw.strip()
            break

    label = _CONFLICT_TYPE_LABELS.get(kind, kind) if kind else "未标注类型的冲突"

    details: list[str] = []
    for key in sorted(str(item) for item in conflict):
        if key in _CONFLICT_TYPE_KEYS:
            continue
        details.append(f"{key}={_render_value(conflict.get(key))}")

    if details:
        return f"路由阶段记录一条{label}：{'；'.join(details)}"
    return f"路由阶段记录一条{label}"


def _dropped_warning(dropped: DroppedSource) -> str:
    """把一条被剔除的来源转成一句中文说明。

    句式固定为「来源 X 因 Y 被剔除，知识可能不完整」：X 用 provider 而不是
    purpose，因为 Provider 才是排查时要找的对象（找权限管理员或找配置维护人）。
    """

    return f"来源 {dropped.provider} 因 {dropped.reason} 被剔除，知识可能不完整"


def _body(spec: LoadedSpec) -> SpecBody:
    """取 Spec 文档的正文（预算、来源、策略、渲染声明）。

    这里出现两层 spec 是数据结构使然，不是笔误：
        - 外层的 LoadedSpec.spec 是装载结果里持有的文档对象（ContextSpec）；
        - 内层的 ContextSpec.spec 才是 YAML 里的 spec 段（SpecBody）。
    访问路径集中在这一个函数里，避免各处散落 spec.spec.spec 这种易错的链式写法。
    """

    return spec.spec.spec


class ContextBuilder:
    """阶段 5 的确定性组装器。

    参数:
        tool_catalog: 工具目录，提供工具名到工具定义（约束、鉴权、用途）的映射。
        prompt_catalog: 提示词目录，提供段名到段落正文（含出处）的映射。

    使用约定:
        两个目录都由调用方持有并保证已装载；本类不负责装载，也不吞掉目录层的
        装载失败——配置资产的失败应该在装载阶段暴露，而不是伪装成组装失败。
    """

    def __init__(
        self,
        tool_catalog: ToolCatalog,
        prompt_catalog: PromptCatalog,
    ) -> None:
        self._tool_catalog: ToolCatalog = tool_catalog
        self._prompt_catalog: PromptCatalog = prompt_catalog

    # -- 只读视图 ---------------------------------------------------------

    @property
    def tool_catalog(self) -> ToolCatalog:
        """本组装器使用的工具目录。"""

        return self._tool_catalog

    @property
    def prompt_catalog(self) -> PromptCatalog:
        """本组装器使用的提示词目录。"""

        return self._prompt_catalog

    # -- 主流程 -----------------------------------------------------------

    def build(
        self,
        *,
        decision: RouteDecision,
        spec: LoadedSpec,
        bundle_id: str,
        manifest_id: str,
    ) -> ContextBundle:
        """按 B1 到 B7 的顺序组装一个 ContextBundle。

        参数:
            decision: 阶段 3 的路由决策，提供工具清单、口径约束、冲突与剔除结果。
            spec: 已装载并校验通过的 Spec。
            bundle_id: 本次组装的 Bundle 标识，由调用方注入（可在 Manifest 中回指）。
            manifest_id: 关联的 Manifest 标识，由调用方注入。

        返回:
            组装完成的 ContextBundle；字段顺序与内容对同一输入恒定不变。

        异常:
            ValueError: bundle_id 或 manifest_id 为空。
            CEPError: 稳定段缺失（CRITICAL_CONTEXT_MISSING）或工具定义缺失。
            CatalogError: 提示词目录在装载阶段的失败，原样向上抛出。
        """

        self._check_injected_ids(bundle_id=bundle_id, manifest_id=manifest_id)

        # B1：稳定段——角色约束缺失必须 Fail Closed。
        stable = self._assemble_stable(spec=spec)

        # B2：轮次段——只可能含任务上下文。
        turn, turn_notice = self._assemble_turn(spec=spec)

        # B3：工具段——基线约束叠加口径约束，按名字升序。
        tools, constraint_notices = self._assemble_tools(decision=decision)

        # B4：按需供给声明，原样取自 Spec。
        on_demand = dict(_body(spec).rendering.on_demand.model_dump())

        # B5：预算声明，原样取自 Spec，不做任何换算。
        budget_declared = self._declared_budget(spec=spec)

        # B6：告警，按固定顺序合并。
        warnings: list[str] = []
        if turn_notice:
            warnings.append(turn_notice)
        warnings.extend(_conflict_warning(item) for item in decision.conflicts)
        warnings.extend(_dropped_warning(item) for item in decision.dropped)
        # 口径约束多于一条时的留痕，属于工具段的补充说明，排在最后。
        warnings.extend(constraint_notices)

        # B7：降级来源列表。
        degraded = self._degraded_purposes(spec=spec, decision=decision)

        return ContextBundle(
            bundle_id=bundle_id,
            manifest_id=manifest_id,
            profile_version=spec.version,
            context=BundleContext(
                stable=stable,
                turn=turn,
                tools=tools,
                on_demand=on_demand,
            ),
            budget_declared=budget_declared,
            warnings=warnings,
            degraded=degraded,
        )

    # -- B1：稳定段 -------------------------------------------------------

    def _assemble_stable(self, *, spec: LoadedSpec) -> list[BundleSection]:
        """逐段取回 Spec 声明的稳定段，顺序与声明一致。

        稳定段是 Agent 的行为边界（角色约束、引用规则）。任何一段缺失都会让 Agent
        失去对应约束却仍然照常作答，因此这里不做「跳过并警告」的降级处理，
        而是一次性收集全部缺失段后 Fail Closed，便于一次性修完配置。
        """

        sections: list[BundleSection] = []
        missing: list[str] = []
        reasons: dict[str, str] = {}

        for name in _body(spec).rendering.stable:
            try:
                prompt = self._prompt_catalog.get(name)
            except CatalogError as exc:
                # 只拦目录查询失败：其它异常（例如 pydantic 校验错）属于代码缺陷，
                # 不该被包装成「配置缺失」而掩盖真实原因。
                missing.append(name)
                reasons[name] = exc.message
                continue

            sections.append(
                BundleSection(
                    section=name,
                    content=prompt.content,
                    source=prompt.source,
                )
            )

        if missing:
            raise CEPError(
                CEPErrorCode.CRITICAL_CONTEXT_MISSING,
                f"稳定段 {'、'.join(missing)} 在提示词目录中缺失："
                "stable 段是 Agent 的行为边界，缺失会让 Agent 在没有约束的情况下继续作答，"
                "因此组装必须 Fail Closed",
                details={
                    "missing_sections": list(missing),
                    "missing_reasons": reasons,
                    "available_sections": self._prompt_catalog.names(),
                    "spec": f"{spec.name}@{spec.version}",
                    "spec_path": str(spec.path),
                },
            )

        return sections

    # -- B2：轮次段 -------------------------------------------------------

    def _assemble_turn(
        self,
        *,
        spec: LoadedSpec,
    ) -> tuple[list[BundleSection], str | None]:
        """组装轮次段：只允许任务上下文，其余一律不进 Bundle。

        返回:
            (轮次段, 轮次说明)。轮次说明只在轮次段参与组装时返回；轮次段为空时
            返回 None，避免给 Adapter 制造一条没有对应内容的提示。
        """

        declared = list(_body(spec).rendering.turn)
        if not declared:
            return [], None

        sections: list[BundleSection] = []
        for name in declared:
            # V4 已在 Spec 侧限制为 task_context；这里再拦一次，防止绕过校验层
            # 直接构造的 Spec（例如程序内构造）把业务知识塞进轮次段。
            if name not in TURN_SECTION_ALLOWED:
                continue

            try:
                prompt = self._prompt_catalog.get(name)
            except CatalogError:
                # 任务上下文缺失不构成行为边界丢失：能力供给模式下业务知识靠工具
                # 取回，缺少任务描述只是让 Agent 少了背景说明，因此降级为无内容，
                # 由 B6 的轮次说明承担留痕，不阻断组装。
                continue

            sections.append(
                BundleSection(
                    section=name,
                    content=prompt.content,
                    source=prompt.source,
                )
            )

        if not sections:
            return [], None

        return sections, TURN_NOTICE

    # -- B3：工具段 -------------------------------------------------------

    def _assemble_tools(
        self,
        *,
        decision: RouteDecision,
    ) -> tuple[list[ToolSpec], list[str]]:
        """组装工具段：基线约束叠加口径约束，按工具名升序。

        约束的来源是两段拼起来的：
            1. 工具目录里的 constraints 是基线（例如片段上限、是否要求出处）；
            2. 路由阶段锁定的 measure_constraints 落到指标类工具上，追加
               measure、definition_version、valid_from 三个键。
        这正是 08 文档说的「constraints 就是路由阶段 measure_constraints 落到工具上的结果」。

        返回:
            (工具段, 补充说明列表)。补充说明用于「口径约束多于一条」的情况：
            constraints 是扁平字典，一条工具只能承载一条口径，多出来的必须显式
            留痕，不能悄悄丢掉，否则 Agent 会以为只有一条有效口径。
        """

        measure_constraints = self._measure_constraints_for(decision)

        tools: list[ToolSpec] = []
        notices: list[str] = []

        for name in sorted(decision.tools):
            try:
                tool = self._tool_catalog.get(name)
            except CatalogError as exc:
                raise CEPError(
                    CEPErrorCode.CRITICAL_CONTEXT_MISSING,
                    f"路由下发的工具 {name} 在工具目录中不存在："
                    "工具清单缺失会让 Agent 无法按需取回业务知识，"
                    "组装必须 Fail Closed，不得下发一份取不到数的工具清单",
                    details={
                        "tool": name,
                        "available_tools": self._tool_catalog.names(),
                        "reason": str(exc),
                    },
                ) from exc

            constraints = dict(tool.constraints)

            if tool.purpose == MEASURE_CONSTRAINT_PURPOSE and measure_constraints:
                primary = measure_constraints[0]
                constraints.update(self._measure_constraint_keys(primary))

                if len(measure_constraints) > 1:
                    rest = "、".join(item.measure for item in measure_constraints[1:])
                    notices.append(
                        f"工具 {name} 对应 {len(measure_constraints)} 条口径约束，"
                        f"constraints 仅承载首条 {primary.measure}；"
                        f"其余（{rest}）需由 Agent 在取数时按需确认"
                    )

            tools.append(
                ToolSpec(
                    name=tool.name,
                    kind=tool.kind,
                    description=tool.description,
                    constraints=constraints,
                    authz=dict(tool.authz),
                )
            )

        return tools, notices

    @staticmethod
    def _measure_constraints_for(decision: RouteDecision) -> list[MeasureConstraint]:
        """取出本次需要落到工具上的口径约束，保持路由给定的顺序。

        顺序不重排：路由层已按「命中说法长度降序、指标名升序」排好，这里再排一次
        会改变「哪条是主口径」的判断，让不同模块对同一决策得出不同结论。
        """

        return list(decision.measure_constraints)

    @staticmethod
    def _measure_constraint_keys(constraint: MeasureConstraint) -> dict[str, Any]:
        """把一条口径约束摊成 constraints 里的三个键。

        valid_from 统一转成 ISO 日期字符串：constraints 会被序列化进 Manifest
        并下发给 Runtime，日期对象在不同序列化路径下的表现不一致，
        统一成字符串才能保证同一决策的快照逐字节相同。
        """

        return {
            "measure": constraint.measure,
            "definition_version": constraint.definition_version,
            "valid_from": (
                constraint.valid_from.isoformat()
                if constraint.valid_from is not None
                else None
            ),
        }

    # -- B4、B5 -----------------------------------------------------------

    def _declared_budget(self, *, spec: LoadedSpec) -> BudgetDeclared:
        """复制 Spec 声明的预算上限。

        只做字段搬运：不求和、不折算、不和上下文实际长度比对。CEP 不持有
        tokenizer，任何「算一下大概多少 token」的动作都会引入第二套口径。
        """

        budget = _body(spec).context.budget
        return BudgetDeclared(
            max_input=budget.max_input,
            output_reserve=budget.output_reserve,
            degrade_order=list(budget.degrade_order),
        )

    # -- B7：降级来源 -----------------------------------------------------

    def _degraded_purposes(
        self,
        *,
        spec: LoadedSpec,
        decision: RouteDecision,
    ) -> list[str]:
        """取被剔除来源中「非关键」的用途列表，保持剔除顺序。

        DroppedSource 本身不带关键度，关键度必须从 Spec 的 sources 声明里回查：
        用途相同但关键度不同的来源，处置完全不同（重要来源可降级并记录，
        关键来源必须阻断）。

        关键来源被剔除属于路由层的既成事实错误（router 应在此之前就抛错），
        走到这里说明有人绕过了路由直接构造决策，因此这里同样 Fail Closed：
        静默把关键来源写进 degraded，等于让「关键事实缺失」变成一条可忽略的提示。
        """

        criticality_by_purpose = self._criticality_by_purpose(spec=spec)

        degraded: list[str] = []
        for dropped in decision.dropped:
            criticality = criticality_by_purpose.get((dropped.provider, dropped.purpose))
            if criticality is None:
                criticality = criticality_by_purpose.get((None, dropped.purpose))

            if criticality == Criticality.CRITICAL:
                raise CEPError(
                    CEPErrorCode.CRITICAL_CONTEXT_MISSING,
                    f"关键来源 {dropped.provider}（用途 {dropped.purpose}）被剔除："
                    f"剔除原因为 {dropped.reason}，关键事实缺失时不得降级继续，"
                    "路由阶段应当已经阻断，组装阶段同样 Fail Closed",
                    details={
                        "provider": dropped.provider,
                        "purpose": dropped.purpose,
                        "reason": dropped.reason,
                        "criticality": Criticality.CRITICAL.value,
                    },
                )

            degraded.append(dropped.purpose)

        return degraded

    @staticmethod
    def _criticality_by_purpose(
        *,
        spec: LoadedSpec,
    ) -> dict[tuple[str | None, str], Criticality]:
        """建立「来源 → 关键度」的回查表。

        同时登记两种键：精确的 (provider, purpose) 与只按 purpose 的
        (None, purpose)。前者用于同名用途被多个 Provider 承担的情况，
        后者用于路由只回了 purpose 的兜底场景。
        """

        mapping: dict[tuple[str | None, str], Criticality] = {}
        for decl in _body(spec).context.sources:
            mapping[(decl.provider, decl.purpose)] = decl.criticality
            mapping.setdefault((None, decl.purpose), decl.criticality)
        return mapping

    # -- 入参校验 ---------------------------------------------------------

    @staticmethod
    def _check_injected_ids(*, bundle_id: str, manifest_id: str) -> None:
        """校验调用方注入的两个标识。

        Builder 内部绝不生成标识：一旦由内部生成，同一输入两次组装会得到不同
        快照，确定性与 Manifest 回指同时失效。
        """

        if not bundle_id or not bundle_id.strip():
            raise ValueError(
                "bundle_id 必须由调用方注入且非空：组件内部生成标识会让同一输入的"
                "两次组装产出不同快照，确定性与 Manifest 回指都会失效"
            )
        if not manifest_id or not manifest_id.strip():
            raise ValueError(
                "manifest_id 必须由调用方注入且非空：Bundle 需要回指本次组装的"
                "Manifest，缺少该标识将使上下文无法追溯"
            )

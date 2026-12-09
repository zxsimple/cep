"""CEP 上下文规格（Context Spec）的 Pydantic v2 校验模型。

本模块把 V3.2 架构决策固化为可执行的模型契约。所有规则在模型装载阶段即生效，
非法 Spec 不允许进入 Engine，符合「非法 Spec 启动即报错」的工程要求。

模型与规则一览（规则编号沿用架构决策编号）：
    V1  所有模型禁止额外字段，旧预算字段名 max_tokens / output_reserve_tokens
        会被拒绝，并直接提示 V3.2 的正确字段名 max_input / output_reserve。
    V2  budget.max_input 必须大于 budget.output_reserve。
    V3  sources 至少一项 criticality 为 critical，落实关键事实 Fail Closed。
    V4  rendering.turn 只允许 task_context；业务知识必须放进 rendering.tools，
        由 Agent 按需调工具取回（能力供给模式，Engine 不预取业务数据原文）。
    V5  rendering.tools 与 rendering.turn 不允许有交集。
    V6  budget.degrade_order 的每一项必须能在 sources 的 purpose 集合中找到，
        或属于保留字 optional_memory / important_case_summary。
    V7  apiVersion 恒为 cep/v3，kind 恒为 ContextSpec。
    V8  effective_from 与 effective_to 同时存在时，from 不得晚于 to。
    V9  context.measures 是场景级口径声明：同一 Spec 内指标名不得重复（V9-3，
        模型层落地）；声明的指标必须存在于度量目录（V9-1）、锁定的版本必须存在
        且为 active（V9-2）。这两条依赖度量目录，模型层拿不到目录内容，
        因此由 cep.router.router 在装载目录后校验，本模块只保证字段结构与唯一性。

约定：注释与错误信息使用中文，标识符使用英文；枚举统一从 cep.core.types 导入，
本模块不重复定义枚举，避免多处定义漂移。
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping
from datetime import date
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..core.types import Criticality, SpecStatus

__all__ = [
    "SPEC_API_VERSION",
    "SPEC_KIND",
    "TURN_WHITELIST",
    "DEGRADE_RESERVED_PURPOSES",
    "SourceDecl",
    "Budget",
    "Policy",
    "MemoryPolicy",
    "DeclaredMeasure",
    "ContextSection",
    "OnDemand",
    "Rendering",
    "SpecBody",
    "SpecMetadata",
    "ContextSpec",
]


# ---------------------------------------------------------------------------
# 常量：V3.2 契约中的固定取值
# ---------------------------------------------------------------------------

#: 当前 Spec 的 API 版本，V7 要求恒等于该值。
SPEC_API_VERSION = "cep/v3"

#: 当前 Spec 的资源类型，V7 要求恒等于该值。
SPEC_KIND = "ContextSpec"

#: V4 允许出现在 rendering.turn 中的条目白名单。
#: 只有任务上下文属于 Engine 可以预取的内容；指标定义、历史案例等业务知识
#: 必须走 rendering.tools，由 Agent 在需要时按需调工具取回。
TURN_WHITELIST: frozenset[str] = frozenset({"task_context"})

#: V6 允许出现在 budget.degrade_order 中的保留字。
#: 这两项对应平台内建的降级对象，不属于任何单个 sources 条目，
#: 因此不需要在 sources 的 purpose 集合中出现。
DEGRADE_RESERVED_PURPOSES: frozenset[str] = frozenset(
    {"optional_memory", "important_case_summary"}
)

#: 语义化版本号格式（含可选的预发布与构建元数据后缀，如 1.1.0-draft）。
_SEMVER_PATTERN = re.compile(
    r"^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)"
    r"(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$"
)

#: V1 旧字段名到 V3.2 字段名的映射，用于给出可操作的错误提示。
_LEGACY_BUDGET_FIELDS: dict[str, str] = {
    "max_tokens": "max_input",
    "output_reserve_tokens": "output_reserve",
}


def _reject_legacy_keys(
    data: Any,
    legacy_map: Mapping[str, str],
    scope: str,
    reason: str,
) -> Any:
    """在模型装载前拦截旧字段名，给出指向正确字段名的中文错误。

    模型本身已配置 extra="forbid"，这里额外拦截是为了把 Pydantic 的
    通用报错替换成「请改用哪个字段」的可操作提示。

    参数:
        data: 原始输入数据，非映射类型（如已是模型实例）直接放行。
        legacy_map: 旧字段名到正确字段名的映射。
        scope: 出错位置的中文描述，用于拼装错误信息。
        reason: 说明为什么不再接受旧字段名的中文补充。

    返回:
        原样返回输入数据，交由后续校验继续处理。

    异常:
        ValueError: 输入中出现任一旧字段名时抛出。
    """

    if not isinstance(data, Mapping):
        return data

    hints: list[str] = []
    for legacy_name, correct_name in legacy_map.items():
        if legacy_name in data:
            hints.append(f"旧字段名 {legacy_name} 请改为 {correct_name}")

    if hints:
        raise ValueError(
            f"{scope}字段不符合 V3.2 契约：{'；'.join(hints)}。{reason}"
        )

    return data


# ---------------------------------------------------------------------------
# 叶子模型
# ---------------------------------------------------------------------------


class SourceDecl(BaseModel):
    """单个上下文来源的声明。

    provider 是提供方标识（如 ontology、metric_platform、rag），
    purpose 是该来源在本场景中承担的业务用途，degrade_order 与 V6 校验
    都依赖它作为稳定标识，因此同一 Spec 内应保持语义唯一。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    provider: str = Field(
        min_length=1,
        description="上下文提供方标识，例如 ontology、metric_platform、rag",
    )
    purpose: str = Field(
        min_length=1,
        description="该来源在本场景中承担的业务用途，例如 metric_definitions",
    )
    criticality: Criticality = Field(
        description="关键度：critical 缺失即 Fail Closed，important 允许降级并记录，"
        "optional 缺失不影响结论",
    )
    timeout_ms: int | None = Field(
        default=None,
        gt=0,
        description="单次取数的超时时间（毫秒），为空表示沿用提供方默认超时",
    )


class Budget(BaseModel):
    """Token 预算声明。

    V3.2 把预算明确拆成「输入预算」与「输出预留」两部分：
    max_input 是可用于上下文输入的总量，output_reserve 是留给模型输出的额度，
    两者互不重叠，因此 max_input 必须严格大于 output_reserve（V2）。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    max_input: int = Field(
        gt=0,
        description="上下文输入预算总量（token），必须大于 output_reserve",
    )
    output_reserve: int = Field(
        ge=0,
        description="为模型输出预留的额度（token），不占用输入预算",
    )
    degrade_order: list[str] = Field(
        default_factory=list,
        description="超预算时的降级顺序，每一项须对应 sources 的 purpose 或"
        "保留字 optional_memory / important_case_summary",
    )

    @model_validator(mode="before")
    @classmethod
    def _reject_legacy_budget_fields(cls, data: Any) -> Any:
        """V1：拦截 V3.1 及更早版本的预算字段名。"""

        return _reject_legacy_keys(
            data,
            _LEGACY_BUDGET_FIELDS,
            scope="budget ",
            reason="V3.2 用 max_input 表示上下文输入预算总量，"
            "用 output_reserve 表示输出预留额度，两者语义与旧版本不同，不可沿用旧名。",
        )

    @model_validator(mode="after")
    def _check_budget_relation(self) -> Budget:
        """V2：max_input 必须大于 output_reserve。"""

        if self.max_input <= self.output_reserve:
            raise ValueError(
                f"budget.max_input（{self.max_input}）必须大于 "
                f"budget.output_reserve（{self.output_reserve}）：output_reserve 是"
                "为模型输出预留的额度，若输入预算总量不大于预留量，上下文将没有可用空间，"
                "组装阶段必然超预算（V3.2 预算分为输入预算与输出预留两部分）"
            )
        return self


class Policy(BaseModel):
    """上下文安全与治理策略。

    这些取值在 V3.2 中是固定的架构约束而非可调参数，模型仍显式声明字段，
    以便 YAML 中写出来可供评审，写错则立即报错。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    authorization: str = Field(
        default="required",
        description="授权策略，V3.2 固定为 required：每次取数都必须完成鉴权",
    )
    sensitivity: str = Field(
        default="inherit_source",
        description="敏感度策略，V3.2 固定为 inherit_source：敏感度沿数据血缘继承",
    )
    criticality_on_missing: str = Field(
        default="fail_closed",
        description="关键来源缺失时的动作：fail_closed 阻断，degrade 降级并记录",
    )
    require_provenance: bool = Field(
        default=True,
        description="是否要求每个片段携带出处（provenance），用于审计与冲突裁决",
    )
    untrusted_content_as_instruction: bool = Field(
        default=False,
        description="是否允许把不可信内容当作指令执行，V3.2 固定为 false",
    )

    @field_validator("authorization")
    @classmethod
    def _check_authorization(cls, value: str) -> str:
        """固定 authorization 为 required，防止绕过鉴权。"""

        if value != "required":
            raise ValueError(
                f"policy.authorization 只允许 required，当前值：{value}："
                "每次取数都必须完成鉴权，不允许配置为免鉴权，否则越权数据会直接进入上下文"
                "（V3.2 授权前置约束）"
            )
        return value

    @field_validator("sensitivity")
    @classmethod
    def _check_sensitivity(cls, value: str) -> str:
        """固定 sensitivity 为 inherit_source，防止敏感度被降级。"""

        if value != "inherit_source":
            raise ValueError(
                f"policy.sensitivity 只允许 inherit_source，当前值：{value}："
                "敏感度必须沿数据血缘从来源继承，手工指定会导致下游上下文敏感度低于来源，"
                "造成脱敏与留存策略失效（V3.2 血缘继承约束）"
            )
        return value

    @field_validator("criticality_on_missing")
    @classmethod
    def _check_criticality_on_missing(cls, value: str) -> str:
        """限定缺失动作只能是 fail_closed 或 degrade。"""

        allowed = {"fail_closed", "degrade"}
        if value not in allowed:
            raise ValueError(
                f"policy.criticality_on_missing 只允许 fail_closed 或 degrade，"
                f"当前值：{value}：只有这两种动作能保证缺失被显式处理，"
                "静默忽略会让结论建立在缺失的事实之上"
            )
        return value

    @field_validator("untrusted_content_as_instruction")
    @classmethod
    def _check_untrusted_content_as_instruction(cls, value: bool) -> bool:
        """固定为 false，落实不可信内容只作数据不作指令。"""

        if value is not False:
            raise ValueError(
                "policy.untrusted_content_as_instruction 只允许 false："
                "不可信来源的内容只能作为数据参与推理，一旦允许当作指令执行，"
                "检索片段与历史记忆就会变成提示注入通道（V3.2 指令与数据隔离约束）"
            )
        return value


class MemoryPolicy(BaseModel):
    """记忆读取与沉淀策略，不配置时表示本场景不使用记忆能力。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    recall_enabled: bool = Field(
        default=True,
        description="是否允许召回记忆片段作为可选上下文",
    )
    capture_enabled: bool = Field(
        default=True,
        description="是否允许把本次会话沉淀为记忆",
    )
    commit_requires_review: bool = Field(
        default=True,
        description="记忆落库是否需要人工复核，默认需要，避免错误结论被固化",
    )


class OnDemand(BaseModel):
    """按需能力供给配置，对应 MCP Facade 的只读工具通道。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    enabled: bool = Field(
        default=False,
        description="是否开启按需工具供给",
    )
    mcp_profile: str = Field(
        default="read_only",
        description="MCP 工具画像，V3.2 固定为 read_only",
    )

    @field_validator("mcp_profile")
    @classmethod
    def _check_mcp_profile(cls, value: str) -> str:
        """固定 mcp_profile 为 read_only，防止工具通道具备写能力。"""

        if value != "read_only":
            raise ValueError(
                f"rendering.on_demand.mcp_profile 只允许 read_only，当前值：{value}："
                "按需工具通道必须只读，Agent 只能取回知识不能修改知识，"
                "否则上下文平台会变成数据写入通道（V3.2 能力供给只读约束）"
            )
        return value


class Rendering(BaseModel):
    """三段式渲染声明：稳定段、轮次段、工具段。

    stable 放长期稳定的角色与约束，turn 放每轮都可能变化且允许预取的内容，
    tools 放由 Agent 按需调工具取回的能力。V4 与 V5 共同保证「预取的业务知识
    为零」：turn 只允许 task_context，且 turn 与 tools 不允许有交集。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    stable: list[str] = Field(
        default_factory=list,
        description="稳定段条目，例如 role_and_constraints，可长期复用前缀缓存",
    )
    turn: list[str] = Field(
        default_factory=list,
        description="轮次段条目，只允许 task_context",
    )
    tools: list[str] = Field(
        default_factory=list,
        description="工具段条目，业务知识能力名，由 Agent 按需调工具取回",
    )
    on_demand: OnDemand = Field(
        default_factory=OnDemand,
        description="按需工具供给配置",
    )
    tool_arguments: dict[str, dict[str, Any]] = Field(
        default_factory=dict,
        description=(
            "场景级的工具默认参数，按工具名索引。运行时把它与本轮模型给出的参数合并"
            "（模型优先），用于补齐那些「本场景恒定的参数」。"
        ),
    )

    @field_validator("tool_arguments")
    @classmethod
    def _check_tool_arguments(
        cls, value: dict[str, dict[str, Any]]
    ) -> dict[str, dict[str, Any]]:
        """校验默认参数的结构。

        为什么需要这个字段：MCP 工具的 inputSchema 里有必填参数（例如
        query_ontology 的 domain、search_kb 的 query）。这些参数要么是本场景
        恒定（domain），要么必须由本轮任务生成（query）。如果 Spec 不能声明，
        运行时只能二选一——凭空猜一个值（等于编造）或放弃调用（该能力形同不存在）。
        两种情况都是静默失效：模型以为有工具可用，实际调不动。

        占位符约定：字符串值里出现 {task} 表示用本轮任务文本填充。
        只支持这一个占位符——参数的取值来源只应有两种：配置里写死的常量，
        或本轮任务的文本。引入更多占位符会让 Profile 变成一个小型模板语言，
        而模板语言的错误只有跑到运行时才暴露。
        """

        for tool_name, arguments in value.items():
            if tool_name == "":
                raise ValueError(
                    "rendering.tool_arguments 的工具名不能为空："
                    "它用于把默认参数绑定到具体工具，空名无法绑定"
                )
            if not isinstance(arguments, dict) or not arguments:
                raise ValueError(
                    f"rendering.tool_arguments.{tool_name} 必须是非空对象："
                    "空对象表示「这个工具没有默认参数」，应当直接省略该键，"
                    "而不是留一个空壳——空壳会让读者以为已经配过"
                )
            for arg_name, arg_value in arguments.items():
                if arg_name == "":
                    raise ValueError(
                        f"rendering.tool_arguments.{tool_name} 的参数名不能为空"
                    )
                if isinstance(arg_value, str) and "{" in arg_value:
                    illegal = arg_value.replace("{task}", "")
                    if "{" in illegal or "}" in illegal:
                        raise ValueError(
                            f"rendering.tool_arguments.{tool_name}.{arg_name} 含不支持的占位符："
                            f"{arg_value}。只支持 {{task}}（本轮任务文本），"
                            "其它占位符会让参数在运行时变成一个没人填的坑"
                        )
        return value

    @model_validator(mode="after")
    def _check_turn_whitelist(self) -> Rendering:
        """V4：rendering.turn 只允许白名单内的条目。"""

        illegal = sorted({item for item in self.turn if item not in TURN_WHITELIST})
        if illegal:
            raise ValueError(
                "rendering.turn 只允许 task_context；业务知识必须放进 rendering.tools "
                "由 Agent 按需调工具取回（V3.2 能力供给模式），"
                f"当前非法项：{'、'.join(illegal)}"
            )
        return self

    @model_validator(mode="after")
    def _check_turn_tools_disjoint(self) -> Rendering:
        """V5：rendering.turn 与 rendering.tools 不允许有交集。"""

        overlap = sorted(set(self.turn) & set(self.tools))
        if overlap:
            raise ValueError(
                "rendering.turn 与 rendering.tools 不允许有交集："
                f"重复项 {'、'.join(overlap)} 同时出现在预取段与按需工具段，"
                "会导致同一能力既被提前写进上下文、又被要求调工具取回，"
                "既浪费预算又产生两份口径不一致的内容（V3.2 预取与按需取回互斥）"
            )
        return self


# ---------------------------------------------------------------------------
# 组合模型
# ---------------------------------------------------------------------------


class DeclaredMeasure(BaseModel):
    """场景级口径声明：本场景关心哪个指标，锁定哪一版口径。

    为什么口径需要声明在 Spec 里：路由原本只靠任务文本命中指标名来推导口径，
    一旦任务句子里没有指标名（典型是 follow-up，例如「那改善建议呢」），
    推导结果为空，模型视野里就没有版本号，会不带版本去调指标工具，
    取回同一指标多个版本的片段，口径随即脱轨。把口径写进 Spec 之后，
    它成为场景级常量，与每轮任务文本无关。

    属性:
        measure: 指标名，必须能在度量目录中按标准名或别名定位到唯一口径（V9-1）。
        definition_version: 锁定口径版本，例如 v2.3；必须存在且为 active（V9-2）。
            省略表示不锁定具体版本，按查询日期取当时生效的版本（历史回放用）。
        required: 该口径不可得时是否算关键缺失，默认算。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    measure: str = Field(
        min_length=1,
        description="指标名，必须能在度量目录中定位到对应口径",
    )
    definition_version: str | None = Field(
        default=None,
        min_length=1,
        description="锁定的口径版本，例如 v2.3；为空表示按查询日期取当时生效版本",
    )
    required: bool = Field(
        default=True,
        description="该口径不可得时是否算关键缺失，默认算",
    )


class ContextSection(BaseModel):
    """spec.context：预算、来源、策略、记忆与场景级口径五部分。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    budget: Budget = Field(description="Token 预算声明")
    sources: list[SourceDecl] = Field(
        min_length=1,
        description="上下文来源声明，至少一项，且至少一项为 critical",
    )
    policy: Policy = Field(
        default_factory=Policy,
        description="安全与治理策略",
    )
    memory: MemoryPolicy | None = Field(
        default=None,
        description="记忆策略，为空表示本场景不使用记忆能力",
    )
    measures: list[DeclaredMeasure] = Field(
        default_factory=list,
        description="场景级口径声明，按声明顺序作为口径约束的第一优先来源；"
        "为空表示本场景的口径只按任务文本推导",
    )

    @model_validator(mode="after")
    def _check_has_critical_source(self) -> ContextSection:
        """V3：sources 至少一项 criticality 为 critical。"""

        if not any(
            source.criticality == Criticality.CRITICAL for source in self.sources
        ):
            declared = "、".join(
                f"{source.provider}:{source.criticality.value}"
                for source in self.sources
            )
            raise ValueError(
                "sources 至少需要一项 criticality 为 critical：关键事实缺失时必须能够"
                " Fail Closed 阻断分析，若全部来源都是 important 或 optional，"
                f"缺失只会降级不会阻断，结论会在事实不全时照常给出（V3.2 关键事实 Fail Closed）。"
                f"当前声明：{declared}"
            )
        return self

    @model_validator(mode="after")
    def _check_degrade_order(self) -> ContextSection:
        """V6：degrade_order 每一项须对应 sources 的 purpose 或保留字。"""

        purposes = {source.purpose for source in self.sources}
        allowed = purposes | DEGRADE_RESERVED_PURPOSES
        unknown = [
            item for item in self.budget.degrade_order if item not in allowed
        ]
        if unknown:
            raise ValueError(
                "budget.degrade_order 中存在无法对应到任何来源的条目："
                f"{'、'.join(unknown)}。每一项必须是某个 sources 的 purpose，"
                "或保留字 optional_memory / important_case_summary；"
                "否则超预算时不知道应该降级哪一个来源，降级动作会静默失效"
                f"（V3.2 降级可执行性约束）。当前可用 purpose：{'、'.join(sorted(purposes))}"
            )
        return self

    @model_validator(mode="after")
    def _check_measures_unique(self) -> ContextSection:
        """V9-3：同一 Spec 内不得重复声明同一个指标。

        同一指标声明两次时，锁定哪一版取决于声明顺序，同一份 Spec 在不同读取
        路径上（路由、组装、审计回放）可能得到两种口径，正是场景级口径要消灭的
        不确定性。指标名不同但指向同一口径（一个写标准名、一个写别名）的情况
        在模型层看不出，由路由按目录解析后的标准名去重。
        """

        seen: set[str] = set()
        duplicated: list[str] = []
        for item in self.measures:
            if item.measure in seen:
                duplicated.append(item.measure)
            seen.add(item.measure)

        if duplicated:
            raise ValueError(
                "context.measures 存在重复声明的指标："
                f"{'、'.join(sorted(set(duplicated)))}。同一指标在场景级口径里"
                "只能声明一次，重复声明会让锁定哪一版取决于声明顺序，"
                "同一份 Spec 在路由、组装与审计回放中可能得到两种口径"
                "（V9-3 场景级口径唯一性）"
            )
        return self


class SpecBody(BaseModel):
    """spec：上下文段与渲染段。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    context: ContextSection = Field(description="上下文定义：预算、来源、策略、记忆")
    rendering: Rendering = Field(description="三段式渲染声明与按需工具配置")


class SpecMetadata(BaseModel):
    """metadata：Spec 的身份、生命周期与生效窗口。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(
        min_length=1,
        description="Spec 名称，同一场景系列内保持稳定，例如 timeliness-analysis",
    )
    version: str = Field(
        min_length=1,
        description="语义化版本号，形如 1.0.0，可带预发布后缀如 1.1.0-draft",
    )
    owner: str = Field(
        min_length=1,
        description="归属方，用于评审与变更追责",
    )
    status: SpecStatus = Field(
        description="生命周期状态：draft 编辑评审中，published 可被装载，deprecated 仅供回放",
    )
    effective_from: date | None = Field(
        default=None,
        description="生效起始日期，为空表示创建即生效",
    )
    effective_to: date | None = Field(
        default=None,
        description="生效截止日期，为空表示长期有效",
    )

    @field_validator("version")
    @classmethod
    def _check_version_format(cls, value: str) -> str:
        """校验版本号为语义化版本格式。"""

        if not _SEMVER_PATTERN.fullmatch(value):
            raise ValueError(
                f"metadata.version 必须是语义化版本号，形如 1.0.0（可带预发布后缀"
                f" 1.1.0-draft），当前值：{value}：版本号会在 Manifest 与缓存键中作为"
                "锁定依据参与比对，格式不一致会导致同一版本的缓存与审计记录无法对齐"
            )
        return value

    @model_validator(mode="after")
    def _check_effective_window(self) -> SpecMetadata:
        """V8：effective_from 不得晚于 effective_to。"""

        if (
            self.effective_from is not None
            and self.effective_to is not None
            and self.effective_from > self.effective_to
        ):
            raise ValueError(
                f"metadata.effective_from（{self.effective_from.isoformat()}）不能晚于 "
                f"metadata.effective_to（{self.effective_to.isoformat()}）："
                "起始日晚于截止日会形成空的生效窗口，Spec 将永远不可用，"
                "配置错误的生效窗口会让 Engine 在预期可用期间拒绝装载（V3.2 生效窗口约束）"
            )
        return self


class ContextSpec(BaseModel):
    """一份完整的上下文规格，对应一个 YAML 文件。

    apiVersion 与 kind 在 V3.2 中是固定取值，此处给默认值是为了支持程序内构造，
    显式写出错误取值仍会报错（V7）。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    apiVersion: str = Field(
        default=SPEC_API_VERSION,
        description="规格版本标识，V3.2 固定为 cep/v3",
    )
    kind: str = Field(
        default=SPEC_KIND,
        description="资源类型，固定为 ContextSpec",
    )
    metadata: SpecMetadata = Field(description="身份、生命周期与生效窗口")
    spec: SpecBody = Field(description="上下文段与渲染段")

    @field_validator("apiVersion")
    @classmethod
    def _check_api_version(cls, value: str) -> str:
        """V7：apiVersion 必须恒等于 cep/v3。"""

        if value != SPEC_API_VERSION:
            raise ValueError(
                f"apiVersion 必须为 {SPEC_API_VERSION}，当前值：{value}："
                "V3.2 的预算字段、能力供给模式与 policy 约束均以 cep/v3 为契约基准，"
                "旧版本 Spec 的字段语义不同（例如旧版 max_tokens 会被拆成 max_input 与"
                " output_reserve），混用会导致预算与降级行为不可预期"
            )
        return value

    @field_validator("kind")
    @classmethod
    def _check_kind(cls, value: str) -> str:
        """V7：kind 必须恒等于 ContextSpec。"""

        if value != SPEC_KIND:
            raise ValueError(
                f"kind 必须为 {SPEC_KIND}，当前值：{value}："
                "Spec 装载器只认 ContextSpec 这一资源类型，其它类型不会被解析为上下文规格"
            )
        return value

    # -- 对外方法 ---------------------------------------------------------

    def resolve_version(self) -> tuple[str, str]:
        """返回用于版本锁定的二元组 (name, version)。

        返回值用于 ResolvedSpec 与 Manifest 的 spec_version 字段：
        name 决定锁定的是哪一份场景规格，version 决定锁定的是哪一个版本，
        两者合起来才能唯一确定一份不可变的规格内容。
        """

        return (self.metadata.name, self.metadata.version)

    def is_published(self) -> bool:
        """判断 Spec 是否处于可被 Engine 装载的 published 状态。

        只有 published 允许装载：draft 仍在编辑评审，deprecated 仅用于历史回放，
        二者都不应进入实时上下文组装。
        """

        return self.metadata.status == SpecStatus.PUBLISHED

    def content_hash(self) -> str:
        """返回规格内容的稳定摘要，形如 sha256:加 64 位十六进制。

        序列化方式固定为 model_dump(mode="json") 加键名排序、紧凑分隔符，
        保证同内容必得同摘要，可用于缓存键、变更检测与 Manifest 溯源。
        """

        payload = json.dumps(
            self.model_dump(mode="json"),
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
        digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
        return f"sha256:{digest}"

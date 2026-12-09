"""阶段 5 上下文组装（cep.builder）的对外数据契约。

本模块只定义「组装产物的形状」，不含任何组装逻辑与任何数值计算：

    - BundleSection：Bundle 里的一段文本及其出处；
    - ToolSpec：下发给 Agent 的一个只读工具及其口径约束；
    - BudgetDeclared：Spec 声明的预算上限（不是 CEP 算出来的用量）；
    - BundleContext：stable、turn、tools、on_demand 四段；
    - ContextBundle：Bundle 的身份、四段上下文、预算声明与告警。

为什么类名叫 BudgetDeclared 而不是 Budget：
    V3.2 原则 7 要求 Engine 不自算 token。名字里带 Declared，是为了让任何读到
    这个类型的人一眼看出它是「意图声明」而不是「用量统计」。若沿用 Budget 这个
    短名，下游很容易把它误读成 CEP 计算出来的实际预算，进而在降级判断里与
    Runtime 的真实用量对不上，形成两套口径。

为什么 ContextBundle 里没有任何 token 数值字段：
    实际用量只有 Runtime 或模型网关说得准（tokenizer 版本、系统注入包装都会造成
    差异），CEP 自己估一份必然与账单对不上。因此本模块的模型统一采用三重约束：

        1. 禁止额外字段（extra=forbid），token 一类字段根本写不进来；
        2. 装载前显式拦截 token、usage、estimate 一类字段名，并给出中文说明，
           避免调用方看到 pydantic 的通用报错后改错方向；
        3. 不提供任何估算方法或估算入口——没有入口，就没有被误调用的可能。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field, model_validator

__all__ = [
    "FORBIDDEN_USAGE_FIELD_HINTS",
    "BundleSection",
    "ToolSpec",
    "BudgetDeclared",
    "BundleContext",
    "ContextBundle",
]

#: 组装产物中禁止出现的字段名片段（小写比较）。
#:
#: 这些片段命中任一条即拒绝装载：它们都指向「CEP 自己统计了一份用量」这件事。
#: 只拦模型自身层级的键，不递归进入 on_demand、constraints、authz 这类由配置
#: 原样透传的字典——Provider 的参数名不在本模块的管辖范围内，递归拦截会把
#: 合法的工具参数一并拒掉。
FORBIDDEN_USAGE_FIELD_HINTS: Final[tuple[str, ...]] = (
    "token",
    "usage",
    "estimate",
    "estimated",
    "char_count",
    "char_length",
)


def _reject_usage_fields(data: Any, *, scope: str) -> Any:
    """在模型装载前拦截与 token 用量相关的字段名。

    参数:
        data: 原始输入数据；非映射类型（例如已是模型实例）直接放行。
        scope: 出错位置的中文描述，用于拼装错误信息。

    返回:
        原样返回输入数据，交由后续校验继续处理。

    异常:
        ValueError: 输入中出现任一被禁止的字段名时抛出。
    """

    if not isinstance(data, Mapping):
        return data

    hits: list[str] = []
    for key in data:
        lowered = str(key).lower()
        if any(hint in lowered for hint in FORBIDDEN_USAGE_FIELD_HINTS):
            hits.append(str(key))

    if hits:
        raise ValueError(
            f"{scope}不允许出现与 token 用量相关的字段：{'、'.join(sorted(hits))}。"
            "V3.2 原则 7 要求 Engine 不自算 token：CEP 只在 Spec 里声明预算上限，"
            "实际用量由 Runtime 或模型网关在调用时统计并回写 Manifest。"
            "CEP 自己再估一份必然与账单形成双口径，因此组装产物里不设这类字段"
        )

    return data


class BundleSection(BaseModel):
    """Bundle 中的一段文本。

    属性:
        section: 段名，与 Spec 声明的段名一一对应（如 role_and_constraints）。
        content: 段正文，原样保留提示词目录里的内容（含换行与缩进）；
            裁剪首尾空白会让段边界与评审时看到的版本不一致。
        source: 段落的可追溯出处，约定形如 prompt://cep/stable/role_and_constraints；
            为 None 表示该段尚无固定出处。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)

    section: str = Field(min_length=1, description="段名，与 Spec 声明的段名一致")
    content: str = Field(min_length=1, description="段正文，原样保留")
    source: str | None = Field(
        default=None,
        description="可追溯出处，约定形如 prompt://cep/stable/段名",
    )


class ToolSpec(BaseModel):
    """下发给 Agent 的一个只读工具及其口径约束。

    字段严格对齐 08 文档「阶段 4 产出：Bundle 的 tools 段」的结构，
    多出的 purpose 一律不下发：Agent 只需要知道「有什么工具、带什么约束」，
    不需要知道 CEP 内部的用途分类。

    属性:
        name: 工具名，即 Agent 侧看到的可调用名称。
        kind: 工具通道类型，当前固定为 mcp。
        description: 面向 Agent 的中文说明，帮助主模型判断该工具是否适用。
        constraints: 调用约束。基线来自工具目录，指标类工具会再叠加路由阶段
            measure_constraints 落下来的口径三键（measure、definition_version、valid_from）。
        authz: 鉴权声明（scope 与 readonly），只读约束在此体现。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(min_length=1, description="工具名")
    kind: str = Field(default="mcp", description="工具通道类型，当前固定为 mcp")
    description: str = Field(min_length=1, description="面向 Agent 的中文说明")
    constraints: dict[str, Any] = Field(
        default_factory=dict,
        description="调用约束，基线取自工具目录并叠加口径约束",
    )
    authz: dict[str, Any] = Field(
        default_factory=dict,
        description="鉴权声明，含 scope 与 readonly",
    )

    @model_validator(mode="before")
    @classmethod
    def _guard_usage_fields(cls, data: Any) -> Any:
        """工具描述层不允许夹带 token 用量字段。"""

        return _reject_usage_fields(data, scope="工具约束 ")


class BudgetDeclared(BaseModel):
    """Spec 声明的预算上限，不是 CEP 计算出来的用量。

    三个字段都是「意图」：max_input 是本次允许占用的输入上限，output_reserve 是
    留给模型输出的额度，degrade_order 是 Runtime 报超窗时该按什么顺序降级。
    CEP 只负责把它们从 Spec 原样搬进 Bundle，一个数字都不改、不算、不折算。

    模型设为不可变（frozen）：预算声明一旦组装完成就不允许被下游就地改小——
    「悄悄调低 max_input 让超预算消失」正是这条约束要防的事。

    属性:
        max_input: 上下文输入预算总量（token），取自 Spec 的 budget.max_input。
        output_reserve: 为模型输出预留的额度，取自 Spec 的 budget.output_reserve。
        degrade_order: 超预算时的降级顺序，取自 Spec 的 budget.degrade_order。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    max_input: int = Field(gt=0, description="Spec 声明的输入预算上限")
    output_reserve: int = Field(ge=0, description="Spec 声明的输出预留额度")
    degrade_order: list[str] = Field(
        default_factory=list,
        description="Spec 声明的降级顺序，Critical 不进入该序列",
    )

    @model_validator(mode="before")
    @classmethod
    def _guard_usage_fields(cls, data: Any) -> Any:
        """预算声明里不允许出现用量字段。"""

        return _reject_usage_fields(data, scope="budget_declared ")


class BundleContext(BaseModel):
    """Bundle 的四段上下文。

    能力供给模式下四段各自的分工是固定的：
        - stable：Spec 明确要求预载的稳定上下文（角色约束、稳定规则）；
        - turn：只可能包含任务上下文，业务数据原文一律不在此预载；
        - tools：由 Agent 按需调用的只读工具清单，口径约束随工具下发；
        - on_demand：需要时可继续检索的只读接口声明。

    属性:
        stable: 稳定段，顺序与 Spec 的 rendering.stable 一致。
        turn: 轮次段，只含任务上下文；业务知识由 tools 按需取回。
        tools: 工具段，按工具名升序排列。
        on_demand: 按需供给声明，原样取自 Spec 的 rendering.on_demand。
    """

    model_config = ConfigDict(extra="forbid")

    stable: list[BundleSection] = Field(
        default_factory=list,
        description="稳定段，顺序与 Spec 声明一致",
    )
    turn: list[BundleSection] = Field(
        default_factory=list,
        description="轮次段，只含任务上下文",
    )
    tools: list[ToolSpec] = Field(
        default_factory=list,
        description="工具段，按工具名升序",
    )
    on_demand: dict[str, Any] = Field(
        default_factory=dict,
        description="按需供给声明，原样取自 Spec",
    )

    @model_validator(mode="before")
    @classmethod
    def _guard_usage_fields(cls, data: Any) -> Any:
        """四段上下文里不允许出现 token 用量字段。"""

        return _reject_usage_fields(data, scope="context 段")


class ContextBundle(BaseModel):
    """阶段 5 的最终产物：一次组装的完整上下文包。

    字段严格对齐 08 文档「阶段 5 产出：Context Bundle 节选」，不含任何 token
    数值字段——用量由 Runtime 回写 Manifest，CEP 只记录不算。

    属性:
        bundle_id: Bundle 标识，由调用方注入；Builder 内部绝不生成，
            否则同一输入会产出不同快照，确定性无从谈起。
        manifest_id: 关联的 Manifest 标识，由调用方注入。
        profile_version: 场景规格版本，取自 Spec 的 metadata.version。
        context: 四段上下文。
        budget_declared: Spec 声明的预算上限。
        warnings: 不阻断组装、但必须留痕的提示，按固定顺序排列。
        degraded: 被降级的来源用途列表，取自路由剔除结果。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    bundle_id: str = Field(min_length=1, description="Bundle 标识，由调用方注入")
    manifest_id: str = Field(min_length=1, description="关联的 Manifest 标识")
    profile_version: str = Field(min_length=1, description="场景规格版本")
    context: BundleContext = Field(description="四段上下文")
    budget_declared: BudgetDeclared = Field(description="Spec 声明的预算上限")
    warnings: list[str] = Field(
        default_factory=list,
        description="不阻断组装的提示，按固定顺序排列",
    )
    degraded: list[str] = Field(
        default_factory=list,
        description="被降级的来源用途列表",
    )

    @model_validator(mode="before")
    @classmethod
    def _guard_usage_fields(cls, data: Any) -> Any:
        """Bundle 顶层不允许出现 token 用量字段。"""

        return _reject_usage_fields(data, scope="ContextBundle ")

    # -- 对外只读视图 -----------------------------------------------------

    @property
    def turn_is_empty(self) -> bool:
        """轮次段是否为空，供 Adapter 与测试做断言。

        业务数据必须靠 tools 按需取回，因此除任务上下文外，turn 应当为空。
        """

        return not self.context.turn

    @property
    def tool_names(self) -> list[str]:
        """下发的工具名列表，按当前顺序返回。"""

        return [tool.name for tool in self.context.tools]

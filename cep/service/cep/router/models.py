"""阶段 3 语义路由的对外数据契约。

字段名严格对齐 08 文档「阶段 3：RouteDecision」的数据形态，只额外补一个
dropped 字段，其余字段不多不少：

    - providers：本次路由确认保留的来源集合，顺序与 Spec 的 sources 声明一致；
    - measure_constraints：本次必须遵守的权威口径版本；
    - tools：本次供给给 Agent 的只读工具名，升序去重；
    - conflicts：不阻断分析、但必须留痕的冲突与缺失；
    - cache_hit：本阶段是否命中缓存；
    - dropped：被剔除的来源与原因（scope_denied 或 provider_unregistered）。

dropped 为什么必须作为字段存在，而不是只写日志：RouteDecision 若只记录「留下了
什么」，审计就无法回答「为什么 Spec 声明的某个来源没有出现在本次路由里」。日志里
固然能查到剔除动作，但 Manifest 回放需要与 decision 同版本、同结构的剔除依据，
否则同一份 RouteDecision 在不同时间点看会有两种解释。把剔除结果固化下来，
事后分诊可以直接回答「这条来源是被鉴权挡掉的，还是根本不在 Provider 注册表里」，
这两种情况的处置完全不同：前者要找权限管理员，后者要找配置维护人。

required 是派生字段，不是独立声明：它恒等于「criticality 为 critical」。把它做成
显式字段是为了让阶段 4 不必自己再判一遍关键度，同时在本模型里强制校验一致性，
避免出现「标注 required 为假、但关键度写着 critical」这类自相矛盾的记录。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from datetime import date
from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..core.types import Criticality

__all__ = [
    "DROP_REASON_SCOPE_DENIED",
    "DROP_REASON_PROVIDER_UNREGISTERED",
    "DROP_REASONS",
    "ProviderRoute",
    "MeasureConstraint",
    "DroppedSource",
    "RouteDecision",
]

#: 剔除原因：该来源对应工具的能力域 scope 未被授权。
DROP_REASON_SCOPE_DENIED: Final[str] = "scope_denied"

#: 剔除原因：该来源的 provider 不在 Provider 注册表中。
DROP_REASON_PROVIDER_UNREGISTERED: Final[str] = "provider_unregistered"

#: 允许的剔除原因集合。只允许这两个取值，是为了让 dropped 可以直接做聚合统计：
#: 若原因词表自由填写，「scope_count」这类审计口径就要靠字符串模糊匹配，
#: 统计结果会随措辞漂移。
DROP_REASONS: Final[frozenset[str]] = frozenset(
    {DROP_REASON_SCOPE_DENIED, DROP_REASON_PROVIDER_UNREGISTERED}
)


class ProviderRoute(BaseModel):
    """本次路由确认保留下来的一个来源。

    该对象是阶段 4 取数的直接依据：provider 决定找谁取，purpose 决定取什么用途的
    能力，required 决定取数失败时是否阻断分析，timeout_ms 决定等待多久。

    属性:
        provider: 提供方标识，取值与 Spec 的 sources[].provider 一致。
        purpose: 该来源承担的用途，取值与 Spec 的 sources[].purpose 一致。
        criticality: 关键度，原样继承 Spec 声明。
        required: 是否不可降级，恒等于 criticality 为 critical。
        timeout_ms: 单次取数超时（毫秒），来自 Spec 声明或按关键度取的默认值。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    provider: str = Field(
        min_length=1,
        description="提供方标识，例如 metric_platform、ontology、rag",
    )
    purpose: str = Field(
        min_length=1,
        description="该来源承担的用途，例如 metric_definitions",
    )
    criticality: Criticality = Field(
        description="关键度：critical 不可降级，important 允许降级，optional 不影响结论",
    )
    required: bool = Field(
        description="是否不可降级，恒等于 criticality 为 critical",
    )
    timeout_ms: int = Field(
        gt=0,
        description="单次取数超时（毫秒）",
    )

    @model_validator(mode="after")
    def _check_required_matches_criticality(self) -> ProviderRoute:
        """校验 required 与 criticality 一致。

        不一致的记录会让阶段 4 做出错误决策：标注 required 为真而关键度是 important，
        会把可降级的来源当成不可降级，一次超时就让整轮分析失败；反过来标注为假而
        关键度是 critical，则会让关键事实缺失被静默降级，正好绕过 Fail Closed。
        因此宁可在这里报错，也不让矛盾记录进入下游。
        """

        expected = self.criticality == Criticality.CRITICAL
        if self.required != expected:
            raise ValueError(
                f"required 与 criticality 不一致：provider {self.provider} 的 "
                f"criticality 为 {self.criticality.value}，required 必须为 {expected}，"
                f"当前值：{self.required}。required 是派生字段，"
                "唯一的计算方式就是「criticality 是否为 critical」"
            )
        return self


class MeasureConstraint(BaseModel):
    """本次路由锁定的单条权威口径约束。

    measure_constraints 是路由的关键产出：阶段 5 组装要按它过滤与校验取回的口径，
    阶段 7 的 Agent 主模型要按它传版本参数。因此这里锁定的是「指标名加版本号」，
    而不是一段说明文本——版本号是唯一能确定性裁决同一指标不同定义的锚点。

    顺序：Spec 的 context.measures 声明顺序在前，任务文本命中的新增指标按
    度量目录的确定性命中顺序在后。不要改成「命中说法长度降序」那种纯任务侧排序：
    场景级口径是配置里写死的常量，它的顺序应该由配置决定，否则同一份 Spec
    在不同任务文本下会给出不同的约束顺序，审计无法逐条比对。

    属性:
        measure: 指标标准名，即度量目录的 name 字段。
        definition_version: 当前生效的口径版本号，例如 v2.3。
        valid_from: 该版本的生效起始日期；为空表示不限起点。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    measure: str = Field(
        min_length=1,
        description="指标标准名，取自度量目录的 name",
    )
    definition_version: str = Field(
        min_length=1,
        description="当前生效的口径版本号，例如 v2.3",
    )
    valid_from: date | None = Field(
        default=None,
        description="该版本的生效起始日期，为空表示不限起点",
    )


class DroppedSource(BaseModel):
    """被本次路由剔除的一个 Spec 声明来源。

    属性:
        provider: 被剔除的提供方标识。
        purpose: 该来源原本承担的用途。
        reason: 剔除原因，只能是 scope_denied 或 provider_unregistered。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    provider: str = Field(min_length=1, description="被剔除的提供方标识")
    purpose: str = Field(min_length=1, description="该来源原本承担的用途")
    reason: str = Field(description="剔除原因：scope_denied 或 provider_unregistered")

    @field_validator("reason")
    @classmethod
    def _check_reason(cls, value: str) -> str:
        """剔除原因必须取固定词表内的值。"""

        if value not in DROP_REASONS:
            raise ValueError(
                f"reason 必须为 {' 或 '.join(sorted(DROP_REASONS))}，"
                f"当前值：{value}：scope_denied 表示能力域 scope 未授权，"
                "provider_unregistered 表示提供方不在注册表中。"
                "原因词表固定才能保证审计时可以直接按原因聚合"
            )
        return value


class RouteDecision(BaseModel):
    """阶段 3 的产出：本次任务实际使用哪些来源、遵守哪些口径、供给哪些工具。

    属性:
        route_id: 路由标识，由调用方注入；本阶段绝不自行生成。
        providers: 保留的来源集合，顺序与 Spec 声明一致。
        measure_constraints: 锁定的权威口径版本，顺序为命中说法长度降序、指标名升序。
        tools: 供给的只读工具名，升序去重。
        conflicts: 冲突与缺失留痕，不阻断分析。
        cache_hit: 是否命中缓存。W2 无缓存层，恒为 False。
        dropped: 被剔除的来源与原因，按剔除发生顺序排列。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    route_id: str = Field(
        min_length=1,
        description="路由标识，由调用方注入，用于 Manifest 溯源与快照比对",
    )
    providers: list[ProviderRoute] = Field(
        default_factory=list,
        description="保留的来源集合，顺序与 Spec 的 sources 声明一致",
    )
    measure_constraints: list[MeasureConstraint] = Field(
        default_factory=list,
        description="锁定的权威口径版本",
    )
    tools: list[str] = Field(
        default_factory=list,
        description="供给的只读工具名，升序去重",
    )
    conflicts: list[dict[str, Any]] = Field(
        default_factory=list,
        description="不阻断分析的冲突与缺失留痕，形如 type 加明细字段",
    )
    cache_hit: bool = Field(
        default=False,
        description="是否命中缓存；W2 无缓存层，恒为 False",
    )
    dropped: list[DroppedSource] = Field(
        default_factory=list,
        description="被剔除的来源与原因，按剔除发生顺序排列",
    )

    @field_validator("tools")
    @classmethod
    def _check_tools_deterministic(cls, value: list[str]) -> list[str]:
        """工具清单必须已升序去重。

        快照测试要求固定输入产出固定的工具清单；若允许乱序或重复，
        两份内容等价的 RouteDecision 会得到不同快照，告警里全是噪声。
        """

        if len(set(value)) != len(value):
            raise ValueError(
                f"tools 不允许重复，当前值：{value}："
                "同一工具被多个用途命中是正常情况，但下发清单必须去重"
            )
        if value != sorted(value):
            raise ValueError(
                f"tools 必须按名字升序排列，当前值：{value}："
                "固定顺序是快照测试与审计比对的前提，乱序会让等价决策产生不同快照"
            )
        return value

    # -- 便捷视图 ---------------------------------------------------------

    @property
    def required_providers(self) -> list[str]:
        """不可降级的来源名，按声明顺序返回，供阶段 4 做超时与降级决策。"""

        return [item.provider for item in self.providers if item.required]

    @property
    def dropped_providers(self) -> list[str]:
        """被剔除的来源名，按剔除顺序返回。"""

        return [item.provider for item in self.dropped]

    @property
    def measure_versions(self) -> dict[str, str]:
        """指标名到锁定版本号的映射，便于组装阶段按指标查版本。"""

        return {item.measure: item.definition_version for item in self.measure_constraints}

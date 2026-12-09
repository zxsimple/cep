"""场景解析的对外数据契约。

字段名严格对齐 08 文档「阶段 1：场景解析结果」的数据形态，在此基础上补一个
corroboration 字段：它记录「除命中层级之外，还有哪一级独立指向同一个 Profile」。

为什么要单独记 corroboration：08 文档明确「score 不是取最高分就定」，场景解析
的可信度来自两条独立路径同时指向同一 Profile（例如 Agent 默认场景命中，
关键词规则也命中同一场景）。把佐证与命中来源分开记录，Manifest 回放时才能回答
「这次解析是单一路径推断，还是两条独立路径互相印证」，而不是把佐证混进
resolved_by 里变成不可区分的字符串。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from enum import Enum

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

__all__ = [
    "ResolvedBy",
    "IntentCandidate",
    "Resolution",
]


class ResolvedBy(str, Enum):
    """本次解析由优先级链的哪一级命中。

    取值与 08 文档「阶段 0 场景解析的优先级链」三级一一对应：

        - USER_EXPLICIT：L1 用户显式选择（scene_hint 命中）；
        - AGENT_DEFAULT：L2 Agent 默认场景（default_profile 命中）；
        - INTENT_RULES：L3 意图规则分类（关键词与实体映射命中）。

    L4 澄清与拒绝不产生结果，因此没有对应取值：该层级直接抛 CEPError。
    """

    USER_EXPLICIT = "user_explicit"
    AGENT_DEFAULT = "agent_default"
    INTENT_RULES = "intent_rules"


class IntentCandidate(BaseModel):
    """L3 意图规则产出的一个候选场景。

    rule 是给审计看的命中依据，格式固定为英文冒号加英文逗号分隔的命中项：

        keyword:时效,转运,延误
        entity:华南区域,转运中心
        keyword:时效,转运;entity:华南区域

    matched_keywords 与 matched_entities 只记录真正命中的模式（按任务文本中出现的
    先后顺序），未命中的模式不出现——这样「为什么这个候选有分」可以直接对着
    任务原文核对，而不是去猜分母。

    属性:
        profile: 候选场景名。
        rule: 命中的规则串，写入 Manifest 供审计。
        score: 确定性打分结果，取值 0 到 1。
        matched_keywords: 命中的关键词，按在任务中出现的先后排序。
        matched_entities: 命中的实体，按在任务中出现的先后排序。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    profile: str = Field(
        min_length=1,
        description="候选场景名",
    )
    rule: str = Field(
        min_length=1,
        description="命中的规则串，形如 keyword:时效,转运;entity:华南区域",
    )
    score: float = Field(
        ge=0.0,
        le=1.0,
        description="确定性打分结果（关键词 0.6 + 实体 0.3 + 优先级最多 0.1）",
    )
    matched_keywords: list[str] = Field(
        default_factory=list,
        description="命中的关键词，按在任务文本中出现的先后排序",
    )
    matched_entities: list[str] = Field(
        default_factory=list,
        description="命中的实体，按在任务文本中出现的先后排序",
    )

    @field_validator("rule")
    @classmethod
    def _check_rule_format(cls, value: str) -> str:
        """校验规则串格式，避免审计记录出现不可解析的写法。"""

        prefixes = ("keyword:", "entity:")
        for part in value.split(";"):
            if not part.startswith(prefixes):
                raise ValueError(
                    f"rule 的每一段都必须以 keyword: 或 entity: 开头，当前值：{value}。"
                    "固定格式是为了让 Manifest 回放时能直接还原命中依据"
                )
        return value


class Resolution(BaseModel):
    """场景解析结果，即阶段 1 的产物。

    该对象会整体写入 Manifest：resolved_profile 与 resolved_by 回答
    「为什么是某个 Profile 在处理这个问题」，intent_candidates 与 corroboration
    回答「依据是什么」，spec_version 与两个布尔位回答「装载到的版本是否可用」。

    属性:
        resolved_profile: 最终锁定的场景名。
        resolved_by: 命中的优先级层级。
        intent_candidates: L3 完整候选列表（按 score 降序），命中层级为 L3 时
            用于解释结果，其它层级时用于审计与澄清。
        corroboration: 与 resolved_by 不同、但独立指向同一 Profile 的层级。
        spec_version: 锁定并装载的 Spec 版本号。
        schema_valid: Spec 是否通过 Schema 校验（能装载出来即为真）。
        effective: 装载到的版本当天是否处于生效窗口内。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    resolved_profile: str = Field(
        min_length=1,
        description="最终锁定的场景名，写入 Manifest 供审计",
    )
    resolved_by: ResolvedBy = Field(
        description="命中的优先级层级：user_explicit / agent_default / intent_rules",
    )
    intent_candidates: list[IntentCandidate] = Field(
        default_factory=list,
        description="L3 完整候选列表，按 score 降序",
    )
    corroboration: list[ResolvedBy] = Field(
        default_factory=list,
        description="与 resolved_by 不同、但独立指向同一 Profile 的层级",
    )
    spec_version: str = Field(
        min_length=1,
        description="锁定并装载的 Spec 版本号",
    )
    schema_valid: bool = Field(
        default=True,
        description="Spec 是否通过 Schema 校验",
    )
    effective: bool = Field(
        default=True,
        description="装载到的版本当天是否处于生效窗口内",
    )

    @model_validator(mode="after")
    def _check_corroboration(self) -> Resolution:
        """校验佐证列表：必须是不同层级且不重复，否则不构成独立佐证。"""

        if self.resolved_by in self.corroboration:
            raise ValueError(
                f"corroboration 不能包含 resolved_by 本身（{self.resolved_by.value}）："
                "佐证的意义是「另一条独立路径也指向同一 Profile」，同一层级重复计入"
                "会把单一路径包装成双路印证，正是 08 文档要避免的假置信"
            )

        if len(set(self.corroboration)) != len(self.corroboration):
            raise ValueError(
                "corroboration 不允许重复层级：重复项不会增加佐证强度，"
                "只会让 Manifest 里的记录看起来比实际更强"
            )

        return self

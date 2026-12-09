"""CEP 核心共享枚举。

本模块只放「跨模型、跨模块复用」的枚举，不引入任何项目内依赖，
以免造成 models、engine、api 之间的循环导入。所有枚举均继承 (str, Enum)，
保证 JSON 序列化、Pydantic 校验与字符串比较三处语义一致。
"""

from __future__ import annotations

from enum import Enum

__all__ = [
    "Criticality",
    "Sensitivity",
    "EvidenceAuthority",
    "SpecStatus",
]


class Criticality(str, Enum):
    """上下文条目的关键度。

    对应 PRD 中「关键 / 重要 / 可选」三档：
    CRITICAL 缺失时按 Fail Closed 处理（不得静默继续依赖）；
    IMPORTANT 缺失时允许降级并记录；OPTIONAL 缺失不影响结论。
    """

    CRITICAL = "critical"
    IMPORTANT = "important"
    OPTIONAL = "optional"


class Sensitivity(str, Enum):
    """上下文条目的敏感度等级。

    敏感度沿数据血缘继承：下游上下文不得低于其来源的最高敏感度。
    SECRET 级原文禁止落盘到不可信本地缓存。
    """

    PUBLIC = "public"
    INTERNAL = "internal"
    CONFIDENTIAL = "confidential"
    SECRET = "secret"


class EvidenceAuthority(str, Enum):
    """证据来源的权威性。

    权威性不可被覆盖：检索片段、历史记忆等 COMMUNITY 级证据不得替代
    AUTHORITATIVE 级的指标定义与业务语义。OFFICIAL 为官方文档/制度类来源。
    """

    AUTHORITATIVE = "authoritative"
    OFFICIAL = "official"
    COMMUNITY = "community"


class SpecStatus(str, Enum):
    """Spec（场景上下文规格）的生命周期状态。

    只有 PUBLISHED 状态的 Spec 才允许被 Engine 装载使用；
    DRAFT 仅用于编辑与评审，DEPRECATED 仅用于历史回放与审计。
    """

    DRAFT = "draft"
    PUBLISHED = "published"
    DEPRECATED = "deprecated"

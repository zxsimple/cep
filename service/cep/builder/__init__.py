"""CEP 上下文组装层（cep.builder）：阶段 5 的确定性组装。

本包把「Spec 声明的预载内容」「路由下发的工具清单」「按需检索声明」拼成一个
ContextBundle。对外一律从本包导入，不要依赖子模块路径：

    from cep.builder import ContextBuilder, ContextBundle

三条与其他包共享的工程约定：
    1. 只做组装，不做取数：业务数据原文由 Agent 在阶段 7 按需调工具取回；
    2. 只声明预算，不算 token：预算三个字段原样取自 Spec，实际用量由 Runtime
       统计后回写 Manifest（V3.2 原则 7）；
    3. 确定性优先：不读时钟、不用随机数、不调模型，Bundle 标识由调用方注入。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from .builder import (
    MEASURE_CONSTRAINT_PURPOSE,
    TURN_NOTICE,
    TURN_SECTION_ALLOWED,
    ContextBuilder,
)
from .models import (
    FORBIDDEN_USAGE_FIELD_HINTS,
    BudgetDeclared,
    BundleContext,
    BundleSection,
    ContextBundle,
    ToolSpec,
)

__all__ = [
    # 组装器
    "ContextBuilder",
    # 产物模型
    "ContextBundle",
    "BundleContext",
    "BundleSection",
    "ToolSpec",
    "BudgetDeclared",
    # 常量与约束
    "MEASURE_CONSTRAINT_PURPOSE",
    "TURN_SECTION_ALLOWED",
    "TURN_NOTICE",
    "FORBIDDEN_USAGE_FIELD_HINTS",
]

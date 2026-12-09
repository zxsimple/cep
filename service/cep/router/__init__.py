"""CEP 阶段 3 语义路由（Semantic Routing）包。

本包把「已锁定的 Spec 加任务实体」收敛成一次确定性的 RouteDecision：
本次用哪几个来源、遵守哪一版指标口径、下发哪些只读工具。对外只暴露两族符号，
调用方统一从本包导入，不要依赖子模块路径：

    - 模型层（models）：ProviderRoute、MeasureConstraint、DroppedSource 与
      RouteDecision，字段名对齐 08 文档「阶段 3：RouteDecision」，另加可审计的
      dropped 字段记录被剔除的来源与原因。
    - 路由层（router）：SemanticRouter.route 按 A1 至 A6 的顺序执行确认、过滤、
      口径锁定与工具解析，关键来源缺失时 Fail Closed 抛 CRITICAL_CONTEXT_MISSING。

依赖方向固定为 router -> models、catalog、spec、core，不存在反向依赖。
本包不读文件、不发网络请求、不调用任何模型，也不生成随机标识（route_id 由调用方
注入）；同一输入在任何机器、任何时刻都得到同一 RouteDecision，这是 Manifest 可回放
与快照测试的前提。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from .models import (
    DROP_REASON_PROVIDER_UNREGISTERED,
    DROP_REASON_SCOPE_DENIED,
    DROP_REASONS,
    DroppedSource,
    MeasureConstraint,
    ProviderRoute,
    RouteDecision,
)
from .router import (
    DEFAULT_TIMEOUT_MS,
    MEASURE_CONFLICT_MULTI_ACTIVE,
    MEASURE_CONFLICT_NO_ACTIVE,
    MEASURE_CONFLICT_NOT_EFFECTIVE,
    TOOL_CONFLICT_MISSING,
    SemanticRouter,
)

__all__ = [
    # models
    "ProviderRoute",
    "MeasureConstraint",
    "DroppedSource",
    "RouteDecision",
    "DROP_REASON_SCOPE_DENIED",
    "DROP_REASON_PROVIDER_UNREGISTERED",
    "DROP_REASONS",
    # router
    "SemanticRouter",
    "DEFAULT_TIMEOUT_MS",
    "TOOL_CONFLICT_MISSING",
    "MEASURE_CONFLICT_MULTI_ACTIVE",
    "MEASURE_CONFLICT_NO_ACTIVE",
    "MEASURE_CONFLICT_NOT_EFFECTIVE",
]

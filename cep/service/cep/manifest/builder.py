"""从流水线产物构造 Manifest 记录（cep.manifest.builder）。

调用方在注入环节只该做一件事：把本次解析的三个产物交给本模块，拿到一条记录
再交给 ManifestWriter 落盘。字段拼接集中在这里，避免每个调用点各写一遍映射，
也避免「某个调用点忘了记录 dropped」这类静默的审计缺口。

字段来源一览（对齐 08 文档阶段 6）:

    预载段      来自 bundle.context.stable，只记录段名与出处，不记录正文；
    工具清单    来自 bundle.context.tools，记录工具名、约束与鉴权；
    预算声明    来自 bundle.budget_declared，是 Spec 声明的上限；
    冲突与剔除  来自 decision.conflicts 与 decision.dropped；
    解析来源    来自 resolution.resolved_by，回答「为什么走这个场景」；
    耗时        由调用方注入，本模块不测时钟。

两条不会越界的红线:

    1. 不从 bundle 取任何 token 数值——Bundle 里本来就没有，CEP 只声明上限；
       runtime_usage 落盘时为 None，只能由 Runtime 或模型网关事后回写事件。
    2. 不预取业务数据——Manifest 只记录「预载了哪些稳定段、供给了哪些工具」，
       Fragment 原文属于阶段 7 的工具返回，由工具调用 Trace 关联本记录。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from enum import Enum
from typing import Any, Final

from ..builder import ContextBundle
from ..resolver import Resolution
from ..router import RouteDecision
from .models import (
    BudgetDeclaredRecord,
    LatencyMs,
    ManifestRecord,
    PreloadedEntry,
    ToolSupplied,
    content_digest,
    now_iso,
)

__all__ = ["DETERMINISTIC_ROUTE", "build_record"]

#: decisions.route 的取值。
#:
#: SemanticRouter 用的是确定性规则匹配，不调模型，因此本次组装的选路方式恒为
#: deterministic；把它写进账本是为了让「这次为什么是这几个来源」在路由策略将来
#: 引入模型判定时仍可区分。
DETERMINISTIC_ROUTE: Final[str] = "deterministic"


def _resolved_by_value(resolved_by: Enum | str) -> str:
    """把解析层级还原成字符串，兼容枚举与纯字符串两种实现。"""

    return resolved_by.value if isinstance(resolved_by, Enum) else str(resolved_by)


def build_record(
    *,
    bundle: ContextBundle,
    resolution: Resolution,
    decision: RouteDecision,
    principal_ref: str,
    spec_version: str,
    profile: str,
    latency_ms: LatencyMs | None = None,
    outcome: str = "success",
    error: dict[str, Any] | None = None,
) -> ManifestRecord:
    """把一次正式组装的产物映射成一条 Manifest 记录。

    参数:
        bundle: 阶段 4 产出的上下文包，提供标识、预载段、工具清单与预算声明。
        resolution: 阶段 1 的场景解析结果，提供场景解析层级。
        decision: 阶段 3 的路由决策，提供冲突与剔除留痕。
        principal_ref: 请求主体引用，例如 sub:u-chenxf@sf。
        spec_version: 本次锁定的 Spec 版本。
        profile: 场景名，通常直接取 resolution.resolved_profile。
        latency_ms: 各阶段耗时；省略时按未测量处理（全零）。
        outcome: 本次结果，取 success、degraded 或 blocked。
        error: 拦截原因（错误码与说明），非 success 时使用。

    返回:
        内容摘要与时间戳已填好的 ManifestRecord；runtime_usage 为 None，
        等待 Runtime 或模型网关事后回写。

    异常:
        ValueError: 标识、预算或结果与记录契约冲突时由模型校验抛出。
    """

    preloaded = [
        PreloadedEntry(section=section.section, source=section.source)
        for section in bundle.context.stable
    ]
    tools_supplied = [
        ToolSupplied(
            name=tool.name,
            constraints=dict(tool.constraints),
            authz=dict(tool.authz),
        )
        for tool in bundle.context.tools
    ]
    budget_declared = BudgetDeclaredRecord(
        max_input=bundle.budget_declared.max_input,
        output_reserve=bundle.budget_declared.output_reserve,
        degrade_order=list(bundle.budget_declared.degrade_order),
    )

    # 先拼出「除 hash 与 ts 之外」的全部字段，再对该内容求摘要：摘要必须覆盖
    # 业务事实、又不能把时间戳与摘要自身卷进来（否则同内容的两次落盘摘要不同）。
    payload: dict[str, Any] = {
        "manifest_id": bundle.manifest_id,
        "bundle_id": bundle.bundle_id,
        "spec_version": spec_version,
        "profile": profile,
        "principal_ref": principal_ref,
        "resolved_by": _resolved_by_value(resolution.resolved_by),
        "preloaded": [item.model_dump(mode="json") for item in preloaded],
        "tools_supplied": [item.model_dump(mode="json") for item in tools_supplied],
        "decisions": {
            "route": DETERMINISTIC_ROUTE,
            "degraded": list(bundle.degraded),
        },
        "conflicts": [dict(conflict) for conflict in decision.conflicts],
        "dropped": [item.model_dump(mode="json") for item in decision.dropped],
        "budget_declared": budget_declared.model_dump(mode="json"),
        "runtime_usage": None,
        "latency_ms": (latency_ms or LatencyMs()).model_dump(mode="json"),
        "outcome": outcome,
        "error": dict(error) if error is not None else None,
    }

    return ManifestRecord(
        **payload,
        hash=content_digest(payload),
        ts=now_iso(),
    )

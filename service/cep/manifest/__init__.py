"""CEP Manifest 账本（cep.manifest）：阶段 6 的追加式记录与检索。

一次正式组装写一条记录，只追加不覆盖；运行时用量以事件追加回写，读取时合并成
视图。对外一律从本包导入，不要依赖子模块路径：

    from cep.manifest import ManifestWriter, build_record

本包不承担的四件事:

    1. 不算 token：预算只记录 Spec 声明的上限，实测用量只能由 Runtime 或模型网关
       回写（V3.2 原则 7）；
    2. 不存业务数据原文：Manifest 只记录「预载了哪些稳定段、供给了哪些工具」，
       Fragment 由阶段 7 的工具返回自带出处（V3.2 原则 6）；
    3. 不生成标识：manifest_id 与 bundle_id 全部来自调用方（ULID 只用于调用方新建
       记录的场合），本包内部不出现随机数；
    4. 不改历史：已落盘的主记录行永不重写，任何后到信息都以新行追加。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from .builder import DETERMINISTIC_ROUTE, build_record
from .errors import ManifestError
from .models import (
    FORBIDDEN_ESTIMATE_FIELD_HINTS,
    MANIFEST_TIMEZONE_NAME,
    OUTCOMES,
    RUNTIME_USAGE_EVENT,
    BudgetDeclaredRecord,
    LatencyMs,
    ManifestRecord,
    PreloadedEntry,
    RuntimeUsage,
    ToolSupplied,
    check_manifest_id,
    content_digest,
    is_event_line,
    is_runtime_usage_event,
    local_date_of,
    now_iso,
    parse_ts,
)
from .reader import ManifestReader
from .writer import ManifestWriter, runtime_usage_event

__all__ = [
    # 写入与检索
    "ManifestWriter",
    "ManifestReader",
    "build_record",
    # 记录模型
    "ManifestRecord",
    "PreloadedEntry",
    "ToolSupplied",
    "BudgetDeclaredRecord",
    "RuntimeUsage",
    "LatencyMs",
    # 异常
    "ManifestError",
    # 常量与工具
    "DETERMINISTIC_ROUTE",
    "RUNTIME_USAGE_EVENT",
    "OUTCOMES",
    "MANIFEST_TIMEZONE_NAME",
    "FORBIDDEN_ESTIMATE_FIELD_HINTS",
    "check_manifest_id",
    "content_digest",
    "is_event_line",
    "is_runtime_usage_event",
    "local_date_of",
    "now_iso",
    "parse_ts",
    "runtime_usage_event",
]

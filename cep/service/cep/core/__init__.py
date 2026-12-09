"""CEP 核心基础包：错误码、标识符、追加式账本与共享枚举。

对外只暴露稳定公共符号，调用方请统一从 cep.core 导入，不要直接依赖子模块内部实现。
"""

from __future__ import annotations

from .errors import (
    CEPError,
    CEPErrorCode,
    ERROR_SPECS,
    ErrorSpec,
    error_spec,
)
from .ids import ULID_LENGTH, new_ulid
from .jsonl import append_jsonl, iter_manifest_records, read_jsonl
from .types import Criticality, EvidenceAuthority, Sensitivity, SpecStatus

__all__ = [
    # errors
    "CEPErrorCode",
    "ErrorSpec",
    "ERROR_SPECS",
    "CEPError",
    "error_spec",
    # ids
    "new_ulid",
    "ULID_LENGTH",
    # jsonl
    "append_jsonl",
    "read_jsonl",
    "iter_manifest_records",
    # types
    "Criticality",
    "Sensitivity",
    "EvidenceAuthority",
    "SpecStatus",
]

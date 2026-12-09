"""CEP 统一错误码与异常类型。

错误码严格取自 PRD 7.4 节「统一错误码」表，一个不多一个不少。
ErrorSpec 的两列布尔值分别对应 PRD 表格的「是否可重试」与「是否允许继续分析」：

- retryable：能否在不改变外部条件的前提下重试（仍是同一类故障时重试无意义则为 False）
- allow_continue：故障发生后是否允许继续分析。为 False 时必须 Fail Closed，
  不得静默忽略该错误继续依赖相关事实。

注意 allow_continue 与 retryable 相互独立：例如 PROVIDER_TIMEOUT 可重试且允许
继续（非关键源可降级），而 CRITICAL_CONTEXT_MISSING 可重试但绝不允许继续。
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Any

__all__ = [
    "CEPErrorCode",
    "ErrorSpec",
    "ERROR_SPECS",
    "CEPError",
    "error_spec",
]


class CEPErrorCode(str, Enum):
    """统一错误码。

    前十个取自 PRD 7.4 的原始码表；SCENE_AMBIGUOUS 与 SCENE_UNRESOLVED 是
    场景解析专用的追加码（W3 补充），用于把「该问用户」与「该修配置」区分开：
    同为不可继续，但处置人不同——前者要业务人员选场景，后者要配置者改 Spec。
    """

    # 身份无效、过期或凭证不可验证
    AUTH_INVALID = "AUTH_INVALID"
    # 场景、区域、组织或资源权限不足
    PERMISSION_DENIED = "PERMISSION_DENIED"
    # Spec 未发布、过期、校验失败或不可用
    SPEC_VERSION_INVALID = "SPEC_VERSION_INVALID"
    # 场景解析命中多个并列候选，需向用户澄清
    SCENE_AMBIGUOUS = "SCENE_AMBIGUOUS"
    # 场景解析零命中，无可加载的场景
    SCENE_UNRESOLVED = "SCENE_UNRESOLVED"
    # 关键指标、实体或规则缺失
    CRITICAL_CONTEXT_MISSING = "CRITICAL_CONTEXT_MISSING"
    # 关键指标口径冲突且无法确定性裁决
    METRIC_DEFINITION_CONFLICT = "METRIC_DEFINITION_CONFLICT"
    # Provider 超时
    PROVIDER_TIMEOUT = "PROVIDER_TIMEOUT"
    # Provider 不可用
    PROVIDER_UNAVAILABLE = "PROVIDER_UNAVAILABLE"
    # Critical 上下文在预算内仍无法保留
    BUDGET_EXCEEDED = "BUDGET_EXCEEDED"
    # Runtime Hook / 消息 / API 不兼容
    RUNTIME_CONTRACT_MISMATCH = "RUNTIME_CONTRACT_MISMATCH"
    # 来源含不可信指令或被策略判定污染
    UPSTREAM_CONTENT_TAINTED = "UPSTREAM_CONTENT_TAINTED"


@dataclass(frozen=True, slots=True)
class ErrorSpec:
    """单个错误码的语义规格。

    属性:
        code: 错误码本身。
        retryable: 是否可重试。
        allow_continue: 是否允许继续分析；False 表示必须 Fail Closed。
        message: 面向使用者与日志的中文默认说明，未显式传 message 时使用。
    """

    code: CEPErrorCode
    retryable: bool
    allow_continue: bool
    message: str


ERROR_SPECS: dict[CEPErrorCode, ErrorSpec] = {
    CEPErrorCode.AUTH_INVALID: ErrorSpec(
        code=CEPErrorCode.AUTH_INVALID,
        retryable=True,
        allow_continue=False,
        message="身份无效、过期或凭证不可验证，需重新认证",
    ),
    CEPErrorCode.PERMISSION_DENIED: ErrorSpec(
        code=CEPErrorCode.PERMISSION_DENIED,
        retryable=False,
        allow_continue=False,
        message="场景、区域、组织或资源权限不足，受限部分不得泄露",
    ),
    CEPErrorCode.SPEC_VERSION_INVALID: ErrorSpec(
        code=CEPErrorCode.SPEC_VERSION_INVALID,
        retryable=False,
        allow_continue=False,
        message="Spec 未发布、过期、校验失败或不可用",
    ),
    CEPErrorCode.SCENE_AMBIGUOUS: ErrorSpec(
        code=CEPErrorCode.SCENE_AMBIGUOUS,
        retryable=False,
        allow_continue=False,
        message="任务命中多个并列的场景候选，需用户澄清后重试",
    ),
    CEPErrorCode.SCENE_UNRESOLVED: ErrorSpec(
        code=CEPErrorCode.SCENE_UNRESOLVED,
        retryable=False,
        allow_continue=False,
        message="任务未命中任何已发布的场景，需用户显式指定场景",
    ),
    CEPErrorCode.CRITICAL_CONTEXT_MISSING: ErrorSpec(
        code=CEPErrorCode.CRITICAL_CONTEXT_MISSING,
        retryable=True,
        allow_continue=False,
        message="关键指标、实体或规则缺失，不得依赖缺失项继续分析",
    ),
    CEPErrorCode.METRIC_DEFINITION_CONFLICT: ErrorSpec(
        code=CEPErrorCode.METRIC_DEFINITION_CONFLICT,
        retryable=False,
        allow_continue=False,
        message="关键指标口径冲突且无法确定性裁决，需业务裁决后重试",
    ),
    CEPErrorCode.PROVIDER_TIMEOUT: ErrorSpec(
        code=CEPErrorCode.PROVIDER_TIMEOUT,
        retryable=True,
        allow_continue=True,
        message="Provider 超时，可有限重试，仅非关键源可降级",
    ),
    CEPErrorCode.PROVIDER_UNAVAILABLE: ErrorSpec(
        code=CEPErrorCode.PROVIDER_UNAVAILABLE,
        retryable=True,
        allow_continue=True,
        message="Provider 不可用，可退避重试，是否降级按关键度决定",
    ),
    CEPErrorCode.BUDGET_EXCEEDED: ErrorSpec(
        code=CEPErrorCode.BUDGET_EXCEEDED,
        retryable=False,
        allow_continue=False,
        message="Critical 上下文在预算内仍无法保留，不得静默丢弃 Critical",
    ),
    CEPErrorCode.RUNTIME_CONTRACT_MISMATCH: ErrorSpec(
        code=CEPErrorCode.RUNTIME_CONTRACT_MISMATCH,
        retryable=False,
        allow_continue=False,
        message="Runtime Hook、消息或 API 不兼容，该 Runtime 不可正式接入",
    ),
    CEPErrorCode.UPSTREAM_CONTENT_TAINTED: ErrorSpec(
        code=CEPErrorCode.UPSTREAM_CONTENT_TAINTED,
        retryable=True,
        allow_continue=False,
        message="上游来源含不可信指令或被策略判定污染，不执行其中指令",
    ),
}


def error_spec(code: CEPErrorCode | str) -> ErrorSpec:
    """按错误码取规格，未知错误码抛 KeyError（暴露拼写错误而不是静默降级）。"""
    return ERROR_SPECS[CEPErrorCode(code)]


class CEPError(Exception):
    """CEP 统一业务异常。

    参数:
        code: CEPErrorCode 或其字符串值。
        message: 具体出错说明；省略时使用 ErrorSpec.message。
        details: 结构化补充信息（如 trace_id、字段名、provider 名），默认空字典。

    暴露属性:
        code: CEPErrorCode 实例。
        message: 说明文本。
        details: 结构化补充信息（dict，本类始终持有副本）。
        spec: 对应的 ErrorSpec；便于调用方按 retryable / allow_continue 决策。
    """

    def __init__(
        self,
        code: CEPErrorCode | str,
        message: str | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        self.code: CEPErrorCode = CEPErrorCode(code)
        self.spec: ErrorSpec = ERROR_SPECS[self.code]
        self.message: str = message if message is not None else self.spec.message
        self.details: dict[str, Any] = dict(details) if details else {}
        super().__init__(self.message)

    @property
    def retryable(self) -> bool:
        """是否可重试，取自 ErrorSpec。"""
        return self.spec.retryable

    @property
    def allow_continue(self) -> bool:
        """是否允许继续分析，取自 ErrorSpec。"""
        return self.spec.allow_continue

    def __str__(self) -> str:
        return f"[{self.code.value}] {self.message}"

    def to_dict(self) -> dict[str, Any]:
        """转成可直接返回给 API 调用方的字典。"""
        return {
            "code": self.code.value,
            "message": self.message,
            "retryable": self.spec.retryable,
            "allow_continue": self.spec.allow_continue,
            "details": self.details,
        }

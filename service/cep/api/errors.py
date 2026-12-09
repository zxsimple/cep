"""CEP API 层的异常处理器（cep.api.errors）。

本模块把三类进程内异常统一收敛成同一种 HTTP 错误响应体：

    CEPError            -> 按错误码映射状态码，保留 code、retryable、
                           allow_continue 与 details 四项（D2 契约）；
    ProviderError       -> 500，归为 PROVIDER_UNAVAILABLE（取数后端故障）；
    ManifestError       -> 500，归为未分类的 INTERNAL_ERROR（账本读写故障）；
    参数校验失败        -> 422，归为未分类的 INVALID_REQUEST；
    其它未捕获异常      -> 500，归为未分类的 INTERNAL_ERROR，不泄漏堆栈。

为什么状态码单独一张表而不是按错误的「严重程度」临时判断：
    状态码是对外契约的一部分，客户端据此决定弹选择框、改配置还是退避重试。
    把它做成表，一处改动即可全量生效，评审时也能一眼看出「同一个 4xx 家族里
    哪两个码的处置方式不同」。

D2 契约在本模块的落点：
    响应体固定带 code、retryable、allow_continue、details。其中
    SCENE_AMBIGUOUS（409，需用户选择）与 SCENE_UNRESOLVED（422，需补场景）是
    「该问用户」，SPEC_VERSION_INVALID（500）是「该修配置」。两者都不可继续，
    但处置人不同，因此客户端必须能只靠 code 分流，而不是去解析中文说明。

关于未分类字符串码：
    INTERNAL_ERROR、INVALID_REQUEST、MANIFEST_NOT_FOUND、TOOL_UNMAPPED 都不在
    CEPErrorCode 枚举内。它们描述的是「服务端基础设施或接口用法问题」，不属于
    PRD 7.4 定义的业务语义，混进枚举会污染「分析能不能继续」的判定。因此它们
    只出现在 HTTP 响应体里，并显式把 allow_continue 标为 False：这类错误发生时
    没有任何产物可交付。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from typing import Any, Final

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from ..core.errors import CEPError, CEPErrorCode, error_spec
from ..manifest import ManifestError
from ..provider import ProviderError
from .deps import get_request_id
from .schemas import ErrorBody, ErrorResponse

__all__ = [
    "CODE_INVALID_REQUEST",
    "CODE_INTERNAL_ERROR",
    "CODE_MANIFEST_NOT_FOUND",
    "CODE_TOOL_UNMAPPED",
    "ApiError",
    "register_exception_handlers",
]

#: 请求体或查询参数不符合接口契约时使用的未分类码。
CODE_INVALID_REQUEST: Final[str] = "INVALID_REQUEST"

#: 未分类的服务端故障码。
CODE_INTERNAL_ERROR: Final[str] = "INTERNAL_ERROR"

#: 账本里没有该标识时使用的未分类码。
CODE_MANIFEST_NOT_FOUND: Final[str] = "MANIFEST_NOT_FOUND"

#: 用途反查不到工具或工具没有可用的 Provider 映射时使用的未分类码。
CODE_TOOL_UNMAPPED: Final[str] = "TOOL_UNMAPPED"

#: 错误码到 HTTP 状态码的映射。
#:
#: 每一行的取值理由（写在这里，避免后人只改数字不知道语义）：
#:   AUTH_INVALID               401 身份无效，客户端应先重认证；
#:   PERMISSION_DENIED          403 身份有效但无权限，重试无意义；
#:   SCENE_AMBIGUOUS            409 命中多个并列场景，客户端应弹选择框让用户选；
#:   SCENE_UNRESOLVED           422 零命中，语义不可处理，需用户补场景；
#:   SPEC_VERSION_INVALID       500 配置故障，属于服务端资产问题，该修配置；
#:   CRITICAL_CONTEXT_MISSING   424 依赖的鉴权或来源没到位，请求本身没法完成；
#:   METRIC_DEFINITION_CONFLICT 409 口径冲突需业务裁决，属于冲突而非参数错误；
#:   PROVIDER_TIMEOUT           504 上游超时；
#:   PROVIDER_UNAVAILABLE       503 上游不可用，可退避重试；
#:   BUDGET_EXCEEDED            424 关键上下文装不进预算，依赖条件不满足；
#:   RUNTIME_CONTRACT_MISMATCH  502 上游 Runtime 契约不一致；
#:   UPSTREAM_CONTENT_TAINTED   422 内容被策略判定污染，语义不可处理。
_STATUS_BY_CODE: Final[dict[CEPErrorCode, int]] = {
    CEPErrorCode.AUTH_INVALID: 401,
    CEPErrorCode.PERMISSION_DENIED: 403,
    CEPErrorCode.SCENE_AMBIGUOUS: 409,
    CEPErrorCode.SCENE_UNRESOLVED: 422,
    CEPErrorCode.SPEC_VERSION_INVALID: 500,
    CEPErrorCode.CRITICAL_CONTEXT_MISSING: 424,
    CEPErrorCode.METRIC_DEFINITION_CONFLICT: 409,
    CEPErrorCode.PROVIDER_TIMEOUT: 504,
    CEPErrorCode.PROVIDER_UNAVAILABLE: 503,
    CEPErrorCode.BUDGET_EXCEEDED: 424,
    CEPErrorCode.RUNTIME_CONTRACT_MISMATCH: 502,
    CEPErrorCode.UPSTREAM_CONTENT_TAINTED: 422,
}

#: 映射表兜底状态码。出现表外错误码说明有人新增了枚举却忘了登记映射，
#: 此时按服务端故障处理并保留错误码，比静默返回 400 更容易被发现。
_FALLBACK_STATUS: Final[int] = 500


class ApiError(Exception):
    """HTTP 层自有的未分类异常。

    只用于「不属于 PRD 7.4 业务错误码、但必须以统一错误体返回」的场景，例如
    TOOL_UNMAPPED（接口用法问题）与 MANIFEST_NOT_FOUND（检索未命中）。
    与 CEPError 的区别是：CEPError 携带 ErrorSpec 并参与「分析能不能继续」的
    判定，而本类型不参与任何业务裁决，只决定这一次 HTTP 调用的响应。

    属性:
        code: 未分类错误码字符串。
        message: 面向使用者的中文说明。
        status_code: HTTP 状态码。
        details: 结构化补充信息。
        retryable: 是否可重试，默认 False。
        allow_continue: 是否允许继续分析，默认 False（这类错误没有产物可交付）。
    """

    def __init__(
        self,
        code: str,
        message: str,
        *,
        status_code: int,
        details: dict[str, Any] | None = None,
        retryable: bool = False,
        allow_continue: bool = False,
    ) -> None:
        self.code: str = code
        self.message: str = message
        self.status_code: int = status_code
        self.details: dict[str, Any] = dict(details) if details else {}
        self.retryable: bool = retryable
        self.allow_continue: bool = allow_continue
        super().__init__(message)

    def __str__(self) -> str:
        """按「[错误码] 说明」输出，与 CEPError 的字符串形态保持一致。"""

        return f"[{self.code}] {self.message}"


def _status_for(code: CEPErrorCode | str) -> int:
    """按错误码取 HTTP 状态码。

    参数:
        code: CEPErrorCode 实例或其字符串值。

    返回:
        对应的 HTTP 状态码；未登记的错误码返回 500。

    说明:
        未登记时返回兜底值而不是抛异常：错误处理路径本身再抛错，会让客户端
        收到一个既不是业务错误也不是统一错误体的响应，排查成本更高。
    """

    try:
        normalized = CEPErrorCode(code)
    except ValueError:
        return _FALLBACK_STATUS
    return _STATUS_BY_CODE.get(normalized, _FALLBACK_STATUS)


def _build_response(
    *,
    code: str,
    message: str,
    status_code: int,
    retryable: bool,
    allow_continue: bool,
    details: dict[str, Any] | None,
    request: Request,
) -> JSONResponse:
    """按统一外壳构造错误响应。

    参数:
        code: 错误码（可为未分类字符串）。
        message: 中文说明。
        status_code: HTTP 状态码。
        retryable: 是否可重试。
        allow_continue: 是否允许继续分析。
        details: 结构化补充信息。
        request: 当前请求，用于取可选的追踪标识。

    返回:
        含 ErrorResponse 结构的 JSONResponse。
    """

    body = ErrorResponse(
        error=ErrorBody(
            code=code,
            message=message,
            retryable=retryable,
            allow_continue=allow_continue,
            details=dict(details) if details else {},
            request_id=get_request_id(request),
        )
    )
    return JSONResponse(status_code=status_code, content=body.model_dump(mode="json"))


def _handle_cep_error(request: Request, exc: Exception) -> JSONResponse:
    """把 CEPError 映射成统一错误响应（D2 契约的出口）。

    两个布尔位一律取自 ERROR_SPECS（经 CEPError 的属性暴露），不在 API 层重算：
    同一错误码在进程内与 HTTP 上给出不同的 retryable，会让调用方对同一故障
    做出两种互相矛盾的处置。
    """

    error = exc if isinstance(exc, CEPError) else CEPError(CEPErrorCode.SPEC_VERSION_INVALID)
    return _build_response(
        code=error.code.value,
        message=error.message,
        status_code=_status_for(error.code),
        retryable=error.retryable,
        allow_continue=error.allow_continue,
        details=error.details,
        request=request,
    )


def _handle_api_error(request: Request, exc: Exception) -> JSONResponse:
    """把 API 层自有的未分类异常映射成统一错误响应。"""

    error = exc if isinstance(exc, ApiError) else ApiError(
        CODE_INTERNAL_ERROR,
        "服务端发生未分类故障",
        status_code=500,
    )
    return _build_response(
        code=error.code,
        message=error.message,
        status_code=error.status_code,
        retryable=error.retryable,
        allow_continue=error.allow_continue,
        details=error.details,
        request=request,
    )


def _handle_provider_error(request: Request, exc: Exception) -> JSONResponse:
    """把 ProviderError 映射成 500 + PROVIDER_UNAVAILABLE。

    为什么用 PROVIDER_UNAVAILABLE 而不是 503：503 表达「上游暂时不可用，稍后
    再来」，而这里是「Provider 侧发生了拿不到数据的硬故障」（夹具非法、请求与
    实现不一致、装载失败），重试同一请求不会变好。状态码选 500 表达「服务端错误」
    更准确，错误码仍取 PROVIDER_UNAVAILABLE 以便监控按来源聚合。
    """

    if isinstance(exc, ProviderError):
        provider_id = exc.provider_id
        message = exc.message
    else:  # pragma: no cover - 类型收窄兜底，正常不会走到
        provider_id = "unknown"
        message = "Provider 取数失败"

    spec = error_spec(CEPErrorCode.PROVIDER_UNAVAILABLE)
    return _build_response(
        code=CEPErrorCode.PROVIDER_UNAVAILABLE.value,
        message=f"Provider 取数或装载失败：{message}",
        status_code=500,
        retryable=spec.retryable,
        allow_continue=spec.allow_continue,
        details={"provider_id": provider_id, "reason": "provider_error"},
        request=request,
    )


def _handle_manifest_error(request: Request, exc: Exception) -> JSONResponse:
    """把 ManifestError 映射成 500 + INTERNAL_ERROR。

    账本读写失败不属于业务语义（ManifestError 的模块说明已解释为何不复用
    CEPError），因此使用未分类的 INTERNAL_ERROR，并把原始说明放进 details：

        - 用 PROVIDER_UNAVAILABLE 会误导监控去查数据源；
        - 用 SPEC_VERSION_INVALID 会误导运维去改配置；
        - 把原始 message 直接当 code 会破坏「code 是稳定词表」的约定。
    """

    manifest_id = getattr(exc, "manifest_id", "unknown")
    message = getattr(exc, "message", str(exc))
    return _build_response(
        code=CODE_INTERNAL_ERROR,
        message="Manifest 账本读写失败，本次请求不作为可审计事实成立",
        status_code=500,
        retryable=False,
        allow_continue=False,
        details={
            "manifest_id": manifest_id,
            "reason": "manifest_io_failed",
            "detail": message,
        },
        request=request,
    )


def _handle_validation_error(request: Request, exc: Exception) -> JSONResponse:
    """把参数校验失败映射成 422 + INVALID_REQUEST。

    首条校验说明会原样进入 message：身份字段被写进请求体时，那条中文说明就是
    调用方唯一需要的下一步动作（改成传请求头），把它埋在 details 里等于让人先
    学会解析嵌套结构。完整错误列表仍放在 details.errors 里，供排查多字段问题。
    """

    raw_errors = exc.errors() if isinstance(exc, RequestValidationError) else []
    errors: list[dict[str, Any]] = [
        {
            "loc": ".".join(str(part) for part in item.get("loc", ())),
            "msg": str(item.get("msg", "")),
            "type": str(item.get("type", "")),
        }
        for item in raw_errors
    ]
    first = errors[0]["msg"] if errors else "请求体或查询参数不符合接口契约"
    return _build_response(
        code=CODE_INVALID_REQUEST,
        message=f"请求不符合接口契约：{first}",
        status_code=422,
        retryable=False,
        allow_continue=False,
        details={"errors": errors, "reason": "request_validation_failed"},
        request=request,
    )


def _handle_unexpected(request: Request, exc: Exception) -> JSONResponse:
    """把未捕获异常映射成 500 + INTERNAL_ERROR，且不泄漏堆栈。

    details 只放异常类型名与一句固定说明：堆栈里可能有绝对路径、配置片段甚至
    连接串，把它们返回给调用方等于给自己开一个信息泄露面。排查所需的完整堆栈
    由进程日志承载，不经过 HTTP。
    """

    return _build_response(
        code=CODE_INTERNAL_ERROR,
        message="服务端发生未捕获异常，本次请求未产出任何可用上下文",
        status_code=500,
        retryable=False,
        allow_continue=False,
        details={
            "reason": "unexpected_error",
            "exception": type(exc).__name__,
        },
        request=request,
    )


def register_exception_handlers(app: FastAPI) -> None:
    """把全部异常处理器注册到应用上。

    注册顺序不影响匹配：Starlette 按异常类型的最近祖先选择处理器，
    CEPError、ApiError、ProviderError、ManifestError 都是具体类型，
    未命中的才落到 Exception。

    参数:
        app: 待注册的 FastAPI 实例。

    返回:
        无返回值，直接修改传入的应用。
    """

    app.add_exception_handler(CEPError, _handle_cep_error)
    app.add_exception_handler(ApiError, _handle_api_error)
    app.add_exception_handler(ProviderError, _handle_provider_error)
    app.add_exception_handler(ManifestError, _handle_manifest_error)
    app.add_exception_handler(RequestValidationError, _handle_validation_error)
    app.add_exception_handler(Exception, _handle_unexpected)

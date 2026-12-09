"""CEP API 层的依赖注入（cep.api.deps）。

本模块只做三件事：把装配好的进程内依赖挂进 AppState、从请求上下文取出 AppState、
从请求头取出已鉴权的身份与能力域 scope。它不读请求体，也不做任何业务判断。

D1 契约（鉴权形态）在本模块的落点：
    身份只从请求头来。X-CEP-Principal 携带主体引用（形如 sub:u-chenxf@sf），
    X-CEP-Scopes 携带逗号分隔的能力域 scope 列表。这是 MVP 的降级方案：真实凭证
    体系（签名串校验、过期判定、主体解析）在 W5 接入 DSH 时替换，当前实现只做到
    「请求头必须有值」与「scope 原样透传给 Provider」，不代表已达到生产鉴权水平。
    因此本模块没有任何从 body 取 user_id 或 scopes 的入口——没有入口，就没有
    被误用的可能。

为什么 AppState 用 dataclass 而不是 pydantic 模型：
    AppState 持有的是活对象（流水线、注册表、账本读写器），不是需要序列化的数据
    契约。用 pydantic 模型会诱导后来者把它 model_dump 出去，等于把内部装配结构
    暴露成对外契约。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Final

from fastapi import Request, Security
from fastapi.security import APIKeyHeader

from ..core.errors import CEPError, CEPErrorCode
from ..manifest import ManifestReader, ManifestWriter
from ..pipeline import ContextPipeline
from ..provider import ProviderRegistry

__all__ = [
    "STATE_ATTR",
    "PRINCIPAL_HEADER",
    "SCOPES_HEADER",
    "REQUEST_ID_HEADER",
    "AppState",
    "get_state",
    "get_principal",
    "get_scopes",
    "get_request_id",
]

#: AppState 在 app.state 上的属性名。
STATE_ATTR: Final[str] = "cep_state"

#: 主体引用请求头。缺失或为空一律视为身份无效。
PRINCIPAL_HEADER: Final[str] = "X-CEP-Principal"

#: 能力域 scope 请求头，逗号分隔。
SCOPES_HEADER: Final[str] = "X-CEP-Scopes"

#: 请求追踪请求头。可选，仅用于把错误响应与网关日志对上。
REQUEST_ID_HEADER: Final[str] = "X-Request-Id"


@dataclass(slots=True)
class AppState:
    """一次应用装配的进程内依赖集合。

    属性:
        pipeline: 五步流水线，负责场景解析、路由与组装。
        provider_registry: Provider 注册表，负责按 provider_id 取数。
        manifest_writer: 账本写入器，成功路径与拦截路径都经它落盘。
        manifest_reader: 账本读取器，列表与详情接口经它检索。
        config: 已装载的全局配置映射（cep.config.yaml），用于读取缺省预算等
            平台级约定；只读使用，不在请求路径上改写。
    """

    pipeline: ContextPipeline
    provider_registry: ProviderRegistry
    manifest_writer: ManifestWriter
    manifest_reader: ManifestReader
    config: dict[str, Any]


def get_state(request: Request) -> AppState:
    """从请求上下文取出装配好的 AppState。

    参数:
        request: 当前请求。

    返回:
        该应用实例的 AppState。

    异常:
        RuntimeError: 应用未按 create_app 装配（属于编程错误，不是客户端错误）。
            这里不抛 CEPError：CEPError 的语义是「业务分析能不能继续」，而
            「没装配好」是服务端部署问题，混用会让它看起来像一次业务拦截。
    """

    state = getattr(request.app.state, STATE_ATTR, None)
    if not isinstance(state, AppState):
        raise RuntimeError(
            f"应用状态未装配：app.state 上缺少 {STATE_ATTR}。"
            "请用 cep.api.app.create_app 构造应用，而不是手工 FastAPI()"
        )
    return state


#: OpenAPI 的 securityScheme 声明。
#:
#: 用 APIKeyHeader 而不是手写 request.headers.get，是为了让鉴权要求进入契约文件：
#: 手工读头时 FastAPI 不会在 OpenAPI 里留下任何痕迹，生成的客户端就不知道这些
#: 路由需要身份，调用方只能靠读源码或撞 401 才知道。声明成 scheme 之后，
#: components.securitySchemes 与每个路由的 security 段都会自动出现，
#: TS 客户端据此就能知道「这个接口必须先配置 principal」。
#: auto_error=False 是刻意的：校验与错误文案由本模块统一处理，
#: 让 FastAPI 抛它自己的 403 会绕过 CEPError 的错误体契约。
PRINCIPAL_SCHEME: Final[APIKeyHeader] = APIKeyHeader(
    name="X-CEP-Principal",
    scheme_name="CepPrincipal",
    auto_error=False,
    description=(
        "主体引用，形如 sub:u-chenxf@sf 或 svc:model-gateway。"
        "身份只从请求头传入，请求体携带身份字段会被拒绝。"
    ),
)

SCOPES_SCHEME: Final[APIKeyHeader] = APIKeyHeader(
    name="X-CEP-Scopes",
    scheme_name="CepScopes",
    auto_error=False,
    description=(
        "能力域列表，逗号分隔，例如 metric:read:sc,rag:read:kb。"
        "缺省为空表示未授予任何能力域。"
    ),
)


def get_principal(
    principal: str | None = Security(PRINCIPAL_SCHEME),
) -> str:
    """从 X-CEP-Principal 请求头取主体引用。

    这是 D1 契约的唯一身份入口：请求体里的任何身份字段都不参与判定，
    schemas.ResolveRequestBody 会直接拒绝带身份字段的请求。

    参数:
        principal: 由 APIKeyHeader 从 X-CEP-Principal 注入的原始值；
            auto_error=False 时缺失为 None，由本函数统一转成 AUTH_INVALID。

    返回:
        去除首尾空白的主体引用，例如 sub:u-chenxf@sf。

    异常:
        CEPError: 请求头缺失或为空（AUTH_INVALID）。缺失时一律视为身份无效，
            不做「匿名放行」：没有主体就无法写出一条可审计的账本记录，
            也无法判断它该有哪些能力域。
    """

    value = principal.strip() if isinstance(principal, str) else ""
    if not value:
        raise CEPError(
            CEPErrorCode.AUTH_INVALID,
            f"缺少请求头 {PRINCIPAL_HEADER}，或该请求头为空："
            "身份只能通过请求头传递（请求体不接受身份字段）。"
            "MVP 阶段请传形如 sub:u-chenxf@sf 的主体引用；"
            "没有主体时无法确定该授予哪些能力域，也无法写出可审计的账本记录",
            details={
                "header": PRINCIPAL_HEADER,
                "reason": "principal_missing",
                "auth_scheme": "mvp_header_identity",
            },
        )
    return value


def get_scopes(
    raw_scopes: str | None = Security(SCOPES_SCHEME),
) -> list[str]:
    """从 X-CEP-Scopes 请求头取已鉴权的能力域 scope 列表。

    解析规则：按逗号分隔，逐项去首尾空白，丢弃空项。空项必须丢弃而不是保留：
    空串会参与 Provider 侧的精确匹配但永远匹配不上，表现为「传了 scope 却没有
    权限」，把排查方向引到错误的地方。

    参数:
        raw_scopes: 由 APIKeyHeader 从 X-CEP-Scopes 注入的原始值；缺失为 None。

    返回:
        scope 列表；请求头缺失时返回空列表——「未授予任何能力域」是一个合法状态，
        由流水线按关键度裁决（关键来源被剔除时 Fail Closed），不在这一层抛错。
        顺序与重复保持原样，不在这里做归一化：授权结果本身是不可改写的鉴权事实。
    """

    if not isinstance(raw_scopes, str) or not raw_scopes.strip():
        return []
    return [item.strip() for item in raw_scopes.split(",") if item.strip()]


def get_request_id(request: Request) -> str | None:
    """取可选的请求追踪标识，用于把错误响应与网关日志对上。

    参数:
        request: 当前请求。

    返回:
        去除首尾空白后的追踪标识；请求头缺失或为空时返回 None。
    """

    raw = request.headers.get(REQUEST_ID_HEADER)
    if not isinstance(raw, str):
        return None
    value = raw.strip()
    return value or None

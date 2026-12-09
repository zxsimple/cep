"""CEP 平台 HTTP API 层（cep.api）：FastAPI 应用、路由与契约导出。

对外一律从本包导入，不要依赖子模块路径：

    from cep.api import create_app

本包与内部模块的分工：
    - cep.pipeline / cep.router / cep.builder 负责业务判定；
    - cep.manifest 负责账本；
    - cep.provider 负责取数；
    - 本包只做「把一次 HTTP 请求变成对上述模块的一次调用」，并把结果或错误
      整形为稳定契约。任何业务规则都不在本包里复制一份。

三条与其他包共享的工程约定：
    1. 身份只从请求头来（D1）：请求体不接受 user_id、principal、scopes 一类字段。
       当前是 MVP 降级方案，不代表生产鉴权水平，真实凭证在 W5 接入 DSH 时替换。
    2. 错误码可分流（D2）：响应体固定带 code、retryable、allow_continue、details，
       客户端只按 code 判断「该问用户」还是「该修配置」。
    3. 模块级 app 为 None：装配会读配置，import 阶段不做任何 IO；
       生产用 uvicorn --factory 调用 create_app，测试用临时目录显式构造。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from .app import APP_TITLE, APP_VERSION, create_app
from .app import app as app
from .deps import (
    PRINCIPAL_HEADER,
    REQUEST_ID_HEADER,
    SCOPES_HEADER,
    AppState,
    get_principal,
    get_scopes,
    get_state,
)
from .errors import ApiError, register_exception_handlers
from .routes import router
from .schemas import (
    ErrorBody,
    ErrorResponse,
    HealthResponse,
    ManifestListItem,
    ManifestListResponse,
    ResolveRequestBody,
    ResolveResponseBody,
    RuntimeUsageBody,
    ToolInvokeBody,
    ToolInvokeResponse,
)

__all__ = [
    # 应用装配
    "create_app",
    "app",
    "APP_TITLE",
    "APP_VERSION",
    "router",
    "register_exception_handlers",
    # 依赖与身份
    "AppState",
    "get_state",
    "get_principal",
    "get_scopes",
    "PRINCIPAL_HEADER",
    "SCOPES_HEADER",
    "REQUEST_ID_HEADER",
    # 异常
    "ApiError",
    # 契约模型
    "ResolveRequestBody",
    "ResolveResponseBody",
    "RuntimeUsageBody",
    "ErrorBody",
    "ErrorResponse",
    "ManifestListItem",
    "ManifestListResponse",
    "ToolInvokeBody",
    "ToolInvokeResponse",
    "HealthResponse",
]

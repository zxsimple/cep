"""CEP 平台 HTTP 层的数据契约（cep.api.schemas）。

本模块刻意与 cep.pipeline、cep.manifest、cep.provider 的内部模型解耦。内部模型的
字段名是给审计与日志用的（例如 principal_ref、granted_scopes、dropped），直接拿
它们当 OpenAPI 的请求体，等于把内部命名固化成对外契约：任何一次内部重构都会变成
客户端的破坏性变更。因此这里只声明「HTTP 上看得见什么」：

    - 请求体只承载业务输入，不承载任何身份信息（D1 契约）；
    - 响应体把内部产物装进 dict，细粒度结构由内部模型自己演进；
    - 错误体固定带 code、retryable、allow_continue、details 四项（D2 契约）。

D1：身份只从请求头来。
    MVP 阶段用 X-CEP-Principal 与 X-CEP-Scopes 两个请求头承载已鉴权的身份与能力域
    scope。这是降级方案，真实凭证体系在 W5 接入 DSH 时替换，因此本模块不代表、
    也不宣称已达到生产鉴权水平。请求体模型里没有、也不允许出现 user_id、principal、
    scopes 一类字段：客户端若把身份塞进 body，会同时被 extra=forbid 与显式校验器
    拒绝，并收到「身份必须通过请求头传递」的中文说明。

D2：错误码要能被客户端分流。
    ErrorBody 固定携带 code 与两个布尔位：retryable 回答「能不能重试」，
    allow_continue 回答「能不能继续分析」。SCENE_AMBIGUOUS 与 SCENE_UNRESOLVED
    属于「该问用户」，SPEC_VERSION_INVALID 属于「该修配置」，客户端按 code 分流，
    不需要解析 message 文本。两个布尔位一律取自 cep.core.errors 的 ERROR_SPECS，
    避免 API 层另立一套口径。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import date
from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..manifest import ManifestRecord

__all__ = [
    "FORBIDDEN_IDENTITY_KEYS",
    "MAX_MANIFEST_BATCH_RECORDS",
    "ResolveRequestBody",
    "ResolveResponseBody",
    "RuntimeUsageBody",
    "CapabilityTokenBody",
    "CapabilityTokenResponse",
    "ProviderReadBody",
    "ProviderReadResponse",
    "ManifestBatchBody",
    "ManifestBatchResponse",
    "ErrorBody",
    "ErrorResponse",
    "ManifestListItem",
    "ManifestListResponse",
    "ToolInvokeBody",
    "ToolInvokeResponse",
    "HealthResponse",
]

#: 批量上报单次允许的记录条数上限。
#:
#: 100 条的取值理由：它是「一次网络请求能承载的合理批量」与「单条记录出错时
#: 需要重试的范围」之间的折中。再大就需要分页协议（游标、断点续传），
#: 而账本本身是追加式的，分页带来的收益不足以抵消协议复杂度。
MAX_MANIFEST_BATCH_RECORDS: Final[int] = 100

#: 请求体中禁止出现的身份字段名（小写比较）。
#:
#: 这些键都是从「body 也能传身份」这条旧路遗留下来的命名。列表覆盖常见写法：
#: user_id 与 principal 指向主体，scopes 与 granted_scopes 指向已授权能力域，
#: authorization 指向凭证本身。命中即拒绝，并把正确做法写进错误信息。
FORBIDDEN_IDENTITY_KEYS: Final[frozenset[str]] = frozenset(
    {
        "user_id",
        "userid",
        "principal",
        "principal_ref",
        "scopes",
        "granted_scopes",
        "authorization",
        "x_cep_principal",
        "x_cep_scopes",
    }
)

#: 身份字段被写进请求体时的统一中文说明。
#:
#: 单独抽成常量而不是在错误里内联，是因为校验器与测试都要断言同一段文字：
#: 「身份必须通过请求头传递」这句话是 D1 契约的对外口径，只允许有一个版本。
IDENTITY_IN_HEADER_HINT: Final[str] = (
    "身份必须通过请求头传递：X-CEP-Principal 传主体引用（形如 sub:u-chenxf@sf），"
    "X-CEP-Scopes 传逗号分隔的能力域 scope 列表。"
    "把身份放进请求体会让同一份请求在账本里出现两个互相矛盾的主体，"
    "审计无法回答「到底是谁发起的」"
)


def _reject_identity_fields(data: Any) -> Any:
    """在模型装载前拦截请求体里的身份字段。

    为什么要显式拦一道而不是只靠 extra=forbid：
        额外字段被拒时的默认报错只说明「这个键不认识」，客户端的第一反应通常是
        换一个键名再试，或者去关掉校验；而真正的问题是「身份压根不该走 body」。
        因此这里先截住命中名单的键，并把正确的请求头写法一并返回。

    参数:
        data: 待装载的原始输入；非映射类型（例如已是模型实例）直接放行。

    返回:
        原样返回输入，交由后续字段校验继续处理。

    异常:
        ValueError: 输入中出现任一身份字段名时抛出，信息里带正确做法。
    """

    if not isinstance(data, Mapping):
        return data

    hits = sorted(str(key) for key in data if str(key).lower() in FORBIDDEN_IDENTITY_KEYS)
    if hits:
        raise ValueError(f"请求体不接受身份字段：{'、'.join(hits)}。{IDENTITY_IN_HEADER_HINT}")

    return data


class ResolveRequestBody(BaseModel):
    """POST /v1/context/resolve 的请求体。

    字段与 cep.pipeline.ResolveRequest 的输入部分一一对应，唯一的删减是
    granted_scopes：它由 X-CEP-Scopes 请求头提供，body 里不接受（D1 契约）。

    属性:
        agent_id: 发起请求的 Agent 标识，进账本供审计。
        task: 用户任务原文，场景解析与度量匹配都读它。
        session_id: 会话标识，用于把同一会话的多次解析串起来。
        scene_hint: 用户显式选择的场景名；None 表示交给解析链推断。
        default_profile: Agent 创建时配置的默认场景；None 表示未配置。
        runtime: Runtime 侧补充信息（注入点、运行环境），本层只透传不解释。
        model: Runtime 侧的模型信息（模型名、版本等），只透传不解释。
            内部 ResolveRequest 只有一个 runtime 透传位，因此本字段在装配时
            以 runtime["model"] 的形式合并进去，不静默丢弃。
    """

    model_config = ConfigDict(extra="forbid")

    agent_id: str = Field(min_length=1, description="发起请求的 Agent 标识")
    task: str = Field(min_length=1, description="用户任务原文")
    session_id: str = Field(min_length=1, description="会话标识")
    scene_hint: str | None = Field(
        default=None,
        description="用户显式选择的场景名；空表示交给解析链推断",
    )
    default_profile: str | None = Field(
        default=None,
        description="Agent 创建时配置的默认场景；空表示未配置",
    )
    runtime: dict[str, Any] = Field(
        default_factory=dict,
        description="Runtime 侧补充信息，本层只透传不解释",
    )
    model: dict[str, Any] = Field(
        default_factory=dict,
        description="Runtime 侧模型信息，装配时并入 runtime 透传",
    )

    @model_validator(mode="before")
    @classmethod
    def _guard_identity_in_body(cls, data: Any) -> Any:
        """拒绝请求体里的身份字段，落实 D1 契约。"""

        return _reject_identity_fields(data)


class ResolveResponseBody(BaseModel):
    """POST /v1/context/resolve 的成功响应。

    三段产物各回答一个审计问题：resolution 回答「为什么是这个场景」，
    decision 回答「为什么用这些来源与口径」，bundle 回答「Agent 最终拿到了什么」。
    三者都以 dict 形式返回，字段演进交给内部模型，HTTP 契约只保证键存在。

    属性:
        bundle: ContextBundle 的 JSON 表示。
        resolution: Resolution 的 JSON 表示。
        decision: RouteDecision 的 JSON 表示。
        manifest_id: 本次落盘使用的账本标识，客户端可用它回查审计记录。
        bundle_id: 本次组装的上下文包标识。
    """

    model_config = ConfigDict(extra="forbid")

    bundle: dict[str, Any] = Field(description="上下文包，对应 ContextBundle 的 JSON 表示")
    resolution: dict[str, Any] = Field(description="场景解析结果，对应 Resolution")
    decision: dict[str, Any] = Field(description="语义路由决策，对应 RouteDecision")
    manifest_id: str = Field(description="账本标识，用于回查 Manifest")
    bundle_id: str = Field(description="上下文包标识")


class RuntimeUsageBody(BaseModel):
    """POST /v1/manifests/{manifest_id}/runtime-usage 的请求体。

    这三个字段的值只能由 Runtime 或模型网关在真实调用之后给出（V3.2 原则 7：
    Engine 不自算 token）。CEP 侧只做落盘，不校验数值是否「合理」——它没有
    资格校验自己算不出来的量。

    属性:
        input_tokens: 网关实测的输入用量，计费侧权威值。
        source: 回写方标识，例如 model_gateway。
        measured_by: 计量实现标识，例如 claude-agent-sdk。
    """

    model_config = ConfigDict(extra="forbid")

    input_tokens: int = Field(ge=0, description="网关回写的输入用量实测值")
    source: str = Field(min_length=1, description="回写方标识，例如 model_gateway")
    measured_by: str = Field(min_length=1, description="计量实现标识，例如 claude-agent-sdk")


class ErrorBody(BaseModel):
    """错误响应体中的 error 对象。

    code 与两个布尔位是客户端分流的全部依据（D2 契约）：
        - SCENE_AMBIGUOUS（409）：命中多个并列场景，客户端应弹选择框让用户选；
        - SCENE_UNRESOLVED（422）：零命中，客户端应要求用户显式指定场景；
        - SPEC_VERSION_INVALID（500）：配置故障，客户端不该重试，该找人修配置。
    retryable 与 allow_continue 直接取自 cep.core.errors.ERROR_SPECS，不在此另立
    一套口径：同一错误码在进程内与 HTTP 上必须给出同一个布尔组合。

    属性:
        code: 错误码；来自 CEPErrorCode 的值，少数未分类故障用字符串码
            （INVALID_REQUEST、INTERNAL_ERROR、MANIFEST_NOT_FOUND、TOOL_UNMAPPED）。
        message: 面向使用者的中文说明。
        retryable: 是否可在不改变外部条件的前提下重试。
        allow_continue: 是否允许继续分析；False 表示必须 Fail Closed。
        details: 结构化补充信息，例如字段名、provider 名、trace 标识。
        request_id: 请求追踪标识；请求未带 X-Request-Id 时为 None。
    """

    model_config = ConfigDict(extra="forbid")

    code: str = Field(min_length=1, description="错误码，客户端据此分流")
    message: str = Field(min_length=1, description="面向使用者的中文说明")
    retryable: bool = Field(description="是否可重试")
    allow_continue: bool = Field(description="是否允许继续分析；False 表示必须 Fail Closed")
    details: dict[str, Any] = Field(default_factory=dict, description="结构化补充信息")
    request_id: str | None = Field(default=None, description="请求追踪标识")


class ErrorResponse(BaseModel):
    """全部错误响应的统一外壳，保证客户端只需解一层 error。"""

    model_config = ConfigDict(extra="forbid")

    error: ErrorBody = Field(description="错误主体")


class ManifestListItem(BaseModel):
    """账本列表里的一行，只放检索与列表展示需要的字段。

    刻意不回传 full record：列表接口一次可能返回上百条，把预载段、工具清单、
    冲突留痕全带上会让响应体膨胀到客户端无法解析，而这些内容的查看方是单条
    详情接口（GET /v1/manifests/{manifest_id}）。

    属性:
        manifest_id: 账本标识，可直接用于详情接口。
        bundle_id: 关联的上下文包标识。
        profile: 场景名，便于按场景核对。
        spec_version: 本次锁定的 Spec 版本。
        outcome: 结果，取 success、degraded、blocked 之一。
        ts: 落盘时刻的 ISO 8601 时间戳，带时区。
    """

    model_config = ConfigDict(extra="forbid")

    manifest_id: str = Field(description="账本标识")
    bundle_id: str = Field(description="关联的上下文包标识")
    profile: str = Field(description="场景名")
    spec_version: str = Field(description="本次锁定的 Spec 版本")
    outcome: str = Field(description="结果：success、degraded 或 blocked")
    ts: str = Field(description="落盘时刻，ISO 8601 带时区")


class ManifestListResponse(BaseModel):
    """账本列表响应。

    属性:
        items: 按时间倒序的账本条目。
        total: 本次返回的条数；与 limit 配合可判断是否还有更早的记录。
    """

    model_config = ConfigDict(extra="forbid")

    items: list[ManifestListItem] = Field(description="账本条目，按时间倒序")
    total: int = Field(ge=0, description="本次返回的条数")


class ToolInvokeBody(BaseModel):
    """POST /v1/tools/invoke 的请求体：HTTP 形态的 MCP Facade 入参。

    能力供给模式下，Agent 主模型在分析过程中按需调只读工具；本接口是那次调用
    的 HTTP 落点。请求体只描述「要什么」，不描述「我是谁」——身份仍走请求头
    （D1 契约），因为再次鉴权必须基于平台侧已确认的主体，而不是工具调用方自述。

    属性:
        task: 当前任务原文，Provider 可能需要它做相关性判断。
        purpose: 工具用途（metric_definitions 等），用于从工具目录反查工具名。
        constraints: 口径约束，例如 measure、definition_version；原样下发给 Provider。
        on_date: 口径生效判断的基准日期；None 表示按 Provider 默认语义处理。
    """

    model_config = ConfigDict(extra="forbid")

    task: str = Field(min_length=1, description="当前任务原文")
    purpose: str = Field(min_length=1, description="工具用途，例如 metric_definitions")
    constraints: dict[str, Any] = Field(
        default_factory=dict,
        description="口径约束，例如 measure 与 definition_version",
    )
    on_date: date | None = Field(
        default=None,
        description="口径生效判断的基准日期；空表示不按日期过滤",
    )


class ToolInvokeResponse(BaseModel):
    """POST /v1/tools/invoke 的响应：一次取数的结果。

    fragments 每条必须自带 source_uri、version、valid_from、taint：能力供给模式
    的落地要求是「证据自带出处」，没有出处的片段无法进入任何结论。本接口把它们
    原样返回，不在 API 层裁剪，避免客户端拿到一份无法溯源的证据。

    属性:
        provider_id: 实际执行取数的提供方标识。
        purpose: 本次取数的业务用途，原样回显便于客户端对账。
        fragments: 片段列表，每条的完整字段见 cep.provider.Fragment。
        filtered_out: 被授权过滤掉的条数，用于判断「空结果」是否正常。
        latency_ms: Provider 侧实测耗时（毫秒），不是估算值。
        warnings: 面向使用者的中文提示，例如 scope 未授权。
    """

    model_config = ConfigDict(extra="forbid")

    provider_id: str = Field(description="实际执行取数的提供方标识")
    purpose: str = Field(description="本次取数的业务用途")
    fragments: list[dict[str, Any]] = Field(
        description="证据片段，每条带 source_uri、version、valid_from 与 taint",
    )
    filtered_out: int = Field(ge=0, description="被授权过滤掉的条数")
    latency_ms: int = Field(ge=0, description="Provider 实测耗时，毫秒")
    warnings: list[str] = Field(description="面向使用者的中文提示")


class HealthResponse(BaseModel):
    """GET /healthz 的响应：装配结果的只读快照。

    只报可达性事实，不做任何自检写入：健康检查被调用得极其频繁，一旦它开始
    读配置、写账本，就成了新的故障源。specs_loaded 与 profiles 用来回答
    「配置装进来了吗」，providers 用来回答「取数后端装进来了吗」。

    属性:
        status: 固定为 ok；非 ok 由进程外监控按 HTTP 状态码判定。
        specs_loaded: 已装载的 Spec 版本总数（跨场景累加）。
        profiles: 已装载的场景名，按名字升序。
        providers: 已装载的 provider_id，按名字升序。
    """

    model_config = ConfigDict(extra="forbid")

    status: str = Field(default="ok", description="服务状态")
    specs_loaded: int = Field(ge=0, description="已装载的 Spec 版本总数")
    profiles: list[str] = Field(description="已装载的场景名")
    providers: list[str] = Field(description="已装载的 provider_id")


class CapabilityTokenBody(BaseModel):
    """POST /v1/capability-tokens 的请求体。

    这是 P2 的凭证签发入口：运行时拿着它签出的 token 直连 Provider 取数，
    不再经 CEP 代理。三条字段各自回答一个问题——代表谁（principal）、
    能做什么（scopes）、在哪个场景里能做（scene）。

    ttl_seconds 为什么不在模型上限制上限而是截断：
        上限是协议行为而不是参数校验。传 3600 的调用方并不想「要一个非法值」，
        它只是不知道上限；直接 422 会强迫每个客户端各写一份截断逻辑，
        而响应里如实回显真实有效期只需要一处实现。

    属性:
        principal: 凭证代表的主体引用，形如 sub:u-chenxf@sf。
        scopes: 请求授予的能力域 scope 列表，必须非空，且不得超出调用方自身
            已授权的范围。
        scene: 签发场景名；凭证只对该场景声明的来源有效（数据级 ACL 的落点）。
        ttl_seconds: 有效期（秒）；省略取缺省值，超过 900 按 900 截断。
    """

    model_config = ConfigDict(extra="forbid")

    principal: str = Field(min_length=1, description="凭证代表的主体引用")
    scopes: list[str] = Field(
        min_length=1,
        description="请求授予的能力域 scope 列表，不得超出调用方已授权范围",
    )
    scene: str = Field(min_length=1, description="签发场景名，凭证只对该场景声明的来源有效")
    ttl_seconds: int | None = Field(
        default=None,
        gt=0,
        description="有效期（秒）；省略取缺省值，超过 900 按 900 截断并如实回显",
    )


class CapabilityTokenResponse(BaseModel):
    """POST /v1/capability-tokens 的成功响应。

    四个字段合起来回答「签了什么、什么时候过期」：expires_at 是截断后的真实
    过期时刻，必须如实回显，否则调用方会按请求里的原始 TTL 计算刷新时机，
    在真实过期之后仍继续使用凭证。

    属性:
        token: 凭证字符串，形如 base64url(payload).base64url(签名)。
        expires_at: 过期时刻，ISO 8601 字符串（UTC，精确到秒）。
        scopes: 实际授予的 scope 列表（去空白、去重后的结果）。
        scene: 签发场景名，原样回显。
    """

    model_config = ConfigDict(extra="forbid")

    token: str = Field(min_length=1, description="凭证字符串")
    expires_at: str = Field(min_length=1, description="过期时刻，ISO 8601 字符串")
    scopes: list[str] = Field(description="实际授予的 scope 列表")
    scene: str = Field(min_length=1, description="签发场景名")


class ProviderReadBody(BaseModel):
    """POST /v1/providers/{provider_id}/read 的请求体。

    这是 P2-3 的 Provider 直读入口：只做「按 purpose 取数 + 数据级 ACL」，
    不做语义路由、不做场景解析、不做组装。它存在的意义是让运行时不再经
    /v1/tools/invoke 的「CEP 代理」语义，但仍复用 Provider 的连接与凭据。

    属性:
        purpose: 取数用途（metric_definitions 等），用于反查工具与所需 scope。
        constraints: 口径约束，例如 measure 与 definition_version；
            原样下发给 Provider，本层不解释、不补默认值。
        task: 当前任务原文，Provider 可能需要它做相关性判断。
    """

    model_config = ConfigDict(extra="forbid")

    purpose: str = Field(min_length=1, description="取数用途，例如 metric_definitions")
    constraints: dict[str, Any] = Field(
        default_factory=dict,
        description="口径约束，例如 measure 与 definition_version；原样下发",
    )
    task: str = Field(min_length=1, description="当前任务原文")


class ProviderReadResponse(BaseModel):
    """POST /v1/providers/{provider_id}/read 的成功响应。

    返回的是证据而不是上下文段：每条片段自带 source_uri、version、valid_from
    与 taint，调用方的结论必须能指回这些出处。本接口不裁剪片段字段，也不改写
    片段内容——证据一旦在传输层被改写，来源追溯就失去意义。

    属性:
        provider_id: 实际执行取数的提供方标识。
        purpose: 本次取数的业务用途，原样回显便于对账。
        principal: 本次取数认定的主体引用（来自凭证或请求头）。
        scene: 凭证绑定的场景名；请求头身份时为 None。
        fragments: 片段列表，每条的完整字段见 cep.provider.Fragment。
        filtered_out: 被授权过滤掉的条数，用于判断空结果是否正常。
        latency_ms: Provider 侧实测耗时（毫秒）。
        warnings: 面向使用者的中文提示，例如 scope 未授权。
    """

    model_config = ConfigDict(extra="forbid")

    provider_id: str = Field(min_length=1, description="实际执行取数的提供方标识")
    purpose: str = Field(min_length=1, description="本次取数的业务用途")
    principal: str = Field(min_length=1, description="本次取数认定的主体引用")
    scene: str | None = Field(
        default=None,
        description="凭证绑定的场景名；使用请求头身份时为 None",
    )
    fragments: list[dict[str, Any]] = Field(description="证据片段，每条带来源与有效期")
    filtered_out: int = Field(ge=0, description="被授权过滤掉的条数")
    latency_ms: int = Field(ge=0, description="Provider 实测耗时，毫秒")
    warnings: list[str] = Field(description="面向使用者的中文提示")


class ManifestBatchBody(BaseModel):
    """POST /v1/manifests/batch 的请求体：批量上报账本记录。

    为什么要有批量入口：运行时自持执行之后不再逐条经 CEP 组装，账本记录改由
    运行时在本地批量产生后回传。逐条 POST 会让一条分析产生几十次网络往返，
    而账本是追加式事实，批量上报不改变「一次请求一行」的语义。

    属性:
        records: 待追加的主记录，1 到 100 条；超出条数上限直接 422。
    """

    model_config = ConfigDict(extra="forbid")

    records: list[ManifestRecord] = Field(
        min_length=1,
        max_length=MAX_MANIFEST_BATCH_RECORDS,
        description="待追加的主记录，1 到 100 条",
    )


class ManifestBatchResponse(BaseModel):
    """POST /v1/manifests/batch 的响应：本次落盘与幂等跳过的统计。

    为什么同时返回计数与标识清单：计数回答「这一批成功了吗」，标识清单回答
    「哪几条被跳过了」。只给计数时，客户端无法定位是哪条记录与已有事实冲突；
    只给清单时，调用方要自己数一遍才能打点。

    属性:
        appended: 本次实际追加的条数。
        skipped: 因 manifest_id 已存在而跳过的条数。
        appended_ids: 实际追加的记录标识，按请求顺序。
        skipped_ids: 被跳过的记录标识，按请求顺序。
    """

    model_config = ConfigDict(extra="forbid")

    appended: int = Field(ge=0, description="本次实际追加的条数")
    skipped: int = Field(ge=0, description="因标识已存在而跳过的条数")
    appended_ids: list[str] = Field(description="实际追加的记录标识，按请求顺序")
    skipped_ids: list[str] = Field(description="被跳过的记录标识，按请求顺序")

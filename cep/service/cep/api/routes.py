"""CEP 平台的 HTTP 路由（cep.api.routes）。

本模块对外暴露六个入口，全部围绕同一件事：把一次请求变成「一份上下文包」或
「一条可审计的拦截记录」。业务规则一律在 cep.pipeline / cep.router / cep.provider
里，本层只做装配、鉴权取值与落账，不复制任何判定逻辑。

    POST /v1/context/resolve                     解析并组装上下文（成功与拦截都落账）
    GET  /v1/manifests                           按场景、结果、日期检索账本
    GET  /v1/manifests/{manifest_id}             查单条账本记录（含回写用量合并视图）
    POST /v1/manifests/{manifest_id}/runtime-usage  Runtime 或模型网关回写实测用量
    POST /v1/tools/invoke                        MCP Facade 的 HTTP 形态，Agent 按需取数
    GET  /healthz                                装配结果的只读快照

D1 契约（鉴权形态）在本模块的落点：
    身份只从请求头取（deps.get_principal 与 deps.get_scopes），请求体里没有任何
    身份字段。resolve、tools/invoke 与 runtime-usage 三个入口都先取身份再碰业务：
    身份不确定时连账本都不落（记录一条「不知道是谁发起的」拦截记录没有审计意义）。
    runtime-usage 另有一道回写方白名单（RUNTIME_USAGE_WRITERS），因为它写的是
    计费与审计的交叉事实，需要区分「谁有权报这个数」。
    这里使用的 X-CEP-Principal 是 MVP 降级方案，真实凭证在 W5 接入 DSH 时替换，
    本层不代表已达到生产鉴权水平。

D2 契约（错误码分流）在本模块的落点：
    拦截路径不把 CEPError 改写成别的语义，只做一件事——先落一条 outcome 为
    blocked 的账本记录，再把原异常抛给 errors 模块统一成形。这样客户端拿到的
    code 一定是 PRD 里的业务码：SCENE_AMBIGUOUS 让它弹选择框，SCENE_UNRESOLVED
    让它要求用户补场景，SPEC_VERSION_INVALID 让它去修配置。

为什么成功路径必须落账、且落账失败不能让请求成功：
    账本缺失等于这次组装不可审计。若「Bundle 已经拼好了，落账失败就算了吧」，
    平台就会出现一批「有产出、无记录」的上下文注入，事后既无法复盘口径，也无法
    回答「这次到底给了 Agent 什么」。因此 append 失败一律向上抛，由异常处理器
    映射成 500。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import logging
import time
from datetime import date
from typing import Any, Final

from fastapi import APIRouter, Depends, Header, Query, Request, Response
from fastapi.responses import JSONResponse

from ..core.errors import CEPError, CEPErrorCode
from ..core.ids import new_ulid
from ..manifest import (
    DETERMINISTIC_ROUTE,
    BudgetDeclaredRecord,
    LatencyMs,
    ManifestError,
    ManifestRecord,
    RuntimeUsage,
    build_record,
    content_digest,
    now_iso,
)
from ..pipeline import ResolveRequest
from ..profile import (
    MAX_TOKEN_TTL_SECONDS,
    CapabilityClaims,
    CapabilityTokenError,
    Profile,
    compile_profile,
    issue_capability_token,
    verify_capability_token,
)
from ..provider import ProviderRequest
from ..resolver import Resolution
from .deps import (
    PRINCIPAL_HEADER,
    SCOPES_HEADER,
    AppState,
    get_principal,
    get_scopes,
    get_state,
)
from .errors import CODE_MANIFEST_NOT_FOUND, CODE_TOOL_UNMAPPED, ApiError
from .schemas import (
    CapabilityTokenBody,
    CapabilityTokenResponse,
    ErrorResponse,
    HealthResponse,
    ManifestBatchBody,
    ManifestBatchResponse,
    ManifestListItem,
    ManifestListResponse,
    ProviderReadBody,
    ProviderReadResponse,
    ResolveRequestBody,
    ResolveResponseBody,
    RuntimeUsageBody,
    ToolInvokeBody,
    ToolInvokeResponse,
)

__all__ = [
    "router",
    "PURPOSE_PROVIDER_MAP",
    "UNRESOLVED_MARK",
    "ERROR_RESPONSES",
    "READ_ERROR_RESPONSES",
    "DETAIL_ERROR_RESPONSES",
    "RUNTIME_USAGE_ERROR_RESPONSES",
    "PROFILE_ERROR_RESPONSES",
    "TOKEN_ERROR_RESPONSES",
    "PROVIDER_READ_ERROR_RESPONSES",
    "MANIFEST_BATCH_ERROR_RESPONSES",
    "RUNTIME_USAGE_WRITERS",
    "CODE_PROFILE_NOT_FOUND",
    "CODE_PROVIDER_NOT_FOUND",
]

logger = logging.getLogger(__name__)

router = APIRouter()

#: 错误响应的 OpenAPI 声明（D2 契约的文档面）。
#:
#: 异常处理器返回的是 JSONResponse，FastAPI 无法从中反推出响应形状，因此必须在
#: 路由上显式声明 ErrorResponse。不声明的后果是：契约文件里错误体没有任何 schema，
#: 客户端只能靠猜或者读源码来实现分流逻辑，而分流恰恰是 D2 要求的能力。
#:
#: 每一行的说明都点名该状态码下可能出现的 code，并把「该问用户」与「该修配置」
#: 两类分开写，让契约读者不需要另翻文档。
ERROR_RESPONSES: Final[dict[int, dict[str, Any]]] = {
    400: {
        "model": ErrorResponse,
        "description": "接口用法问题：code=TOOL_UNMAPPED（用途或 Provider 映射缺失）",
    },
    401: {
        "model": ErrorResponse,
        "description": "身份无效：code=AUTH_INVALID（缺少或无法解析 X-CEP-Principal）",
    },
    403: {
        "model": ErrorResponse,
        "description": "权限不足：code=PERMISSION_DENIED",
    },
    404: {
        "model": ErrorResponse,
        "description": "资源不存在：code=MANIFEST_NOT_FOUND（账本里没有该标识）",
    },
    409: {
        "model": ErrorResponse,
        "description": (
            "冲突需用户裁决：code=SCENE_AMBIGUOUS（命中多个并列场景，客户端应弹选择框）"
            "或 METRIC_DEFINITION_CONFLICT（口径冲突）"
        ),
    },
    422: {
        "model": ErrorResponse,
        "description": (
            "语义不可处理或参数非法：code=SCENE_UNRESOLVED（零命中，需用户补场景）、"
            "UPSTREAM_CONTENT_TAINTED 或 INVALID_REQUEST（请求体不符合契约）"
        ),
    },
    424: {
        "model": ErrorResponse,
        "description": (
            "依赖条件不满足：code=CRITICAL_CONTEXT_MISSING（关键来源缺失）"
            "或 BUDGET_EXCEEDED（关键上下文装不进预算）"
        ),
    },
    500: {
        "model": ErrorResponse,
        "description": (
            "服务端故障：code=SPEC_VERSION_INVALID（该修配置）或 INTERNAL_ERROR"
            "（未分类故障，含账本读写失败）"
        ),
    },
    502: {
        "model": ErrorResponse,
        "description": "Runtime 契约不一致：code=RUNTIME_CONTRACT_MISMATCH",
    },
    503: {
        "model": ErrorResponse,
        "description": "Provider 不可用：code=PROVIDER_UNAVAILABLE",
    },
    504: {
        "model": ErrorResponse,
        "description": "Provider 超时：code=PROVIDER_TIMEOUT",
    },
}

#: 只读检索类接口的错误声明子集：不会出现鉴权、冲突与 Provider 故障。
READ_ERROR_RESPONSES: Final[dict[int, dict[str, Any]]] = {
    401: ERROR_RESPONSES[401],
    422: ERROR_RESPONSES[422],
    500: ERROR_RESPONSES[500],
}

#: 单条账本类接口的错误声明子集：可能未命中，也可能账本损坏。
DETAIL_ERROR_RESPONSES: Final[dict[int, dict[str, Any]]] = {
    401: ERROR_RESPONSES[401],
    404: ERROR_RESPONSES[404],
    422: ERROR_RESPONSES[422],
    500: ERROR_RESPONSES[500],
}

#: 运行时用量回写接口的错误声明子集。
#:
#: 它在单条账本子集之外多两档，因为本接口是唯一「写」「审计事实」的入口：
#:   401 身份缺失——请求头没有 X-CEP-Principal，不回写也不落任何行；
#:   403 回写方不在白名单——身份有效但无写权限，账本用量保持为空。
#: 403 的说明单独写而不复用 ERROR_RESPONSES[403]：后者是通用口径（场景/区域/
#: 组织权限），而这里要读者立刻明白「不是 scope 不够，是这个接口不面向客户端」。
RUNTIME_USAGE_ERROR_RESPONSES: Final[dict[int, dict[str, Any]]] = {
    401: ERROR_RESPONSES[401],
    403: {
        "model": ErrorResponse,
        "description": (
            "回写方不在白名单：code=PERMISSION_DENIED"
            "（本接口是网关专用回写入口，普通业务主体不可写入账本用量）"
        ),
    },
    404: ERROR_RESPONSES[404],
    422: ERROR_RESPONSES[422],
    500: ERROR_RESPONSES[500],
}

#: 允许回写运行时用量的主体白名单。
#:
#: 本接口是模型网关的专用回写入口，不是普通客户端接口。账本用量是计费与审计的
#: 交叉事实：若任意主体都能写，「谁报的数」就失去意义——一条被改过用量的记录
#: 仍然通过全部结构校验，事后既无法与网关账单对齐，也无法证明没被改过。
#:
#: 为什么用模块级常量而不是配置项：MVP 阶段回写方只有这两个，写成集合常量改一
#: 行即可扩容；W5 接入真实凭证后这道判断改由签名主体承担，整块删除，不必迁移配置。
#: 注意它是「信任名单」而不是权限模型：它不解决「合法主体误报」，只解决「谁都能报」。
RUNTIME_USAGE_WRITERS: Final[frozenset[str]] = frozenset(
    {"svc:model-gateway", "svc:cep-runtime-adapter"}
)

#: 场景不存在时使用的未分类错误码（404）。
#:
#: 不复用 SCENE_UNRESOLVED：那个码表达「任务没命中任何场景，需要用户补场景」，
#: 状态码是 422 且属于「该问用户」；而这里请求已经带上了明确的场景名，
#: 是资源不存在（该找配置维护人发布 Spec），两者的处置人不同。
CODE_PROFILE_NOT_FOUND: Final[str] = "PROFILE_NOT_FOUND"

#: 提供方未注册时使用的未分类错误码（404）。
#:
#: 与 TOOL_UNMAPPED（用途反查不到工具，属于接口用法问题）分开：调用方写错了
#: 提供方标识时，重试同一请求不会变好，需要的是有人把该来源接进注册表。
CODE_PROVIDER_NOT_FOUND: Final[str] = "PROVIDER_NOT_FOUND"

#: Profile 响应允许被中间层缓存，但每次使用前必须回源校验。
#:
#: 不能给 max-age：Profile 里固化了口径版本与 scope，撤权（收回某个来源的
#: 读权限）必须在下一次请求就生效。ETag 加 304 已经省掉了传输体积，
#: 再省掉校验就是在用「配置未及时生效」换带宽。
PROFILE_CACHE_CONTROL: Final[str] = "private, no-cache"

#: Profile 编译接口的错误声明：鉴权两档、资源不存在、配置故障。
PROFILE_ERROR_RESPONSES: Final[dict[int, dict[str, Any]]] = {
    401: ERROR_RESPONSES[401],
    403: {
        "model": ErrorResponse,
        "description": (
            "权限不足：code=PERMISSION_DENIED（请求头未授予任何能力域，"
            "无法确定该下发哪些工具）"
        ),
    },
    404: {
        "model": ErrorResponse,
        "description": "场景不存在：code=PROFILE_NOT_FOUND（已装载资产里没有该场景）",
    },
    500: ERROR_RESPONSES[500],
}

#: 凭证签发接口的错误声明：鉴权两档、场景不存在、参数非法。
TOKEN_ERROR_RESPONSES: Final[dict[int, dict[str, Any]]] = {
    401: ERROR_RESPONSES[401],
    403: {
        "model": ErrorResponse,
        "description": (
            "请求的 scope 超出调用方自身已授权范围：code=PERMISSION_DENIED"
            "（禁止为自身没有的能力域签发凭证）"
        ),
    },
    404: {
        "model": ErrorResponse,
        "description": "签发场景不存在：code=PROFILE_NOT_FOUND",
    },
    422: ERROR_RESPONSES[422],
    500: ERROR_RESPONSES[500],
}

#: Provider 直读接口的错误声明。
#:
#: 401 与 403 的说明单独写：本接口的两种身份形态（Bearer 凭证与请求头）都会
#: 走到这两档，读者需要知道 403 既可能是凭证未授予该 scope，也可能是凭证绑定
#: 的场景没有声明这一路来源——两者的处置人不同（重新签发 vs 改 Spec）。
PROVIDER_READ_ERROR_RESPONSES: Final[dict[int, dict[str, Any]]] = {
    400: ERROR_RESPONSES[400],
    401: {
        "model": ErrorResponse,
        "description": (
            "身份无效：code=AUTH_INVALID（缺少 Bearer 凭证与 X-CEP-Principal 请求头，"
            "或凭证验签失败、已过期）"
        ),
    },
    403: {
        "model": ErrorResponse,
        "description": (
            "权限不足：code=PERMISSION_DENIED（凭证或请求头未授予该用途所需的 scope，"
            "或凭证绑定的场景没有声明这一路来源）"
        ),
    },
    404: {
        "model": ErrorResponse,
        "description": "提供方未注册：code=PROVIDER_NOT_FOUND",
    },
    500: ERROR_RESPONSES[500],
}

#: 批量账本上报接口的错误声明。
MANIFEST_BATCH_ERROR_RESPONSES: Final[dict[int, dict[str, Any]]] = {
    401: ERROR_RESPONSES[401],
    403: {
        "model": ErrorResponse,
        "description": (
            "回写方不在白名单：code=PERMISSION_DENIED（本接口面向运行时适配器与 "
            "sub: 前缀主体，普通业务主体不可直接追加账本记录）"
        ),
    },
    422: ERROR_RESPONSES[422],
    500: ERROR_RESPONSES[500],
}


#: 用途到 provider_id 的固定映射表。
#:
#: 为什么要有这张表：工具目录回答的是「这个用途由哪个工具承担」，而取数由哪个
#: Provider 执行是另一件事。两者在配置里是分开的资产（config/tools 与
#: config/fixtures），本表是它们在平台侧的黏合剂。
#: 优先读工具定义里的 constraints.provider_id（配置驱动），没有再落到这张表：
#: 这样新增一个来源时先改配置即可，不必动代码；而三份既有夹具仍走固定映射，
#: 不需要在工具 YAML 里重复声明。
PURPOSE_PROVIDER_MAP: Final[dict[str, str]] = {
    "metric_definitions": "metric_platform",
    "business_semantics": "ontology",
    "historical_cases_and_sop": "rag",
}

#: 拦截记录里表示「这一定位信息无法确定」的占位值。
#:
#: 不用空串：ManifestRecord 要求这些字段非空，空串会让校验失败；也不用编造的
#: 场景名：账本里出现一个不存在的场景，比出现一个明确的 unresolved 更危险。
UNRESOLVED_MARK: Final[str] = "unresolved"

#: 拦截记录读取不到 Spec 预算时的兜底上限。
#:
#: 与 config/cep.config.yaml 的 defaults.budget 保持一致。拦截记录里的
#: budget_declared 只是「本次本应声明的上限」，读不到 Spec 时用平台缺省值，
#: 好过让整条记录因为缺少预算而落不下去——账本的价值是留痕，不是精确复刻。
FALLBACK_MAX_INPUT: Final[int] = 12000

#: 兜底输出预留额度，理由同上。
FALLBACK_OUTPUT_RESERVE: Final[int] = 3000

#: 拦截发生在流水线哪一段。当前所有拦截都发生在 resolve 调用内，因此固定为此值；
#: 保留该字段是为了将来把拦截点细分时不必改账本结构。
BLOCKED_STAGE_RESOLVE: Final[str] = "resolve"


# -- 内部工具 -------------------------------------------------------------


def _elapsed_ms(started: float) -> float:
    """把 perf_counter 的起止差换算成毫秒浮点，保留三位小数。

    用 perf_counter 而不是 time.time：后者会被系统时钟调整影响，可能出现负数
    耗时。保留小数而不是取整：本地解析与组装的各阶段常在亚毫秒量级，取整会把
    它们全部压成 0——账本里有一组永远为 0 的耗时字段，读的人会以为「已经测过了，
    就是很快」，比没有字段更糟。
    """

    return max(0.0, round((time.perf_counter() - started) * 1000, 3))


def _new_ids() -> tuple[str, str, str]:
    """生成三个注入标识：bundle_id、manifest_id、route_id。

    前缀是规范化的一部分：账本文件以 manifest_id 命名，日志里三种标识混排时，
    前缀让人一眼看出这条是上下文包、账本记录还是路由轮次，不需要记住 ULID 的
    位置特征。ULID 自身保证同一毫秒内单调递增，因此同一会话连续解析也不会撞号。

    返回:
        （bundle_id, manifest_id, route_id）三元组，均为「前缀 + 下划线 + ULID」。
    """

    return (
        f"bundle_{new_ulid()}",
        f"manifest_{new_ulid()}",
        f"route_{new_ulid()}",
    )


def _runtime_payload(payload: ResolveRequestBody) -> dict[str, Any]:
    """把请求体里的 runtime 与 model 合并成流水线需要的 runtime 透传位。

    内部 ResolveRequest 只有一个 runtime 位，而 HTTP 契约把 model 单独列出
    （便于 OpenAPI 里展示模型信息）。这里以 runtime["model"] 的形式并入，而不是
    丢掉 model：静默丢弃字段会让客户端以为信息送达了，实际从未进入账本。
    model 非空时覆盖 runtime 里同名的键，顺序在文档里写明。

    参数:
        payload: 已校验的请求体。

    返回:
        合并后的 runtime 字典。
    """

    runtime = dict(payload.runtime)
    if payload.model:
        runtime["model"] = dict(payload.model)
    return runtime


def _recover_resolution(state: AppState, payload: ResolveRequestBody) -> Resolution | None:
    """在拦截路径上尽力补回一份场景解析结果，供账本留痕。

    为什么值得多花一次解析：resolve 抛错时（例如关键来源被 scope 剔除），解析
    阶段其实已经成功了，但那一步的产物随异常一起丢失了。账本若只写「blocked」，
    审计无法回答「它本来想走哪个场景」。这里重放一次纯函数式的解析，成功就把
    场景名与版本补进记录；失败（真正零命中的场景）则返回 None，由调用方写
    unresolved。

    解析器是纯内存匹配，不读盘、不调模型，因此重放的代价可以忽略。

    参数:
        state: 应用依赖。
        payload: 已校验的请求体。

    返回:
        解析结果；解析同样失败时返回 None。
    """

    try:
        return state.pipeline.resolver.resolve(
            task=payload.task,
            scene_hint=payload.scene_hint,
            default_profile=payload.default_profile,
        )
    except CEPError:
        return None


def _declared_budget(
    state: AppState,
    *,
    profile: str,
    spec_version: str | None,
) -> BudgetDeclaredRecord:
    """取本次「本应声明」的预算上限。

    优先级：能按场景与版本读到 Spec 就用 Spec 声明的预算；读不到就用全局配置
    的 defaults.budget；全局配置缺项时用兜底常量。三者都不改 Spec 语义——Spec
    永远优先，后两级只是为了「让拦截记录落得下去」。

    参数:
        state: 应用依赖。
        profile: 场景名；未知时为 UNRESOLVED_MARK。
        spec_version: 已锁定的 Spec 版本；未知时为 None。

    返回:
        已通过校验的预算声明记录。
    """

    if spec_version is not None:
        try:
            loaded = state.pipeline.registry.require_published(profile, spec_version)
            budget = loaded.spec.spec.context.budget
            return BudgetDeclaredRecord(
                max_input=budget.max_input,
                output_reserve=budget.output_reserve,
                degrade_order=list(budget.degrade_order),
            )
        except (CEPError, ValueError, AttributeError):
            # 读不到就降级到平台缺省值：拦截记录不能因为缺预算而落不下去。
            pass

    defaults = state.config.get("defaults") if isinstance(state.config, dict) else None
    raw = defaults.get("budget") if isinstance(defaults, dict) else None
    values = raw if isinstance(raw, dict) else {}

    max_input = values.get("max_input")
    output_reserve = values.get("output_reserve")
    degrade_order = values.get("degrade_order")
    max_input = max_input if isinstance(max_input, int) else FALLBACK_MAX_INPUT
    output_reserve = (
        output_reserve if isinstance(output_reserve, int) else FALLBACK_OUTPUT_RESERVE
    )
    if max_input <= output_reserve:
        # 配置本身自相矛盾时退回兜底值：这里已经是故障兜底路径，
        # 再抛一次「预算非法」只会把原始拦截原因彻底盖掉。
        max_input, output_reserve = FALLBACK_MAX_INPUT, FALLBACK_OUTPUT_RESERVE
    order = [str(item) for item in degrade_order] if isinstance(degrade_order, list) else []
    return BudgetDeclaredRecord(
        max_input=max_input,
        output_reserve=output_reserve,
        degrade_order=order,
    )


def _dropped_from_details(details: dict[str, Any]) -> list[dict[str, Any]]:
    """从异常 details 里取出被剔除的来源清单，供账本留痕。

    CEPError 的 details.dropped 是「这次因为 scope 或注册缺失被剔除的来源」，
    正是 Manifest.dropped 要记的内容。只接受字典组成的列表：形状不对时返回空
    列表，而不是把任意结构塞进账本——账本是结构化事实，不是错误信息的垃圾桶。
    """

    raw = details.get("dropped")
    if not isinstance(raw, list):
        return []
    return [dict(item) for item in raw if isinstance(item, dict)]


def _blocked_record(
    state: AppState,
    *,
    payload: ResolveRequestBody,
    principal: str,
    bundle_id: str,
    manifest_id: str,
    error: CEPError,
    elapsed_ms: int,
) -> ManifestRecord:
    """构造一条 outcome 为 blocked 的账本记录。

    拦截路径没有 Bundle，因此不能复用 manifest.build_record（它需要 bundle、
    resolution 与 decision 三件产物）。这里直接构造 ManifestRecord，并遵守两条
    与 build_record 相同的红线：

        1. 不写任何 token 用量：runtime_usage 保持 None，只能由网关事后回写；
        2. 不写业务数据原文：拦截记录同样只记「本应预载什么、为什么没预载」。

    字段来源：
        profile / spec_version / resolved_by  来自尽力重放出的场景解析结果，
                                              重放不出来时写 unresolved；
        budget_declared                       来自 Spec，读不到时用平台缺省值；
        dropped                               来自异常 details 的剔除清单；
        error                                 直接来自 CEPError.to_dict()，保证
                                              与 HTTP 响应体是同一份错误描述。

    参数:
        state: 应用依赖。
        payload: 已校验的请求体。
        principal: 已鉴权的主体引用。
        bundle_id: 本次预分配的上下文包标识（本次没有产出，但标识要留痕）。
        manifest_id: 本次的账本标识。
        error: 触发拦截的业务异常。
        elapsed_ms: 从进入路由到拦截发生的实测耗时。

    返回:
        已算好内容摘要与时间戳的账本记录。
    """

    resolution = _recover_resolution(state, payload)
    if resolution is not None:
        profile = resolution.resolved_profile
        spec_version = resolution.spec_version
        resolved_by = resolution.resolved_by.value
    else:
        scene_hint = payload.scene_hint or payload.default_profile
        profile = scene_hint if scene_hint else UNRESOLVED_MARK
        spec_version = UNRESOLVED_MARK
        resolved_by = UNRESOLVED_MARK

    error_payload = error.to_dict()
    body: dict[str, Any] = {
        "manifest_id": manifest_id,
        "bundle_id": bundle_id,
        "spec_version": spec_version,
        "profile": profile,
        "principal_ref": principal,
        "resolved_by": resolved_by,
        "preloaded": [],
        "tools_supplied": [],
        "decisions": {
            "route": DETERMINISTIC_ROUTE,
            "degraded": [],
            "blocked_at": BLOCKED_STAGE_RESOLVE,
            "error_code": error.code.value,
        },
        "conflicts": [],
        "dropped": _dropped_from_details(error.details),
        "budget_declared": _declared_budget(
            state,
            profile=profile,
            spec_version=None if resolution is None else spec_version,
        ).model_dump(mode="json"),
        "runtime_usage": None,
        "latency_ms": LatencyMs.from_timings(
            resolve=0.0,
            route=0.0,
            build=0.0,
            total=elapsed_ms / 1000,
        ).model_dump(mode="json"),
        "outcome": "blocked",
        "error": error_payload,
    }

    return ManifestRecord(
        **body,
        hash=content_digest(body),
        ts=now_iso(),
    )


def _append_blocked(
    state: AppState,
    *,
    payload: ResolveRequestBody,
    principal: str,
    bundle_id: str,
    manifest_id: str,
    error: CEPError,
    elapsed_ms: int,
) -> None:
    """把拦截结论落成一条 blocked 记录；落账自身失败不改变返回给客户端的错误。

    为什么落账失败时不改抛 ManifestError：
        拦截原因是客户端此刻唯一需要的信息——它决定是弹选择框、要求补场景，
        还是去修配置（D2 契约）。若因为账本写不进去就改成 500 INTERNAL_ERROR，
        客户端会失去分流依据，而真实原因（场景无法确定）反而被掩盖。因此这里
        记录一条告警日志，把原始 CEPError 继续向上抛。账本故障由日志与监控暴露，
        它不会因为被 HTTP 层改写就消失。

    参数:
        state: 应用依赖。
        payload: 已校验的请求体。
        principal: 已鉴权的主体引用。
        bundle_id: 预分配的上下文包标识。
        manifest_id: 本次的账本标识。
        error: 触发拦截的业务异常。
        elapsed_ms: 实测耗时。

    返回:
        无返回值。
    """

    try:
        record = _blocked_record(
            state,
            payload=payload,
            principal=principal,
            bundle_id=bundle_id,
            manifest_id=manifest_id,
            error=error,
            elapsed_ms=elapsed_ms,
        )
        state.manifest_writer.append(record)
    except (ManifestError, ValueError, RuntimeError) as write_error:
        logger.warning(
            "拦截结论未能落账：manifest_id=%s，错误码=%s，落账异常=%s",
            manifest_id,
            error.code.value,
            write_error,
        )


def _provider_for_tool(tool_name: str, purpose: str, constraints: dict[str, Any]) -> str:
    """按用途与工具定义解析执行取数的 provider_id。

    解析顺序：
        1. 工具约束里显式写的 provider_id（配置驱动，新增来源时不必改代码）；
        2. 平台固定映射表 PURPOSE_PROVIDER_MAP；
        3. 都没有则报 TOOL_UNMAPPED（400）。

    为什么把「找不到映射」当客户端错误：purpose 与 constraints 都来自调用方，
    传一个平台未登记的用途属于接口用法问题，返回 400 并指出可用映射，比等到
    Provider 层报「未注册」更早、也更可操作。

    参数:
        tool_name: 反查到的工具名，用于错误定位。
        purpose: 请求里的用途标识。
        constraints: 请求里的口径约束。

    返回:
        可直接交给 ProviderRegistry 的 provider_id。

    异常:
        ApiError: 既没有配置也未登记映射（400，TOOL_UNMAPPED）。
    """

    declared = constraints.get("provider_id")
    if isinstance(declared, str) and declared.strip():
        return declared.strip()

    mapped = PURPOSE_PROVIDER_MAP.get(purpose)
    if mapped is None:
        raise ApiError(
            CODE_TOOL_UNMAPPED,
            f"用途 {purpose} 反查到的工具 {tool_name} 没有对应的 Provider："
            "请在该工具的 constraints.provider_id 中声明执行取数的提供方，"
            f"或改用平台已映射的用途（{'、'.join(sorted(PURPOSE_PROVIDER_MAP))}）",
            status_code=400,
            details={
                "purpose": purpose,
                "tool": tool_name,
                "reason": "provider_unmapped",
                "mapped_purposes": sorted(PURPOSE_PROVIDER_MAP),
            },
        )
    return mapped


# -- Profile 与能力凭证的内部工具 ---------------------------------------


def _compile_profile_for(state: AppState, profile_name: str) -> Profile:
    """按场景名编译 Profile 产物。

    为什么在请求路径上编译而不是启动时缓存：编译是纯内存操作（全部输入都是
    已装载快照），单次耗时在亚毫秒量级；启动时缓存反而要为「配置热更新后
    如何失效」再引入一套逻辑。确定性与 ETag 已经让重复请求的代价降到一次
    304 响应。

    参数:
        state: 应用依赖。
        profile_name: 场景名。

    返回:
        编译好的 Profile 产物。

    异常:
        ApiError: 已装载资产里没有该场景（404，PROFILE_NOT_FOUND）。
        CEPError: 场景存在但不可装载（未发布、口径无法解析），属于配置故障。
    """

    registry = state.pipeline.registry
    if profile_name not in registry.list_profiles():
        raise ApiError(
            CODE_PROFILE_NOT_FOUND,
            f"未找到场景 {profile_name} 的任何 Spec 版本："
            "Profile 只能由已发布的场景配置编译。"
            f"当前已装载场景：{'、'.join(registry.list_profiles()) or '（无）'}",
            status_code=404,
            details={
                "profile_name": profile_name,
                "available_profiles": registry.list_profiles(),
                "reason": "profile_not_found",
            },
        )

    loaded = registry.require_published(profile_name)
    return compile_profile(
        profile_name,
        loaded,
        state.pipeline.router.tool_catalog,
        state.pipeline.router.measure_catalog,
        prompt_catalog=state.pipeline.builder.prompt_catalog,
        rules=state.pipeline.rules,
        # Provider 声明是接入通道（channel）与接入参数（channel_config）的唯一
        # 出处：Profile 要下发「怎么接」，就必须在这里把声明透传进去。
        # 不传时编译器只能回落成「只能经 CEP 代理取数」，产物会与 config/providers
        # 的声明自相矛盾，运行时拿着它必然接不上任何原生能力。
        provider_declarations=state.pipeline.provider_declarations,
    )


def _profile_etag(profile: Any) -> str:
    """由整份产物的内容摘要派生 ETag。

    为什么不只用 spec_hash（这是修复过的一个真实缺陷）：
        spec_hash 只覆盖 Spec 文件的内容。编译器升级后，即使 Spec 一字未改，
        产物的形状也会变——例如新增 channel 与 channel_config 字段之后，
        同一份 Spec 编译出的 Profile 与旧版完全不同。此时若 ETag 仍只用
        spec_hash，条件请求会返回 304，客户端继续用内存里的旧产物，
        而且完全静默：运行时看到的是没有 channel 的 Profile，于是判定
        「只能走 http 代理」，退回旧链路。整条改造就此对热缓存客户端失效，
        日志里却看不出任何异常。

        正确语义是「产物内容有没有变」，而不是「Spec 文件有没有变」。

    为什么不把 compiled_at 算进去：
        compiled_at 每次编译都不同，算进摘要会让每次条件请求都返回 200，
        缓存形同虚设。摘要只覆盖内容字段，时间戳属于元数据。

    实现上复用 manifest 模块的规范化 JSON 与 sha256：与账本摘要同一套规则，
    同样的内容在任何机器、任何字典插入顺序下都得到同一个值。
    """

    payload = profile.model_dump(mode="json")
    # 时间戳是元数据，不参与「内容有没有变」的判定。
    payload.pop("compiled_at", None)
    return '"' + content_digest(payload) + '"'


def _etag_matches(if_none_match: str | None, etag: str) -> bool:
    """判断 If-None-Match 是否与当前 ETag 匹配。

    支持弱校验前缀 W/ 与通配符 *，并按 RFC 9110 的规则做逗号分隔的多值比较：
    客户端可能一次带上多个缓存版本的 ETag，只比较第一个会漏命中，
    表现为「明明没变却每次都返回 200」。

    参数:
        if_none_match: 请求头原文；缺失为 None。
        etag: 当前产物的 ETag（含双引号）。

    返回:
        匹配返回 True，调用方据此返回 304。
    """

    if not isinstance(if_none_match, str) or not if_none_match.strip():
        return False
    for candidate in if_none_match.split(","):
        value = candidate.strip()
        if value.startswith("W/"):
            value = value[2:].strip()
        if value == "*" or value == etag:
            return True
    return False


def _capability_claims(token: str) -> CapabilityClaims:
    """验签并解析能力凭证，失败统一翻译成 AUTH_INVALID。

    为什么统一成 401 而不是按原因分流：验签失败与过期对客户端是同一件事——
    手上的凭证不能用了，需要重新签发。把两者区分为不同状态码会让调用方多写
    一条分支，而真正的处置动作完全一样。原因仍写进 details.reason 供排查。

    参数:
        token: 从 Authorization 请求头取出的凭证字符串。

    返回:
        验签通过的 claims。

    异常:
        CEPError: 凭证结构非法、签名不匹配或已过期（AUTH_INVALID）。
    """

    try:
        return verify_capability_token(token)
    except CapabilityTokenError as exc:
        raise CEPError(
            CEPErrorCode.AUTH_INVALID,
            f"能力凭证不可用：{exc.message}",
            details={
                "reason": f"capability_token_{exc.reason}",
                "auth_scheme": "capability_token",
            },
        ) from exc


def _bearer_token(authorization: str | None) -> str | None:
    """从 Authorization 请求头取出 Bearer 凭证。

    只认 Bearer 方案：其它方案（Basic、Digest）与能力凭证的语义完全不同，
    静默忽略会让调用方以为凭证送达了，实际走的是请求头身份那条降级路径。

    参数:
        authorization: 请求头原文；缺失为 None。

    返回:
        凭证字符串；请求头缺失或方案不是 Bearer 时返回 None。
    """

    if not isinstance(authorization, str):
        return None
    scheme, separator, value = authorization.strip().partition(" ")
    if not separator or scheme.lower() != "bearer":
        return None
    token = value.strip()
    return token or None


def _split_scopes(raw_scopes: str | None) -> list[str]:
    """把 X-CEP-Scopes 原文拆成 scope 列表。

    解析规则与 cep.api.deps.get_scopes 完全一致（按逗号分隔、去空白、丢空项）：
    本端点要支持两种身份形态，无法复用 Security 依赖，但绝不能有两套解析口径。

    参数:
        raw_scopes: 请求头原文；缺失为 None。

    返回:
        scope 列表；缺失时为空列表。
    """

    if not isinstance(raw_scopes, str) or not raw_scopes.strip():
        return []
    return [item.strip() for item in raw_scopes.split(",") if item.strip()]


def _require_scope(
    *,
    provider_id: str,
    purpose: str,
    required_scope: str | None,
    granted_scopes: list[str],
) -> None:
    """校验主体是否被授予本用途所需的能力域 scope。

    参数:
        provider_id: 提供方标识，用于错误定位。
        purpose: 取数用途。
        required_scope: 工具声明的所需 scope；为空表示该工具不校验 scope。
        granted_scopes: 主体已授予的 scope 列表。

    异常:
        ApiError: scope 未授予（403，PERMISSION_DENIED）。
    """

    if not isinstance(required_scope, str) or not required_scope.strip():
        return
    scope = required_scope.strip()
    if scope in granted_scopes:
        return
    raise ApiError(
        CEPErrorCode.PERMISSION_DENIED.value,
        f"取数用途 {purpose} 需要能力域 {scope}，但主体未被授予："
        f"请为该主体签发包含 {scope} 的能力凭证，或补齐 X-CEP-Scopes 请求头",
        status_code=403,
        details={
            "provider_id": provider_id,
            "purpose": purpose,
            "required_scope": scope,
            "granted_scopes": list(granted_scopes),
            "reason": "scope_not_granted",
        },
    )


def _require_scene_declares_source(
    state: AppState,
    *,
    scene: str,
    provider_id: str,
    purpose: str,
) -> None:
    """校验凭证绑定的场景确实声明了这一路来源（数据级 ACL 的落点）。

    为什么凭证要绑场景：capability token 的语义是「代某个主体、在某个场景里
    取数」，不是「万能只读票据」。若凭证不绑场景，一个为客诉分析签发的凭证
    就能读时效分析的指标口径，而两边的口径版本可能完全不同。校验方式回到
    Spec 的 sources 声明：只有场景显式声明过的 provider 与 purpose 组合才放行。

    参数:
        state: 应用依赖。
        scene: 凭证里的场景名。
        provider_id: 本次请求的提供方标识。
        purpose: 本次请求的取数用途。

    异常:
        ApiError: 场景不可装载（404，PROFILE_NOT_FOUND）或该场景未声明这一路
            来源（403，PERMISSION_DENIED）。
    """

    registry = state.pipeline.registry
    try:
        loaded = registry.require_published(scene)
    except CEPError as exc:
        raise ApiError(
            CODE_PROFILE_NOT_FOUND,
            f"能力凭证绑定的场景 {scene} 不可装载：{exc.message}。"
            "凭证只对已发布的场景有效，请重新签发",
            status_code=404,
            details={
                "scene": scene,
                "reason": "capability_scene_unavailable",
                "detail": exc.message,
            },
        ) from exc

    sources = loaded.spec.spec.context.sources
    if any(item.provider == provider_id and item.purpose == purpose for item in sources):
        return

    declared = "、".join(f"{item.provider}:{item.purpose}" for item in sources) or "（无）"
    raise ApiError(
        CEPErrorCode.PERMISSION_DENIED.value,
        f"能力凭证绑定的场景 {scene} 没有声明来源 {provider_id}:{purpose}："
        f"该场景声明的来源为 {declared}。"
        "凭证只对签发场景显式声明过的来源有效，请为该场景声明该来源或改用正确的凭证",
        status_code=403,
        details={
            "scene": scene,
            "provider_id": provider_id,
            "purpose": purpose,
            "declared_sources": [
                {"provider": item.provider, "purpose": item.purpose} for item in sources
            ],
            "reason": "capability_scene_source_not_declared",
        },
    )


def _can_append_manifest_batch(principal: str) -> bool:
    """判断主体是否有权批量追加账本记录。

    两道放行条件：
        1. 运行时适配器与模型网关（RUNTIME_USAGE_WRITERS 的思路）：它们是账本
           事实的生产方，运行时自持执行之后记录由本地产生再批量回传；
        2. sub: 前缀主体：MVP 阶段的降级身份，代表「已认证的最终用户」。
           放行它是为了过渡期调试，W5 接入真实凭证后由签名主体承担。

    参数:
        principal: 已鉴权的主体引用。

    返回:
        允许追加返回 True。
    """

    return principal in RUNTIME_USAGE_WRITERS or principal.startswith("sub:")


# -- 路由 ---------------------------------------------------------------


@router.post(
    "/v1/context/resolve",
    response_model=ResolveResponseBody,
    summary="解析上下文并落一条 Manifest",
    responses=ERROR_RESPONSES,
)
def resolve_context(
    payload: ResolveRequestBody,
    state: AppState = Depends(get_state),
    principal: str = Depends(get_principal),
    scopes: list[str] = Depends(get_scopes),
    on_date: date | None = Query(
        default=None,
        description="口径生效判断的基准日期（YYYY-MM-DD）；省略时按 Provider 默认语义",
    ),
) -> ResolveResponseBody:
    """按五步流水线组装一次上下文，并把结果写进账本。

    身份与权限先于业务处理：principal 与 scopes 两个依赖在函数体之前完成校验，
    缺失 X-CEP-Principal 时直接 401 AUTH_INVALID，且不落任何账本记录——连主体都
    不确定时，记录一条拦截事实没有审计价值（D1 契约）。

    标识生成：bundle_id、manifest_id、route_id 由本层用 ULID 生成后注入流水线。
    流水线自身不生成标识（保证同一输入同一输出），而 HTTP 每次请求都是新事实，
    因此标识必须由这一层分配。

    落账策略分两路：
        - 成功（含降级）：build_record 映射产物后 append。append 失败不吞异常，
          由处理器返回 500——账本缺失等于本次注入不可审计；
        - 拦截：内层捕获 CEPError，先落一条 outcome 为 blocked 的记录，再把原
          异常原样抛给异常处理器，保证客户端拿到的 code 仍是业务码（D2 契约）。
          落账自身失败只记日志，不覆盖原始拦截原因。

    参数:
        payload: 请求体，只含业务输入（身份在请求头）。
        state: 应用依赖。
        principal: 已鉴权的主体引用。
        scopes: 已鉴权的能力域 scope 列表。
        on_date: 口径生效基准日；None 表示按 Provider 默认语义。

    返回:
        ResolveResponseBody：三段产物加上本次使用的两个标识。

    异常:
        CEPError: 场景无法确定、权限不足或关键来源缺失。
        ManifestError: 账本落盘失败（成功路径）。
    """

    bundle_id, manifest_id, route_id = _new_ids()
    resolve_request = ResolveRequest(
        agent_id=payload.agent_id,
        task=payload.task,
        session_id=payload.session_id,
        scene_hint=payload.scene_hint,
        default_profile=payload.default_profile,
        granted_scopes=list(scopes),
        runtime=_runtime_payload(payload),
    )

    started = time.perf_counter()
    try:
        result = state.pipeline.resolve(
            resolve_request,
            bundle_id=bundle_id,
            manifest_id=manifest_id,
            route_id=route_id,
            on_date=on_date,
        )
    except CEPError as exc:
        _append_blocked(
            state,
            payload=payload,
            principal=principal,
            bundle_id=bundle_id,
            manifest_id=manifest_id,
            error=exc,
            elapsed_ms=_elapsed_ms(started),
        )
        raise

    elapsed_ms = _elapsed_ms(started)

    # 成功路径必须落账：账本缺失等于不可审计，因此这里不捕获 ManifestError。
    record = build_record(
        bundle=result.bundle,
        resolution=result.resolution,
        decision=result.decision,
        principal_ref=principal,
        spec_version=result.resolution.spec_version,
        profile=result.resolution.resolved_profile,
        # 直接用流水线实测的分段耗时，而不是在 API 层重新计一个 total：
        # 两处各计时，账本里的 total 与流水线实际耗时必然对不上，
        # 而且分段字段会一直是 0（之前就是这样）。
        latency_ms=result.latency_ms,
        outcome="degraded" if result.bundle.degraded else "success",
    )
    state.manifest_writer.append(record)

    return ResolveResponseBody(
        bundle=result.bundle.model_dump(mode="json"),
        resolution=result.resolution.model_dump(mode="json"),
        decision=result.decision.model_dump(mode="json"),
        manifest_id=manifest_id,
        bundle_id=bundle_id,
    )


@router.get(
    "/v1/manifests",
    response_model=ManifestListResponse,
    summary="按场景、结果与日期检索账本",
    responses=READ_ERROR_RESPONSES,
)
def list_manifests(
    principal: str = Depends(get_principal),
    state: AppState = Depends(get_state),
    limit: int = Query(default=20, ge=1, le=200, description="返回条数上限"),
    profile: str | None = Query(default=None, description="按场景名过滤"),
    outcome: str | None = Query(
        default=None,
        pattern="^(success|degraded|blocked)$",
        description="按结果过滤：success、degraded 或 blocked",
    ),
    on_date: date | None = Query(default=None, description="只取该日期（统一时区）的记录"),
) -> ManifestListResponse:
    """按时间倒序返回最近的账本条目。

    分页用 limit 而不是 offset：账本是追加式的，offset 分页在新增记录时会漏行，
    而「最近 N 条」是排查与巡检的真实需求。更早的记录请用 on_date 缩小范围。

    参数:
        state: 应用依赖。
        limit: 返回条数上限，取值 1 到 200。
        profile: 场景名过滤；None 表示不限。
        outcome: 结果过滤；None 表示不限。
        on_date: 日期过滤；None 表示不限。

    返回:
        ManifestListResponse：条目列表与本次条数。

    异常:
        ManifestError: 账本里存在损坏文件（由处理器映射为 500，不静默跳过）。
    """

    records = state.manifest_reader.list(
        limit=limit,
        profile=profile,
        outcome=outcome,
        on_date=on_date,
    )
    items = [
        ManifestListItem(
            manifest_id=record.manifest_id,
            bundle_id=record.bundle_id,
            profile=record.profile,
            spec_version=record.spec_version,
            outcome=record.outcome,
            ts=record.ts,
        )
        for record in records
    ]
    return ManifestListResponse(items=items, total=len(items))


@router.get(
    "/v1/manifests/{manifest_id}",
    response_model=dict,
    summary="查看单条账本记录",
    responses=DETAIL_ERROR_RESPONSES,
)
def get_manifest(
    manifest_id: str,
    principal: str = Depends(get_principal),
    state: AppState = Depends(get_state),
) -> dict[str, Any]:
    """返回一条账本记录的完整字段（已合并网关回写的运行时用量）。

    返回的是原始记录结构，而不是另建一套响应模型：账本是审计事实，字段就是
    事实的字段名。字段集合与 08 文档「Manifest 节选」、以及账本模型
    ManifestRecord 严格一致，接口不再另造别名——多一套叫法就要多一张翻译表，
    调用方迟早会按错的那套取值。

    参数:
        manifest_id: 账本标识。
        state: 应用依赖。

    返回:
        记录的 JSON 表示，字段与账本模型一致。

    异常:
        ApiError: 账本里没有该标识（404，MANIFEST_NOT_FOUND）。
    """

    try:
        record = state.manifest_reader.get(manifest_id)
    except ManifestError as exc:
        raise ApiError(
            CODE_MANIFEST_NOT_FOUND,
            f"账本里没有该标识的记录：{manifest_id}。"
            "请先用 GET /v1/manifests 检索可用的 manifest_id",
            status_code=404,
            details={
                "manifest_id": manifest_id,
                "reason": "manifest_not_found",
                "detail": exc.message,
            },
        ) from exc

    return record.model_dump(mode="json")


@router.post(
    "/v1/manifests/{manifest_id}/runtime-usage",
    response_model=dict,
    summary="回写运行时实测用量（Runtime 或模型网关专用）",
    responses=RUNTIME_USAGE_ERROR_RESPONSES,
)
def attach_runtime_usage(
    manifest_id: str,
    payload: RuntimeUsageBody,
    state: AppState = Depends(get_state),
    principal: str = Depends(get_principal),
) -> dict[str, Any]:
    """把 Runtime 或模型网关实测的输入用量追加到该账本记录。

    这是 Runtime 或模型网关的专用回写入口，不是客户端接口：CEP 自己不算 token
    （V3.2 原则 7），因为它没有、也不该有与计费侧一致的 tokenizer；自算一份必然
    与网关账单形成双口径。因此本接口只接收「已经发生的事实」，原样落盘。

    落盘方式是追加事件，不是改写历史行：主记录行回答「落盘那一刻是什么样」，
    实测用量是之后才发生的事实，两者以两行并存，读取时由 ManifestReader 合并成
    视图。账本里已写入的行永远不会被重写。

    写入口有两道校验，缺一不可：
        1. 请求头身份：principal 依赖在函数体之前执行，缺失 X-CEP-Principal 时
           直接 401 AUTH_INVALID，账本一行都不写；
        2. 回写方白名单：principal 必须落在 RUNTIME_USAGE_WRITERS 里，否则
           403 PERMISSION_DENIED。账本用量是计费与审计的交叉点，允许任意主体
           写入会让「谁报的数」失去意义，因此这里按主体精确匹配，而不是按 scope
           放宽——本接口不面向普通业务客户端。

    白名单是 MVP 形态，不是终态：它只回答「允许谁来报」，不回答「这条报文是否
    真的来自那个主体」（请求头身份本身可伪造）。W5 接入 DSH 时改为签名校验，
    届时「谁报的数」由凭证背书，白名单这道判断随之移除。

    参数:
        manifest_id: 被回写的账本标识。
        payload: 网关回写的三个字段。
        state: 应用依赖。
        principal: 已鉴权的主体引用，用于白名单判定。

    返回:
        回写结果，含标识与本次落盘的用量视图。

    异常:
        ApiError: 回写方不在白名单（403，PERMISSION_DENIED）。
        ApiError: 账本里没有该标识（404，MANIFEST_NOT_FOUND）。
    """

    if principal not in RUNTIME_USAGE_WRITERS:
        raise ApiError(
            CEPErrorCode.PERMISSION_DENIED.value,
            "本接口是网关专用回写入口，普通业务主体不可写入账本用量："
            f"主体 {principal} 不在回写方白名单内。"
            "账本用量是计费与审计的交叉事实，需要回写时请由平台侧把该主体"
            "加入 RUNTIME_USAGE_WRITERS，或改用带凭证的网关调用",
            status_code=403,
            details={
                "principal": principal,
                "allowed_principals": sorted(RUNTIME_USAGE_WRITERS),
                "reason": "runtime_usage_writer_not_allowed",
            },
        )

    usage = RuntimeUsage(
        input_tokens=payload.input_tokens,
        source=payload.source,
        measured_by=payload.measured_by,
    )
    try:
        state.manifest_writer.attach_runtime_usage(manifest_id, usage)
    except ManifestError as exc:
        raise ApiError(
            CODE_MANIFEST_NOT_FOUND,
            f"无法回写运行时用量：账本里没有该标识的记录 {manifest_id}",
            status_code=404,
            details={
                "manifest_id": manifest_id,
                "reason": "manifest_not_found",
                "detail": exc.message,
            },
        ) from exc

    return {
        "manifest_id": manifest_id,
        "runtime_usage": usage.model_dump(mode="json"),
        "appended": True,
    }


@router.post(
    "/v1/tools/invoke",
    response_model=ToolInvokeResponse,
    summary="按用途调用只读工具取数（已废弃，改用 /v1/providers/{id}/read）",
    deprecated=True,
    responses=ERROR_RESPONSES,
)
def invoke_tool(
    payload: ToolInvokeBody,
    state: AppState = Depends(get_state),
    principal: str = Depends(get_principal),
    scopes: list[str] = Depends(get_scopes),
) -> ToolInvokeResponse:
    """Agent 主模型按需调用只读工具时走的 HTTP 入口。

    这是能力供给模式的落地点：CEP 不预取业务数据塞进 Bundle，而是把工具名与
    口径约束下发给 Agent；Agent 决定要什么之后，经本接口再次鉴权并真正取数。
    因此这里的返回是「证据」而不是「上下文段」——每条片段自带 source_uri、
    version、valid_from 与 taint，客户端的结论必须能指回这些出处。

    再次鉴权的两道：
        1. 平台侧先确认请求头里有主体（get_principal 缺失即 401）；
        2. granted_scopes 原样交给 Provider，由 Provider 按工具所需 scope 精确
           匹配并自行过滤。过滤是「返回空片段 + filtered_out + 中文 warning」而
           不是抛错，因为「空结果」是合法事实，是否阻断由调用方按 criticality
           裁决，本层不替它决定。

    用途反查顺序：purpose 经工具目录 by_purpose 找到工具定义，再按
    constraints.provider_id 或固定映射表得到 provider_id；任一步缺失都返回 400
    TOOL_UNMAPPED，并指出可用的映射，避免客户端拿一个不会成功的调用反复重试。

    参数:
        payload: 工具调用请求体（任务、用途、口径约束、基准日期）。
        state: 应用依赖。
        principal: 已鉴权的主体引用。
        scopes: 已鉴权的能力域 scope 列表。

    返回:
        ToolInvokeResponse：片段列表与取数统计。

    异常:
        ApiError: 用途反查不到工具或 Provider 映射（400，TOOL_UNMAPPED）。
        CEPError: 主体缺失（401，AUTH_INVALID）。
        ProviderError: 取数后端故障（由处理器映射为 500）。
    """

    tool_catalog = state.pipeline.router.tool_catalog
    candidates = tool_catalog.by_purpose(payload.purpose)
    if not candidates:
        raise ApiError(
            CODE_TOOL_UNMAPPED,
            f"用途 {payload.purpose} 没有对应的工具："
            "请确认 config/tools 下存在声明该 purpose 的工具定义，"
            "并且该 purpose 属于 Spec 的 sources[].purpose 取值",
            status_code=400,
            details={
                "purpose": payload.purpose,
                "reason": "purpose_unmapped",
                "available_tools": tool_catalog.names(),
            },
        )

    tool = candidates[0]
    provider_id = _provider_for_tool(tool.name, payload.purpose, dict(payload.constraints))

    provider_request = ProviderRequest(
        provider_id=provider_id,
        purpose=payload.purpose,
        task=payload.task,
        principal_ref=principal,
        granted_scopes=list(scopes),
        constraints=dict(payload.constraints),
        on_date=payload.on_date,
    )
    result = state.provider_registry.get(provider_id).fetch(provider_request)

    return ToolInvokeResponse(
        provider_id=result.provider_id,
        purpose=payload.purpose,
        fragments=[fragment.model_dump(mode="json") for fragment in result.fragments],
        filtered_out=result.filtered_out,
        latency_ms=result.latency_ms,
        warnings=list(result.warnings),
    )


@router.get(
    "/v1/profiles/{profile_name}",
    response_model=Profile,
    summary="编译并下发场景 Profile（运行时自持执行）",
    responses=PROFILE_ERROR_RESPONSES,
)
def get_profile(
    profile_name: str,
    request: Request,
    state: AppState = Depends(get_state),
    principal: str = Depends(get_principal),
    scopes: list[str] = Depends(get_scopes),
) -> Response:
    """把场景配置编译成 Profile 下发，支持 ETag 条件请求。

    这是运行时自持执行的入口：拿到 Profile 之后，运行时本地解析意图、本地渲染
    轮次段、按已固化的口径常量直连 Provider 取数，不再每轮回源。因此响应体必须
    自含全部执行说明（稳定段正文、工具约束、口径常量、预算、Fail Closed 动作），
    任何一项缺失都会把运行时推回「每轮问 CEP」的老路。

    为什么鉴权在读配置之前：Profile 里含场景的治理策略与工具鉴权范围，
    未认证的调用方连「这个场景存在哪些来源」都不该知道。缺失 X-CEP-Principal
    由依赖直接 401，且不读任何配置。

    scope 不足的处置（沿用现有语义）：请求头一个能力域都没授予时返回
    403 PERMISSION_DENIED，与路由阶段 A0「连门都没进」的判断同源。有 scope
    但不覆盖全部来源时不在这里裁剪工具清单——Profile 是「配置编译产物」，
    它必须与调用方的授权状态无关，否则同一份配置在不同主体下会得到不同产物，
    ETag 与缓存全部失效。逐条来源的授权裁剪发生在真正取数时（Provider 侧）。

    条件请求：ETag 由 spec_hash 派生（不是整个产物的摘要），配置内容未变化时
    返回 304 且不带响应体；compiled_at 每次不同，不参与 ETag。

    参数:
        profile_name: 场景名，必须与 Spec 的 metadata.name 一致。
        request: 当前请求，用于读取 If-None-Match。
        state: 应用依赖。
        principal: 已鉴权的主体引用。
        scopes: 已鉴权的能力域 scope 列表。

    返回:
        200 时是 Profile 产物的 JSON 表示；304 时为空响应体。

    异常:
        ApiError: 已装载资产里没有该场景（404，PROFILE_NOT_FOUND）。
        ApiError: 请求头未授予任何能力域（403，PERMISSION_DENIED）。
        CEPError: 场景不可装载（未发布、口径无法解析），属于配置故障。
    """

    if not scopes:
        raise ApiError(
            CEPErrorCode.PERMISSION_DENIED.value,
            f"请求头 {SCOPES_HEADER} 未授予任何能力域："
            "Profile 描述的是「这个场景要取哪些来源、用哪些工具」，"
            "零能力域的主体连场景的来源清单都不该知道。"
            "请先在平台侧授予所需 scope 再请求编译产物",
            status_code=403,
            details={
                "profile_name": profile_name,
                "header": SCOPES_HEADER,
                "reason": "no_scope_granted",
            },
        )

    profile = _compile_profile_for(state, profile_name)
    etag = _profile_etag(profile)
    headers = {"ETag": etag, "Cache-Control": PROFILE_CACHE_CONTROL}

    if _etag_matches(request.headers.get("if-none-match"), etag):
        return Response(status_code=304, headers=headers)

    return JSONResponse(
        content=profile.model_dump(mode="json"),
        headers=headers,
        media_type="application/json",
    )


@router.post(
    "/v1/capability-tokens",
    response_model=CapabilityTokenResponse,
    summary="签发直连取数用的能力凭证",
    responses=TOKEN_ERROR_RESPONSES,
)
def create_capability_token(
    payload: CapabilityTokenBody,
    state: AppState = Depends(get_state),
    principal: str = Depends(get_principal),
    scopes: list[str] = Depends(get_scopes),
) -> CapabilityTokenResponse:
    """签发一张 capability token，供运行时直连 Provider 取数。

    凭证的语义是「代某个主体、在某个场景里、拥有这些能力域」，三项缺一不可：
    只有主体与 scope 时，一个为客诉分析签发的凭证就能读时效分析的口径；
    只有场景时无法回答取数代表谁。因此 scene 必须能在注册表里定位到已发布
    Spec，直读端点再按该 Spec 的 sources 做数据级 ACL。

    为什么要求 scope 是调用方自身授权范围的子集：签发是提权动作。不校验子集时，
    任何持有请求头身份的主体都能为自己签发任意能力域的凭证，平台级鉴权形同虚设。
    调用方自身没有的能力域，它不该能替别人签发。

    ttl 截断：请求值超过 900 秒按 900 截断，响应里回显截断后的真实过期时刻。
    不回显真实值会让调用方按原始 TTL 计算刷新时机，在真实过期之后继续使用凭证。

    参数:
        payload: 请求体（主体、scope 列表、场景、可选有效期）。
        state: 应用依赖，用于校验场景是否已发布。
        principal: 已鉴权的主体引用（签发方）。
        scopes: 签发方自身已授予的能力域 scope 列表。

    返回:
        CapabilityTokenResponse：凭证、真实过期时刻、实际授予的 scope 与场景。

    异常:
        ApiError: 场景不存在（404，PROFILE_NOT_FOUND）或请求的 scope 超出
            签发方授权范围（403，PERMISSION_DENIED）。
        CEPError: 请求头缺失主体（401，AUTH_INVALID）。
    """

    if payload.scene not in state.pipeline.registry.list_profiles():
        raise ApiError(
            CODE_PROFILE_NOT_FOUND,
            f"未找到场景 {payload.scene} 的任何 Spec 版本："
            "凭证只能绑定到已发布场景，否则直读取数时无法做数据级 ACL。"
            f"当前已装载场景：{'、'.join(state.pipeline.registry.list_profiles()) or '（无）'}",
            status_code=404,
            details={
                "scene": payload.scene,
                "available_profiles": state.pipeline.registry.list_profiles(),
                "reason": "profile_not_found",
            },
        )

    requested = [item.strip() for item in payload.scopes if item.strip()]
    if not requested:
        raise ApiError(
            CODE_TOOL_UNMAPPED,
            "scopes 去空白后为空：没有任何能力域的凭证无法取任何数，"
            "签发它只会让调用方在取数时收到空结果却查不到原因",
            status_code=400,
            details={"reason": "scopes_empty", "principal": payload.principal},
        )

    escalated = sorted(set(requested) - set(scopes))
    if escalated:
        raise ApiError(
            CEPErrorCode.PERMISSION_DENIED.value,
            "请求签发的 scope 超出调用方自身已授权范围："
            f"{'、'.join(escalated)}。"
            "签发是提权动作，只能为自身已有的能力域签发凭证，"
            "否则任何持有请求头身份的主体都能为自己的凭证任意扩权",
            status_code=403,
            details={
                "requested_scopes": requested,
                "granted_scopes": list(scopes),
                "escalated_scopes": escalated,
                "reason": "scope_escalation_denied",
            },
        )

    token, claims = issue_capability_token(
        principal=payload.principal,
        scopes=requested,
        scene=payload.scene,
        ttl_seconds=payload.ttl_seconds,
    )

    logger.info(
        "已签发能力凭证：主体=%s，场景=%s，scope 数=%d，有效期上限=%d 秒",
        claims.sub,
        claims.scene,
        len(claims.scopes),
        MAX_TOKEN_TTL_SECONDS,
    )

    return CapabilityTokenResponse(
        token=token,
        expires_at=claims.expires_at,
        scopes=list(claims.scopes),
        scene=claims.scene,
    )


@router.post(
    "/v1/providers/{provider_id}/read",
    response_model=ProviderReadResponse,
    summary="按用途直读 Provider 取数（不做场景解析与组装）",
    responses=PROVIDER_READ_ERROR_RESPONSES,
)
def read_provider(
    provider_id: str,
    payload: ProviderReadBody,
    state: AppState = Depends(get_state),
    authorization: str | None = Header(
        default=None,
        description="能力凭证，形如 Bearer 加空格加 token；优先于 X-CEP-Principal",
    ),
    x_cep_principal: str | None = Header(
        default=None,
        alias=PRINCIPAL_HEADER,
        description="主体引用（过渡期身份形态，便于 CLI 调试）",
    ),
    x_cep_scopes: str | None = Header(
        default=None,
        alias=SCOPES_HEADER,
        description="能力域列表，逗号分隔（过渡期身份形态）",
    ),
) -> ProviderReadResponse:
    """直连 Provider 取数：只做「按 purpose 取数」，不做任何 CEP 侧判断。

    这个端点为什么存在：改造前每轮取数都要经 /v1/tools/invoke 的「CEP 代理」
    语义（先解析场景、再路由、再取数）。运行时自持执行之后，场景与口径都由
    Profile 下发，取数这一步只需要复用 Provider 的连接与凭据，不需要 CEP 再
    参与决策。因此本端点刻意只做三件事：

        1. 认身份：优先 Bearer 能力凭证，兼容 X-CEP-Principal 请求头；
        2. 做数据级 ACL：scope 必须覆盖该用途所需能力域，凭证绑定的场景
           必须显式声明这一路来源；
        3. 调 Provider 取数并原样返回片段。

    明确不做的事：不做语义路由（没有 RouteDecision）、不做场景解析（没有
    Resolution）、不做组装（没有 ContextBundle）。一旦这里开始「顺手」补
    profile 或裁剪片段，运行时与 CEP 就重新耦合，本轮改造的意义随之消失。

    真实远程 Provider 落地后，运行时可改用注册声明里的 direct_endpoint
    直连（config/providers 下的 direct_endpoint 字段），本端点作为过渡期与
    本地夹具的统一入口保留。

    参数:
        provider_id: 提供方标识，必须是已注册的来源。
        payload: 取数请求体（用途、口径约束、任务原文）。
        state: 应用依赖。
        authorization: Authorization 请求头原文。
        x_cep_principal: 过渡期的 X-CEP-Principal 请求头原文。
        x_cep_scopes: 过渡期的 X-CEP-Scopes 请求头原文。

    返回:
        ProviderReadResponse：片段列表与取数统计。

    异常:
        CEPError: 两种身份形态都缺失或凭证不可用（401，AUTH_INVALID）。
        ApiError: 提供方未注册（404，PROVIDER_NOT_FOUND）、用途反查不到工具
            （400，TOOL_UNMAPPED）、scope 不足或场景未声明该来源
            （403，PERMISSION_DENIED）。
        ProviderError: 取数后端故障（由处理器映射为 500）。
    """

    claims: CapabilityClaims | None = None
    token = _bearer_token(authorization)
    if token is not None:
        claims = _capability_claims(token)
        principal = claims.sub
        granted_scopes = list(claims.scopes)
    else:
        principal = x_cep_principal.strip() if isinstance(x_cep_principal, str) else ""
        granted_scopes = _split_scopes(x_cep_scopes)

    if not principal:
        raise CEPError(
            CEPErrorCode.AUTH_INVALID,
            "直读取数缺少身份：请携带 Authorization: Bearer 加能力凭证，"
            f"或过渡期使用 {PRINCIPAL_HEADER} 与 {SCOPES_HEADER} 请求头。"
            "没有主体时无法判断该授予哪些能力域，也无法在 Provider 侧做数据级过滤",
            details={
                "provider_id": provider_id,
                "reason": "principal_missing",
                "auth_schemes": ["capability_token", "mvp_header_identity"],
            },
        )

    registered = state.provider_registry.ids()
    if provider_id not in registered:
        raise ApiError(
            CODE_PROVIDER_NOT_FOUND,
            f"Provider 未注册：{provider_id}。"
            f"已注册来源：{'、'.join(registered) or '（无）'}。"
            "请确认 config/fixtures 下存在该来源的夹具，且 config/providers 下"
            "有对应注册声明（直连取数依赖声明里的 direct_endpoint）",
            status_code=404,
            details={
                "provider_id": provider_id,
                "registered_providers": registered,
                "reason": "provider_not_found",
            },
        )

    tool_catalog = state.pipeline.router.tool_catalog
    candidates = tool_catalog.by_purpose(payload.purpose)
    if not candidates:
        raise ApiError(
            CODE_TOOL_UNMAPPED,
            f"用途 {payload.purpose} 没有对应的工具："
            "请确认 config/tools 下存在声明该 purpose 的工具定义，"
            "并且该 purpose 属于 Spec 的 sources[].purpose 取值",
            status_code=400,
            details={
                "purpose": payload.purpose,
                "reason": "purpose_unmapped",
                "available_tools": tool_catalog.names(),
            },
        )

    _require_scope(
        provider_id=provider_id,
        purpose=payload.purpose,
        required_scope=candidates[0].authz.get("scope"),
        granted_scopes=granted_scopes,
    )

    if claims is not None:
        _require_scene_declares_source(
            state,
            scene=claims.scene,
            provider_id=provider_id,
            purpose=payload.purpose,
        )

    provider_request = ProviderRequest(
        provider_id=provider_id,
        purpose=payload.purpose,
        task=payload.task,
        principal_ref=principal,
        granted_scopes=list(granted_scopes),
        constraints=dict(payload.constraints),
    )
    result = state.provider_registry.get(provider_id).fetch(provider_request)

    return ProviderReadResponse(
        provider_id=result.provider_id,
        purpose=payload.purpose,
        principal=principal,
        scene=None if claims is None else claims.scene,
        fragments=[fragment.model_dump(mode="json") for fragment in result.fragments],
        filtered_out=result.filtered_out,
        latency_ms=result.latency_ms,
        warnings=list(result.warnings),
    )


@router.post(
    "/v1/manifests/batch",
    response_model=ManifestBatchResponse,
    summary="批量追加账本记录（按 manifest_id 幂等）",
    responses=MANIFEST_BATCH_ERROR_RESPONSES,
)
def append_manifest_batch(
    payload: ManifestBatchBody,
    state: AppState = Depends(get_state),
    principal: str = Depends(get_principal),
) -> ManifestBatchResponse:
    """批量追加账本记录，按 manifest_id 幂等。

    为什么幂等是硬要求：运行时自持执行之后，账本记录在本地产生再回传，
    网络超时、进程重启都会导致同一批记录被重传。若不按标识去重，账本里
    会出现多份内容相同的主记录，读取层要么报「同一标识内容不同」，
    要么静默取其一——两种结果都让「一次请求一行」的审计前提失效。

    去重范围包含同一批内的重复：先取一次账本索引，再把本批已追加的标识
    记进去，因此同一批里写两遍同一个 manifest_id，第二次同样计入 skipped。

    鉴权：只放行 RUNTIME_USAGE_WRITERS 与 sub: 前缀主体（见
    _can_append_manifest_batch）。账本是追加式审计事实，允许任意主体写入会让
    「谁报的数」失去意义。

    参数:
        payload: 请求体，含 1 到 100 条主记录。
        state: 应用依赖。
        principal: 已鉴权的主体引用。

    返回:
        ManifestBatchResponse：追加与跳过的条数及标识清单。

    异常:
        ApiError: 回写方不在白名单（403，PERMISSION_DENIED）。
        ManifestError: 落盘失败（由处理器映射为 500）。
    """

    if not _can_append_manifest_batch(principal):
        raise ApiError(
            CEPErrorCode.PERMISSION_DENIED.value,
            "本接口面向运行时适配器与 sub: 前缀主体，普通业务主体不可直接追加账本记录："
            f"主体 {principal} 不在回写方白名单内。"
            "账本是追加式审计事实，需要回写时请由平台侧把该主体加入 "
            "RUNTIME_USAGE_WRITERS，或改用带凭证的运行时适配器调用",
            status_code=403,
            details={
                "principal": principal,
                "allowed_principals": sorted(RUNTIME_USAGE_WRITERS),
                "allowed_prefixes": ["sub:"],
                "reason": "manifest_batch_writer_not_allowed",
            },
        )

    # 只取一次索引：逐条 has() 会为每条记录重建一次全量索引，
    # 100 条就是 100 次目录扫描，批量的意义会被抵消。
    known: set[str] = set(state.manifest_reader.build_index())

    appended_ids: list[str] = []
    skipped_ids: list[str] = []
    for record in payload.records:
        if record.manifest_id in known:
            skipped_ids.append(record.manifest_id)
            continue
        state.manifest_writer.append(record)
        known.add(record.manifest_id)
        appended_ids.append(record.manifest_id)

    return ManifestBatchResponse(
        appended=len(appended_ids),
        skipped=len(skipped_ids),
        appended_ids=appended_ids,
        skipped_ids=skipped_ids,
    )


@router.get("/healthz", response_model=HealthResponse, summary="健康检查")
def healthz(state: AppState = Depends(get_state)) -> HealthResponse:
    """返回装配结果的只读快照。

    只读不写：健康检查被调用得极其频繁，一旦它开始落账或修改状态，就会成为新的
    故障源。specs_loaded 按「场景数乘版本数」统计，回答的是「配置资产装进来了吗」；
    providers 回答的是「取数后端装进来了吗」。两者都为 0 说明装配虽然成功但资产
    为空，属于配置错误，值得在监控里报警。

    参数:
        state: 应用依赖。

    返回:
        HealthResponse：状态、已装载的 Spec 数量、场景名与提供方标识。
    """

    registry = state.pipeline.registry
    profiles = registry.list_profiles()
    specs_loaded = sum(len(registry.versions_of(name)) for name in profiles)
    return HealthResponse(
        status="ok",
        specs_loaded=specs_loaded,
        profiles=profiles,
        providers=state.provider_registry.ids(),
    )

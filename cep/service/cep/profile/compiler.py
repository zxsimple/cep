"""Profile 编译器与能力凭证签发（cep.profile.compiler）。

本模块回答两个问题：

    1. 一份已通过校验的 Spec，加上工具目录、度量目录、提示词目录与意图规则，
       如何确定性地变成一份可下发的 Profile；
    2. 运行时拿着 Profile 直连取数时，凭什么证明「它代某个主体、在某个场景、
       拥有这些能力域」，即 capability token 的签发与验签。

为什么两件事放在同一个模块：凭证是 Profile 的附属物——它签发的正是「这个场景
在有效期内可以做什么」，两者的失效边界（Profile 的 ttl_seconds 与 token 的
ttl_seconds）必须由同一处口径决定。拆成两个模块后，迟早会出现「Profile 已
过期但 token 还在」这类不一致。

确定性（本模块的第一条硬约束）：
    编译过程不读盘、不取当前时间（compiled_at 可注入）、不调用任何模型。
    所有输入都是已装载的内存快照，所有输出只由输入决定。因此同一份配置编译
    两次的产物除 compiled_at 外逐字节一致，可做快照比对；spec_hash 直接取
    ContextSpec.content_hash()，与编译时刻无关，可用于 ETag 与变更检测。

口径固化（第二条硬约束）：
    Spec 的 context.measures 是场景级常量，编译器必须把它写进每个工具的
    constraints：complete 清单放 measures 键，承载口径的工具再摊平
    measure、definition_version、valid_from 三键，供 Provider 直接按版本筛选。
    这样运行时不需要回查场景，也不会因为任务句子不含指标名而丢掉版本。

能力供给（第三条硬约束：给接入方式，不代取数据）：
    Provider 的真实供给方式是宿主原生能力，因此 Profile 下发的不是「一个可以
    代取数的 HTTP 端点」，而是「怎么接」。编译时按 Spec 的 sources 建立
    「用途 → Provider」的映射，再取该 Provider 在 config/providers 里声明的
    channel 与 channel_config，写进 tools[] 与 providers[]。
    channel_config 里的相对路径一律保持相对，并附 root_hint 说明相对哪个根解析：
    Profile 会被下发到别的机器，编译期把它转成绝对路径，在运行时那边必然错。
    路径解析留给运行时，因为只有它知道自己的 cep 目录在哪。
    只能经 CEP 代理读取的 Provider（channel 为 http）才出现在
    debug_fetch_endpoint 里，且那只是本地 fixtures 的调试通道，不是主链路。

capability token 的格式与安全边界：
    token = base64url(紧凑 JSON 载荷) + 句点 + base64url(hmac_sha256(
    base64url(紧凑 JSON 载荷), secret))。签名覆盖的是编码后的载荷串而不是
    原始 JSON，避免「同一语义多种 JSON 写法」带来的验签歧义。

    密钥从环境变量 CEP_TOKEN_SECRET 读取；未设置时使用固定的开发密钥，并在
    进程内首次使用时打一条警告。开发密钥只用于本地跑通链路，它写死在源码里，
    任何拿到代码的人都能签发凭证，因此生产必须显式设置环境变量。

    这里刻意不做「无状态撤销」：token 的有效期上限 900 秒即是撤销延迟的上界，
    需要立即撤权时靠缩短 TTL 而不是维护吊销名单——吊销名单会引入一份新的
    强一致状态，与本轮「运行时自持执行」的目标相反。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import base64
import binascii
import copy
import hashlib
import hmac
import json
import logging
import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date, datetime, timezone
from enum import Enum
from typing import Any, Final, Protocol

from ..catalog.errors import CatalogError
from ..catalog.measures import MEASURE_STATUS_ACTIVE, MeasureCatalog
from ..catalog.prompts import PromptCatalog
from ..catalog.tools import ToolCatalog
from ..core.errors import CEPError, CEPErrorCode
from ..resolver.resolver import (
    ENTITY_HIT_WEIGHT,
    ENTITY_SCORE_CAP,
    KEYWORD_HIT_WEIGHT,
    KEYWORD_SCORE_CAP,
    PRIORITY_SCALE,
    PRIORITY_WEIGHT_CAP,
)
from ..resolver.rules import IntentRule, IntentRuleSet
from ..spec.loader import LoadedSpec
from ..spec.models import ContextSpec, DeclaredMeasure
from .models import (
    CHANNEL_HTTP,
    DEFAULT_PROFILE_TTL_SECONDS,
    MAX_PROFILE_TTL_SECONDS,
    MEASURE_CONSTRAINTS_KEY,
    ON_CRITICAL_MISSING_FAIL_CLOSED,
    ON_MEASURE_CONFLICT_FAIL_CLOSED,
    ROOT_HINT_CEP,
    ROOT_HINT_KEY,
    Profile,
    ProfileBudget,
    ProfileFailClosed,
    ProfileIntentRule,
    ProfileProvider,
    ProfileTool,
    ProfileTurnTemplate,
    StableSection,
)

__all__ = [
    "MEASURE_PURPOSE",
    "TURN_SECTION",
    "TOKEN_SECRET_ENV",
    "DEV_TOKEN_SECRET",
    "DEV_SECRET_WARNING",
    "MAX_TOKEN_TTL_SECONDS",
    "DEFAULT_TOKEN_TTL_SECONDS",
    "DEBUG_FETCH_PATH_TEMPLATE",
    "CapabilityTokenError",
    "CapabilityClaims",
    "compile_profile",
    "resolve_token_secret",
    "issue_capability_token",
    "verify_capability_token",
]

logger = logging.getLogger(__name__)

#: 承载指标口径的工具用途。只有该用途的工具需要摊平 measure 三键，
#: 其余工具（本体、知识库）没有场景级口径可摊平，只承载完整口径清单。
MEASURE_PURPOSE: Final[str] = "metric_definitions"

#: 轮次段段名，与 Spec 的 V4 白名单一致（rendering.turn 只允许 task_context）。
TURN_SECTION: Final[str] = "task_context"

#: 调试通道地址模板。
#:
#: 给的是相对路径而不是完整 URL：Profile 会被下发到别的机器，CEP 在那个机器上
#: 的主机名与端口只有运行时自己知道。这里只声明「哪条路径可以代取数据」，
#: 由运行时拼上自己配置的 CEP 地址。该通道仅用于本地 fixtures 调试，不是主链路。
DEBUG_FETCH_PATH_TEMPLATE: Final[str] = "/v1/providers/{provider_id}/read"

#: 形如 xxx.ext 的文件名模式，用于识别不带路径分隔符的裸文件名。
#:
#: 扩展名必须以字母开头：否则 0.3.337 这类版本号、127.0.0.1 这类地址都会被误判
#: 成路径，进而让一份没有相对路径的接入参数凭空多出 root_hint。
_FILE_NAME_PATTERN: Final[re.Pattern[str]] = re.compile(
    r"^(?:[\w@+-]+\.)+[A-Za-z][A-Za-z0-9]{0,7}$"
)

#: 保存 capability token 签名密钥的环境变量名。
TOKEN_SECRET_ENV: Final[str] = "CEP_TOKEN_SECRET"

#: 未设置环境变量时使用的开发密钥。
#:
#: 它写死在源码里，任何拿到代码的人都能签发凭证，因此只允许本地开发使用。
DEV_TOKEN_SECRET: Final[str] = "cep-local-development-only-secret"

#: 使用开发密钥时的启动警告文案。
#:
#: 文案里必须同时写清「仅限本地开发」与「生产必须设置环境变量」两件事：
#: 只说风险不给动作，运维看到后仍然不知道该怎么办。
DEV_SECRET_WARNING: Final[str] = (
    f"未设置环境变量 {TOKEN_SECRET_ENV}，capability token 正在使用内置开发密钥："
    "仅限本地开发，生产必须设置 CEP_TOKEN_SECRET"
)

#: token 有效期上限（秒），超出按上限截断。
MAX_TOKEN_TTL_SECONDS: Final[int] = MAX_PROFILE_TTL_SECONDS

#: token 有效期缺省值（秒），与 Profile 的缺省有效期同源。
DEFAULT_TOKEN_TTL_SECONDS: Final[int] = DEFAULT_PROFILE_TTL_SECONDS

#: 紧凑 JSON 的分隔符：签名覆盖的是字节序列，任何多余空白都会改变摘要。
_COMPACT_SEPARATORS: Final[tuple[str, str]] = (",", ":")


class DeclarationSource(Protocol):
    """能给出「provider_id 到 Provider 声明」映射的对象。

    同时满足 ProviderRegistry 与 ProviderDeclarationRegistry 的结构：两者都暴露
    同名的 declarations 属性。用协议而不是导入具体类，是为了让 Profile 编译不必
    依赖 Provider 装载层的实现（也不必为类型标注把一个装配类拉进依赖图）。
    """

    @property
    def declarations(self) -> Mapping[str, Any]:
        """provider_id 到 Provider 声明的映射。"""


#: 进程内是否已经打过开发密钥警告。只打一次：每个请求打一遍会把日志刷满，
#: 反而让真正的告警看不见。
_dev_secret_warned: bool = False


# ---------------------------------------------------------------------------
# capability token
# ---------------------------------------------------------------------------


class CapabilityTokenError(Exception):
    """capability token 不可用的统一异常。

    属性:
        reason: 失败原因，取 malformed、bad_signature 或 expired 之一，
            API 层据此决定错误码与 details。
        message: 面向使用者的中文说明。
    """

    def __init__(self, reason: str, message: str) -> None:
        self.reason: str = reason
        self.message: str = message
        super().__init__(message)


@dataclass(frozen=True, slots=True)
class CapabilityClaims:
    """一张已验签通过的 capability token 的载荷。

    属性:
        sub: 主体引用，形如 sub:u-chenxf@sf 或 svc:cep-runtime-adapter。
        scopes: 已授权的能力域 scope 列表，顺序与签发时一致。
        scene: 签发该凭证的场景名，直连取数只对该场景声明的来源有效。
        iat: 签发时刻的 UNIX 秒。
        exp: 过期时刻的 UNIX 秒；当前时刻大于等于它即视为过期。
    """

    sub: str
    scopes: tuple[str, ...]
    scene: str
    iat: int
    exp: int

    @property
    def expires_at(self) -> str:
        """过期时刻的 ISO 8601 字符串（UTC，精确到秒）。"""

        return datetime.fromtimestamp(self.exp, tz=timezone.utc).isoformat(timespec="seconds")

    def is_expired(self, now: int) -> bool:
        """判断凭证在给定时刻是否已过期（边界含等号）。

        参数:
            now: 待判断的 UNIX 秒。

        返回:
            已过期返回 True。取等号即过期，避免 exp 那一秒出现「刚好有效」的
            边界歧义。
        """

        return now >= self.exp

    def to_payload(self) -> dict[str, Any]:
        """转成待签名的载荷字典，键序固定由调用方排序。"""

        return {
            "sub": self.sub,
            "scopes": list(self.scopes),
            "scene": self.scene,
            "iat": self.iat,
            "exp": self.exp,
        }


def _b64url_encode(raw: bytes) -> str:
    """把字节序列编码为不带填充的 base64url 字符串。"""

    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    """把不带填充的 base64url 字符串解码为字节序列。

    参数:
        text: 待解码文本。

    返回:
        解码后的字节序列。

    异常:
        CapabilityTokenError: 文本不是合法的 base64url。
    """

    padding = "=" * (-len(text) % 4)
    try:
        return base64.urlsafe_b64decode(text + padding)
    except (binascii.Error, ValueError) as exc:
        raise CapabilityTokenError(
            "malformed",
            "capability token 不是合法的 base64url 编码：请确认凭证未被截断或改写",
        ) from exc


def _canonical_payload(payload: dict[str, Any]) -> str:
    """把载荷序列化为可签名的规范文本。

    键名排序加紧凑分隔符：载荷文本是签名覆盖的原像，任何写法差异（空格、
    键序）都会让同一份语义得到不同签名，验签方无法复算。
    """

    return json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=_COMPACT_SEPARATORS,
    )


def _sign(payload_segment: str, secret: str) -> str:
    """对编码后的载荷串计算 HMAC-SHA256 并返回 base64url 签名。"""

    digest = hmac.new(
        secret.encode("utf-8"),
        payload_segment.encode("ascii"),
        hashlib.sha256,
    ).digest()
    return _b64url_encode(digest)


def resolve_token_secret(secret: str | None = None) -> str:
    """解析 capability token 的签名密钥。

    参数:
        secret: 显式给定的密钥；None 表示按环境变量解析。测试可注入固定密钥
            以验证「换密钥即验签失败」。

    返回:
        实际使用的密钥字符串。

    说明:
        未设置环境变量时返回开发密钥，并在进程内首次使用时打一条警告。
        这里不抛异常：本地开发需要零配置跑通链路，把「没配密钥」变成启动失败
        会让首次拉起服务的人卡在环境准备上。生产侧靠启动日志里的警告暴露。
    """

    global _dev_secret_warned

    if secret is not None and secret.strip():
        return secret

    env_secret = os.environ.get(TOKEN_SECRET_ENV)
    if isinstance(env_secret, str) and env_secret.strip():
        return env_secret.strip()

    if not _dev_secret_warned:
        logger.warning(DEV_SECRET_WARNING)
        _dev_secret_warned = True
    return DEV_TOKEN_SECRET


def _normalize_scopes(scopes: Sequence[str]) -> tuple[str, ...]:
    """去空白、丢空项并去重，保持首次出现的顺序。

    空项必须丢弃而不是保留：空串会参与精确匹配但永远匹配不上，表现为
    「传了 scope 却没有权限」。去重保持顺序，凭证里的 scope 清单因此可复现。
    """

    normalized: list[str] = []
    for item in scopes:
        value = item.strip() if isinstance(item, str) else ""
        if value and value not in normalized:
            normalized.append(value)
    return tuple(normalized)


def issue_capability_token(
    *,
    principal: str,
    scopes: Sequence[str],
    scene: str,
    ttl_seconds: int | None = None,
    now: int | None = None,
    secret: str | None = None,
) -> tuple[str, CapabilityClaims]:
    """签发一张 capability token。

    参数:
        principal: 主体引用；空值属于编程错误，直接拒绝。
        scopes: 已授权的能力域 scope 列表；全为空时拒绝签发（空凭证没有意义）。
        scene: 场景名；直连取数只对该场景声明的来源有效。
        ttl_seconds: 有效期（秒）；None 取缺省值，超过上限按上限截断，
            小于 1 按 1 截断。截断后的真实值由返回的 claims 携带，
            调用方必须如实回显，不得回显请求里的原始值。
        now: 签发时刻的 UNIX 秒；None 取系统时间。测试注入固定值以保证
            过期判定可复现。
        secret: 显式密钥；None 按环境变量解析。

    返回:
        二元组（token 字符串, 已签发的 claims）。

    异常:
        ValueError: 主体或场景为空，或 scopes 去空白后为空。
    """

    subject = principal.strip() if isinstance(principal, str) else ""
    if not subject:
        raise ValueError("principal 不能为空：凭证必须能回答「它代表谁取数」")

    scene_name = scene.strip() if isinstance(scene, str) else ""
    if not scene_name:
        raise ValueError("scene 不能为空：凭证只对签发场景声明的来源有效，缺少场景无法做数据级鉴权")

    granted = _normalize_scopes(list(scopes))
    if not granted:
        raise ValueError(
            "scopes 不能为空：没有任何能力域的凭证无法取任何数，"
            "签发它只会让调用方在取数时收到空结果却查不到原因"
        )

    effective_ttl = DEFAULT_TOKEN_TTL_SECONDS if ttl_seconds is None else int(ttl_seconds)
    effective_ttl = max(1, min(effective_ttl, MAX_TOKEN_TTL_SECONDS))

    issued_at = int(now) if now is not None else int(datetime.now(tz=timezone.utc).timestamp())
    claims = CapabilityClaims(
        sub=subject,
        scopes=granted,
        scene=scene_name,
        iat=issued_at,
        exp=issued_at + effective_ttl,
    )

    payload_segment = _b64url_encode(_canonical_payload(claims.to_payload()).encode("utf-8"))
    signature = _sign(payload_segment, resolve_token_secret(secret))
    return f"{payload_segment}.{signature}", claims


def verify_capability_token(
    token: str,
    *,
    now: int | None = None,
    secret: str | None = None,
) -> CapabilityClaims:
    """验签并解析一张 capability token。

    验签顺序固定为「结构 → 签名 → 载荷 → 过期」，顺序不能调整：
        1. 结构不对（没有句点、段数不为 2）时连签名都无从计算；
        2. 先验签名再解析载荷：载荷是攻击者可控的输入，在签名通过之前
           不对它做任何语义判断，避免把「解析成功」误当成「可信」；
        3. 过期判定放在最后：只有签名可信的凭证才值得讨论它是否过期，
           否则会给伪造者一条「过期」以外的信息通道。

    参数:
        token: 待验证的凭证字符串。
        now: 判断过期的当前时刻（UNIX 秒）；None 取系统时间。测试注入固定值，
            历史回放也走这条路径。
        secret: 显式密钥；None 按环境变量解析。

    返回:
        验签通过的 claims。

    异常:
        CapabilityTokenError: 结构非法（malformed）、签名不匹配
            （bad_signature）或已过期（expired）。
    """

    if not isinstance(token, str) or not token.strip():
        raise CapabilityTokenError(
            "malformed",
            "capability token 为空：直连取数必须携带 Authorization: Bearer 凭证",
        )

    parts = token.strip().split(".")
    if len(parts) != 2:
        raise CapabilityTokenError(
            "malformed",
            "capability token 结构非法：必须形如 base64url(payload).base64url(签名)，"
            f"当前分段数为 {len(parts)}",
        )

    payload_segment, signature_segment = parts
    if not payload_segment or not signature_segment:
        raise CapabilityTokenError(
            "bad_signature",
            "capability token 的载荷或签名为空：空段无法通过验签，请确认凭证未被截断",
        )

    expected_signature = _sign(payload_segment, resolve_token_secret(secret))
    if not hmac.compare_digest(expected_signature, signature_segment):
        raise CapabilityTokenError(
            "bad_signature",
            "capability token 验签失败：签名与载荷不匹配，"
            "凭证可能被篡改或由其它密钥签发，请重新签发",
        )

    raw_payload = _b64url_decode(payload_segment)
    try:
        payload = json.loads(raw_payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise CapabilityTokenError(
            "malformed",
            "capability token 载荷不是合法的 UTF-8 编码 JSON：请重新签发",
        ) from exc

    if not isinstance(payload, dict):
        raise CapabilityTokenError(
            "malformed",
            "capability token 载荷必须是 JSON 对象：请重新签发",
        )

    claims = _claims_from_payload(payload)
    current = int(now) if now is not None else int(datetime.now(tz=timezone.utc).timestamp())
    if claims.is_expired(current):
        raise CapabilityTokenError(
            "expired",
            f"capability token 已过期：过期时刻 {claims.expires_at}，"
            f"当前时刻 {datetime.fromtimestamp(current, tz=timezone.utc).isoformat(timespec='seconds')}。"
            "请重新签发凭证（有效期为签发时刻加 ttl_seconds）",
        )
    return claims


def _claims_from_payload(payload: dict[str, Any]) -> CapabilityClaims:
    """把已验签的载荷字典收敛成 claims，字段缺失或类型非法即拒绝。

    参数:
        payload: 已通过验签的载荷字典。

    返回:
        规范化后的 claims。

    异常:
        CapabilityTokenError: 任一必需字段缺失或类型非法（malformed）。
    """

    sub = payload.get("sub")
    scene = payload.get("scene")
    scopes = payload.get("scopes")
    issued_at = payload.get("iat")
    expires_at = payload.get("exp")

    if not isinstance(sub, str) or not sub.strip():
        raise CapabilityTokenError("malformed", "capability token 缺少非空的 sub（主体引用）")
    if not isinstance(scene, str) or not scene.strip():
        raise CapabilityTokenError("malformed", "capability token 缺少非空的 scene（签发场景）")
    if not isinstance(scopes, list) or not all(isinstance(item, str) for item in scopes):
        raise CapabilityTokenError("malformed", "capability token 的 scopes 必须是字符串数组")
    for name, value in (("iat", issued_at), ("exp", expires_at)):
        # 布尔是 int 的子类，必须显式排除：True 会被当成 1，让过期判断失真。
        if isinstance(value, bool) or not isinstance(value, int):
            raise CapabilityTokenError(
                "malformed",
                f"capability token 的 {name} 必须是整数 UNIX 秒",
            )
    if expires_at <= issued_at:
        raise CapabilityTokenError(
            "malformed",
            "capability token 的 exp 必须晚于 iat：窗口倒置的凭证在任何时刻都不该被接受",
        )

    return CapabilityClaims(
        sub=sub.strip(),
        scopes=_normalize_scopes(scopes),
        scene=scene.strip(),
        iat=issued_at,
        exp=expires_at,
    )


# ---------------------------------------------------------------------------
# Profile 编译
# ---------------------------------------------------------------------------


def _as_context_spec(spec: ContextSpec | LoadedSpec) -> ContextSpec:
    """把入参收敛成已校验的 ContextSpec。

    参数:
        spec: ContextSpec 或装载结果 LoadedSpec。

    返回:
        对应的 ContextSpec 模型。
    """

    if isinstance(spec, LoadedSpec):
        return spec.spec
    if isinstance(spec, ContextSpec):
        return spec
    raise TypeError(
        "compile_profile 的 spec 必须是 ContextSpec 或 LoadedSpec："
        f"当前传入 {type(spec).__name__}。裸 YAML 映射会绕过全部校验规则"
    )


def _require_prompt_catalog(prompt_catalog: PromptCatalog | None) -> PromptCatalog:
    """编译必须有提示词目录，缺失时给出可操作的中文错误。

    稳定段与轮次段的正文只能来自提示词目录，Profile 不允许用占位文案兜底：
    占位文案会一路进入模型上下文，且事后无法分辨「这段是评审过的」还是
    「编译时没找到就随便填的」。

    参数:
        prompt_catalog: 调用方给出的提示词目录；None 表示未提供。

    返回:
        可用的提示词目录。

    异常:
        CEPError: 未提供提示词目录（SPEC_VERSION_INVALID，属于配置装配问题）。
    """

    if prompt_catalog is None:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            "编译 Profile 需要提示词目录：稳定段与轮次段的正文只能取自 "
            "config/prompts，缺少目录时无法生成自含正文的产物。"
            "请通过 prompt_catalog 参数传入已装载的 PromptCatalog",
            details={"reason": "prompt_catalog_missing"},
        )

    return prompt_catalog


def _materialize_stable_sections(
    section_names: Sequence[str],
    prompt_catalog: PromptCatalog,
) -> list[StableSection]:
    """把稳定段声明解析成自含正文的段落清单。

    参数:
        section_names: Spec 的 rendering.stable 段名序列，顺序原样保留。
        prompt_catalog: 已装载的提示词目录。

    返回:
        稳定段清单。

    异常:
        CEPError: 某个段名在提示词目录里查不到（SPEC_VERSION_INVALID）。
            缺段属于配置缺陷：静默跳过会让运行时少一段硬约束却毫无提示。
    """

    sections: list[StableSection] = []
    for name in section_names:
        try:
            prompt = prompt_catalog.get(name)
        except CatalogError as exc:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"稳定段 {name} 在提示词目录中不存在：Spec 的 rendering.stable "
                "声明了该段，但 config/prompts 下没有对应正文。"
                "缺段会让运行时少一段硬约束却没有任何提示，必须在该修配置的阶段拦住",
                details={
                    "section": name,
                    "available_sections": prompt_catalog.names(),
                    "reason": "stable_section_missing",
                    "detail": exc.message,
                },
            ) from exc
        sections.append(
            StableSection(section=name, content=prompt.content, source=prompt.source)
        )
    return sections


def _materialize_turn_template(
    turn_sections: Sequence[str],
    prompt_catalog: PromptCatalog,
) -> ProfileTurnTemplate:
    """把轮次段声明解析成渲染模板。

    rendering.turn 为空时回落到 task_context：轮次段是运行时每一轮都必须渲染
    的部分，缺失会让本地渲染无从下手；而 V4 白名单已保证该段名是唯一合法取值。

    参数:
        turn_sections: Spec 的 rendering.turn 段名序列。
        prompt_catalog: 已装载的提示词目录。

    返回:
        轮次段模板。

    异常:
        CEPError: 目标段在提示词目录里查不到（SPEC_VERSION_INVALID）。
    """

    section = turn_sections[0] if turn_sections else TURN_SECTION
    try:
        prompt = prompt_catalog.get(section)
    except CatalogError as exc:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"轮次段 {section} 在提示词目录中不存在：运行时需要它本地渲染每一轮的"
            "任务上下文，缺少正文就无法生成轮次段",
            details={
                "section": section,
                "available_sections": prompt_catalog.names(),
                "reason": "turn_section_missing",
                "detail": exc.message,
            },
        ) from exc
    return ProfileTurnTemplate(section=section, content=prompt.content)


def _materialize_measures(
    declared: Sequence[DeclaredMeasure],
    measure_catalog: MeasureCatalog,
) -> list[dict[str, Any]]:
    """把场景级口径声明解析成可固化的常量清单。

    每条声明解析出三键：measure（标准名）、definition_version（锁定的版本号）、
    valid_from（该版本生效起始日期，为空表示不限起点）。三键是 Provider 侧
    按版本筛选的直接依据。

    参数:
        declared: Spec 的 context.measures 声明序列，顺序原样保留
            （首条即主口径）。
        measure_catalog: 已装载的度量目录。

    返回:
        口径常量清单；未声明任何口径时为空列表。

    异常:
        CEPError: 指标不在度量目录（SPEC_VERSION_INVALID）、锁定版本不存在或
            不是 active（SPEC_VERSION_INVALID）、必需口径没有任何生效版本
            （CRITICAL_CONTEXT_MISSING）。三者都必须 Fail Closed：把不可确认的
            口径下发给运行时，运行时就会按错误版本取数，而结果看起来完全正常。
    """

    materialized: list[dict[str, Any]] = []
    for declaration in declared:
        try:
            definition = measure_catalog.get(declaration.measure)
        except CatalogError as exc:
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"场景级口径 {declaration.measure} 不在度量目录中："
                "Spec 的 context.measures 只能声明已登记的指标，"
                "拼错名称会让编译产物锁定不到任何口径",
                details={
                    "measure": declaration.measure,
                    "available_measures": measure_catalog.names(),
                    "reason": "measure_not_found",
                    "detail": exc.message,
                },
            ) from exc

        selected = None
        if declaration.definition_version is not None:
            selected = next(
                (
                    item
                    for item in definition.versions
                    if item.version == declaration.definition_version
                ),
                None,
            )
            if selected is None:
                raise CEPError(
                    CEPErrorCode.SPEC_VERSION_INVALID,
                    f"指标 {definition.name} 不存在锁定的口径版本 "
                    f"{declaration.definition_version}：可用版本 "
                    f"{'、'.join(item.version for item in definition.versions)}。"
                    "锁定了不存在的版本时，编译产物会指向一份不存在的定义",
                    details={
                        "measure": definition.name,
                        "definition_version": declaration.definition_version,
                        "available_versions": [
                            item.version for item in definition.versions
                        ],
                        "reason": "definition_version_not_found",
                    },
                )
            if selected.status != MEASURE_STATUS_ACTIVE:
                raise CEPError(
                    CEPErrorCode.SPEC_VERSION_INVALID,
                    f"指标 {definition.name} 锁定的口径版本 "
                    f"{selected.version} 当前状态为 {selected.status}，不是 active："
                    "编译产物只能锁定当前生效版本，历史版本仅供回放与口径对比",
                    details={
                        "measure": definition.name,
                        "definition_version": selected.version,
                        "status": selected.status,
                        "reason": "definition_version_not_active",
                    },
                )
        else:
            selected = definition.active_version
            if selected is None:
                if declaration.required:
                    raise CEPError(
                        CEPErrorCode.CRITICAL_CONTEXT_MISSING,
                        f"指标 {definition.name} 没有任何 active 版本，但它在 Spec 中"
                        "声明为 required：场景级口径是模型视野里唯一的版本锚点，"
                        "缺了它编译产物无法锁定版本，取数会退回按任务文本猜口径",
                        details={
                            "measure": definition.name,
                            "required": True,
                            "available_versions": [
                                item.version for item in definition.versions
                            ],
                            "reason": "required_measure_without_active_version",
                        },
                    )
                # 非必需且无 active 版本：不固化该条，产物不谎报一个不存在的版本。
                continue

        materialized.append(
            {
                "measure": definition.name,
                "definition_version": selected.version,
                "valid_from": _iso_date(selected.valid_from),
            }
        )
    return materialized


def _iso_date(value: date | None) -> str | None:
    """把可空日期转成 ISO 8601 字符串。"""

    return value.isoformat() if value is not None else None


# ---------------------------------------------------------------------------
# Provider 接入通道
# ---------------------------------------------------------------------------


def _declaration_mapping(
    declarations: Mapping[str, Any] | DeclarationSource | None,
) -> Mapping[str, Any]:
    """把调用方传入的 Provider 声明收敛成 provider_id 到声明的映射。

    允许三种形态，覆盖三种调用场景：
        1. ProviderDeclarationRegistry（有 declarations 属性）：装配链上最自然的
           传法，编译器不必知道注册表的装载细节；
        2. 已经取好的映射：测试与离线编译直接用字典，避免为一次编译触发装载；
        3. None：调用方不提供（改造前的调用方式），全部 Provider 回落到缺省通道。

    这里刻意不接收「目录路径」：编译必须是纯内存操作，读盘会让确定性依赖文件
    系统状态，也让编译时间不可预期。

    参数:
        declarations: 注册表、映射或 None。

    返回:
        provider_id 到声明的映射；无法识别时返回空映射（等价于未提供）。
    """

    if declarations is None:
        return {}
    if isinstance(declarations, Mapping):
        return declarations
    candidate = getattr(declarations, "declarations", None)
    if isinstance(candidate, Mapping):
        return candidate
    return {}


def _declaration_field(declaration: Any | None, name: str) -> Any:
    """从一份 Provider 声明里读取字段，兼容模型对象与裸映射。

    为什么要兼容映射：声明字段（channel、channel_config）由 Provider 声明模型
    承载，而编译器不应把「声明长成什么样」写死——直接传 YAML 解析结果的字典
    同样应该能编译。字段不存在时返回 None，由调用方决定回落值。

    参数:
        declaration: 声明对象、声明字典或 None。
        name: 字段名。

    返回:
        字段值；声明为空或字段缺失时返回 None。
    """

    if declaration is None:
        return None
    if isinstance(declaration, Mapping):
        return declaration.get(name)
    return getattr(declaration, name, None)


def _looks_like_relative_path(text: str) -> bool:
    """判断一个字符串是否像「相对仓库根的路径」。

    判定顺序（顺序本身就是规则，颠倒会误判）：
        1. 空串不算；
        2. 命令行选项（以 - 开头）不算，否则 --config 会被当成路径；
        3. 带协议的 URL 不算，绝对路径（/ 开头、~ 开头、Windows 盘符）不算——
           它们已经是可直接使用的形态，不需要根提示；
        4. 含路径分隔符的一律算相对路径，例如 mcp-server/src/server.js；
        5. 其余只有形如 xxx.js 的裸文件名才算，避免把纯命令名（node、npx）
           与版本号（0.3.337）误判成路径。

    参数:
        text: 待判断的字符串。

    返回:
        像相对路径返回 True。
    """

    candidate = text.strip()
    if not candidate:
        return False
    if candidate.startswith("-"):
        return False
    if "://" in candidate:
        return False
    if candidate.startswith(("/", "~", "\\")):
        return False
    if re.match(r"^[A-Za-z]:[\\/]", candidate) is not None:
        return False
    if "/" in candidate or "\\" in candidate:
        return True
    return _FILE_NAME_PATTERN.fullmatch(candidate) is not None


def _contains_relative_path(value: Any) -> bool:
    """递归判断接入参数里是否出现形如相对路径的字符串。

    递归而不是只看 args 与 path 两个键：通道配置是 Provider 自己定义的开放结构
    （MCP 的 command 与 args、Skill 的 path、CLI 的 cwd 与脚本位置），按固定键名
    扫描迟早漏掉一种通道。这里只读不写，扫描范围大一点不会改变任何取值。

    参数:
        value: 任意 JSON 形态的取值。

    返回:
        出现相对路径返回 True。
    """

    if isinstance(value, str):
        return _looks_like_relative_path(value)
    if isinstance(value, Mapping):
        return any(_contains_relative_path(item) for item in value.values())
    if isinstance(value, (list, tuple)):
        return any(_contains_relative_path(item) for item in value)
    return False


def _with_root_hint(channel_config: Mapping[str, Any]) -> dict[str, Any]:
    """接入参数里出现相对路径时补一条 root_hint，说明这些路径相对哪个根解析。

    为什么不在编译期把相对路径解析成绝对路径：
        Profile 是要下发到别的机器执行的，编译所在机器的目录结构在那边并不存在，
        转成绝对路径等于把一次性的本地事实写进本该可移植的产物，运行时按它去
        spawn 子进程或读文件必然失败，而且失败信息离真正原因很远。
        相对路径原样保留，由运行时按自己的 cep 目录解析——只有它知道自己的安装
        位置（宿主可能把 cep 放在任意路径下）。
        这里额外给出的 root_hint 只是「这些路径相对 cep 仓库根」的声明，
        它不改变任何路径字符串本身。

    已显式声明 root_hint 时原样保留：显式配置优先于编译期推断，否则运维写的
    根目录约定会被编译器悄悄覆盖。

    参数:
        channel_config: Provider 声明里的接入参数。

    返回:
        新字典；有相对路径且未声明 root_hint 时多出 root_hint 键。
    """

    config: dict[str, Any] = dict(channel_config)
    declared = config.get(ROOT_HINT_KEY)
    if isinstance(declared, str) and declared.strip():
        return config
    if _contains_relative_path(config):
        config[ROOT_HINT_KEY] = ROOT_HINT_CEP
    return config


def _resolve_channel(declaration: Any | None) -> tuple[str, dict[str, Any]]:
    """解析一份 Provider 声明的接入通道与接入参数。

    取不到通道声明时回落到 http（只能经 CEP 代理取数），而不是回落到 mcp：
        回落值必须描述「我们真正知道什么」。没有声明时，唯一确定可用的通路就是
        /v1/providers/{id}/read 代取数据，这正是改造前的全部行为；若回落成 mcp，
        产物会声称宿主可以直接挂载一个 MCP server，而启动描述根本不存在，
        运行时会去拉起一个不存在的进程，失败信息离真正原因很远。
        该回落口径与 provider.declaration 里 channel 缺省取 http 完全一致。
        回落值取 http 还顺带保证了「非 http 通道一定带非空 channel_config」这条
        产物不变量：回落的通道配置为空，但它落在 http 这一豁免分支上。

    参数:
        declaration: Provider 声明或 None。

    返回:
        二元组（通道名, 接入参数）。
    """

    raw_channel = _declaration_field(declaration, "channel")
    channel = (
        raw_channel.strip() if isinstance(raw_channel, str) and raw_channel.strip() else ""
    )
    raw_config = _declaration_field(declaration, "channel_config")
    # 深拷贝而不是浅拷贝：接入参数里可能嵌着 args 这类列表，浅拷贝会让产物与
    # 已装载的配置共享同一个列表对象，任何一方改动都会静默改掉另一方的取值，
    # 而编译产物本该是配置的一份快照。
    config: dict[str, Any] = (
        copy.deepcopy(dict(raw_config)) if isinstance(raw_config, Mapping) else {}
    )

    if not channel:
        # 取不到通道：唯一确定可用的通路是 CEP 代理，与改造前行为一致。
        return CHANNEL_HTTP, {}
    return channel, _with_root_hint(config)


def _purpose_provider_map(sources: Sequence[Any]) -> dict[str, str]:
    """建立「用途 → Provider」的映射，供工具清单反查 Provider 通道。

    以 Spec 的 sources 为准而不是在编译器里再写一份用途常量表：用途与 Provider
    的对应关系本来就是 Spec 声明的，两份映射迟早漂移，到那时工具会挂到错误的
    Provider 通道上，而产物看起来完全正常。

    同一用途被多个 Provider 声明时取 Spec 中靠前的一条：取舍规则必须确定，
    否则同一份配置在不同编译上可能给出不同通道。

    参数:
        sources: Spec 的 context.sources 序列，顺序原样保留。

    返回:
        用途到 provider_id 的映射。
    """

    mapping: dict[str, str] = {}
    for source in sources:
        mapping.setdefault(source.purpose, source.provider)
    return mapping


def _declaration_authority(declaration: Any | None) -> str | None:
    """把声明里的权威性转成可序列化字符串。

    authority 在声明侧是枚举，直接 model_dump 会得到枚举成员而不是取值；
    这里显式取 value，让 Profile 里的 authority 可以直接与其它组件的字符串
    取值比较，不需要运行时再做一次枚举解析。
    """

    authority = _declaration_field(declaration, "authority")
    if authority is None:
        return None
    if isinstance(authority, Enum):
        value = authority.value
        return value if isinstance(value, str) else str(value)
    return authority if isinstance(authority, str) else None


def _materialize_providers(
    sources: Sequence[Any],
    declarations: Mapping[str, Any],
) -> list[ProfileProvider]:
    """按 Provider 维度整理出接入视图。

    一份 Provider 在本场景可能承担多个用途（同一提供方既给口径又给语义），因此
    先按 provider_id 归并用途再逐条生成，而不是照 sources 一条一条来——后者会让
    同一个 Provider 在产物里出现多次、且每一次都只带半个 purposes。

    排序按 provider_id 升序：产物顺序必须只由配置内容决定，与文件书写顺序无关，
    否则同一份配置换个书写顺序就会得到不同字节的产物。

    参数:
        sources: Spec 的 context.sources 序列，用途顺序按声明顺序保留。
        declarations: provider_id 到 Provider 声明的映射。

    返回:
        Provider 接入视图清单。
    """

    purposes_by_provider: dict[str, list[str]] = {}
    for source in sources:
        bucket = purposes_by_provider.setdefault(source.provider, [])
        if source.purpose not in bucket:
            bucket.append(source.purpose)

    providers: list[ProfileProvider] = []
    for provider_id in sorted(purposes_by_provider):
        declaration = declarations.get(provider_id)
        channel, channel_config = _resolve_channel(declaration)
        authority = _declaration_authority(declaration)
        raw_acl_mode = _declaration_field(declaration, "acl_mode")
        acl_mode = raw_acl_mode if isinstance(raw_acl_mode, str) and raw_acl_mode else None
        providers.append(
            ProfileProvider(
                provider_id=provider_id,
                channel=channel,
                channel_config=channel_config,
                purposes=list(purposes_by_provider[provider_id]),
                authority=authority,
                acl_mode=acl_mode,
            )
        )
    return providers


def _debug_fetch_endpoint(providers: Sequence[ProfileProvider]) -> str | None:
    """给出唯一一条调试通道地址。

    只有 channel 为 http 的 Provider 才会出现：其余通道运行时有宿主原生能力可接
    （MCP server、Skill 路径、CLI 命令），把它们的代理地址写进产物等于诱导运行时
    走回「CEP 代取数据」的老路，而那正是需求一要拆掉的链路。

    多个 http 通道时按 provider_id 升序取第一条：字段是单个字符串，必须有确定的
    取舍规则，否则同一份配置在不同编译上可能下发出不同地址。

    参数:
        providers: 已生成的 Provider 接入视图。

    返回:
        调试通道地址（相对路径形态）；没有任何 http 通道时返回 None。
    """

    candidates = sorted(
        item.provider_id for item in providers if item.channel == CHANNEL_HTTP
    )
    if not candidates:
        return None
    return DEBUG_FETCH_PATH_TEMPLATE.format(provider_id=candidates[0])


def _materialize_tools(
    purposes: Sequence[str],
    tool_catalog: ToolCatalog,
    measures: Sequence[dict[str, Any]],
    *,
    purpose_provider: Mapping[str, str] | None = None,
    declarations: Mapping[str, Any] | None = None,
    tool_arguments: Mapping[str, Mapping[str, Any]] | None = None,
) -> list[ProfileTool]:
    """把用途清单解析成已固化口径常量、并带接入通道的工具清单。

    约束的拼装顺序固定为「工具目录基线 → 完整口径清单 → 首条口径摊平三键」：
    基线是工具自身的调用约束（如 require_source_uri、max_results），口径常量是
    场景级事实，后者覆盖前者同名键——同名时以场景声明为准，避免工具目录里一份
    过时的默认版本压过 Spec 的裁决。

    通道的取法固定为「按用途反查 Provider → 取该 Provider 声明的 channel 与
    channel_config」：工具目录只声明能力形态，接入方式属于 Provider 的事实，
    两者分属不同资产，混在一起会让「同一个 Provider 的接入方式」散落在多处。
    取不到 Provider 声明时回落 http（只能经 CEP 代理取数），理由见
    _resolve_channel：回落值描述的是「我们真正知道可用的唯一通路」。

    参数:
        purposes: Spec 的 rendering.tools 用途序列。
        tool_catalog: 已装载的工具目录。
        measures: 已固化的口径常量清单。
        purpose_provider: 用途到 provider_id 的映射；None 表示不反查。
        declarations: provider_id 到 Provider 声明的映射；None 表示未提供。

    返回:
        按工具名升序的工具清单。

    异常:
        CEPError: 工具最终没有任何约束（SPEC_VERSION_INVALID）。
            没有任何工具承担某个用途是合法状态（记忆召回由 Provider 内部完成），
            此时该用途被跳过而不报错。
    """

    tools: dict[str, ProfileTool] = {}
    measure_list = [dict(item) for item in measures]
    provider_by_purpose: Mapping[str, str] = purpose_provider or {}
    provider_declarations: Mapping[str, Any] = declarations or {}

    for purpose in purposes:
        for tool in tool_catalog.by_purpose(purpose):
            if tool.name in tools:
                continue

            constraints: dict[str, Any] = dict(tool.constraints)
            if measure_list:
                constraints[MEASURE_CONSTRAINTS_KEY] = measure_list
                if purpose == MEASURE_PURPOSE:
                    primary = measure_list[0]
                    constraints["measure"] = primary["measure"]
                    constraints["definition_version"] = primary["definition_version"]
                    if primary["valid_from"] is not None:
                        constraints["valid_from"] = primary["valid_from"]

            if not constraints:
                raise CEPError(
                    CEPErrorCode.SPEC_VERSION_INVALID,
                    f"工具 {tool.name}（用途 {purpose}）编译后没有任何约束："
                    "Profile 的每个工具都必须固化场景级常量，"
                    "空的约束等于没固化任何口径。请在 Spec 的 context.measures "
                    "里声明本场景的核心指标",
                    details={
                        "tool": tool.name,
                        "purpose": purpose,
                        "reason": "tool_constraints_empty",
                    },
                )

            provider_id = provider_by_purpose.get(purpose)
            declaration = (
                provider_declarations.get(provider_id) if provider_id is not None else None
            )
            channel, channel_config = _resolve_channel(declaration)

            tools[tool.name] = ProfileTool(
                name=tool.name,
                kind=tool.kind,
                channel=channel,
                channel_config=channel_config,
                description=tool.description,
                constraints=constraints,
                authz=dict(tool.authz),
                # 场景级默认参数来自 Spec 的 rendering.tool_arguments。
                # 取不到时给空字典而不是 None：运行时的合并逻辑不必再判空，
                # 少一处判空就少一处漏判的机会。
                argument_defaults=dict(
                    (tool_arguments or {}).get(tool.name, {})
                ),
            )

    return [tools[name] for name in sorted(tools)]


def _rule_score_upper_bound(rule: IntentRule) -> float:
    """计算一条意图规则在命中全部模式时的得分上界。

    运行时自持执行后用同一套权重给任务打分，Profile 里下发的是这条规则的静态
    上界（覆盖率取满分），用于「本规则最多能给出多少分」的排序与解释。
    权重复用 cep.resolver 的常量而不是另写一份：两份权重迟早会漂移，
    到那时同一条规则在 CEP 与运行时的得分会不一致。

    参数:
        rule: 意图规则。

    返回:
        0 到 1 之间的得分上界，保留四位小数。
    """

    keyword_score = min(len(rule.keywords) * KEYWORD_HIT_WEIGHT, KEYWORD_SCORE_CAP)
    entity_score = min(len(rule.entities) * ENTITY_HIT_WEIGHT, ENTITY_SCORE_CAP)
    priority_score = min(
        max(rule.priority / PRIORITY_SCALE, 0.0),
        PRIORITY_WEIGHT_CAP,
    )
    return round(min(keyword_score + entity_score + priority_score, 1.0), 4)


def _rule_identifier(rule: IntentRule) -> str:
    """按规则内容派生稳定标识。

    用内容摘要而不是「第几条」：在规则文件里插入一条无关规则不应改变其它规则
    的标识，否则运行时侧的命中留痕无法跨配置版本对齐。摘要只覆盖规则的语义
    字段（场景、关键词、实体、优先级），不覆盖文件位置。

    参数:
        rule: 意图规则。

    返回:
        形如 rule_加 16 位十六进制的标识。
    """

    canonical = json.dumps(
        {
            "profile": rule.profile,
            "keywords": list(rule.keywords),
            "entities": list(rule.entities),
            "priority": rule.priority,
        },
        ensure_ascii=False,
        sort_keys=True,
        separators=_COMPACT_SEPARATORS,
    )
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return f"rule_{digest[:16]}"


def _materialize_intent_rules(
    profile_name: str,
    rules: IntentRuleSet | Sequence[IntentRule] | None,
) -> list[ProfileIntentRule]:
    """把意图规则集里属于本场景的 active 规则整理成产物清单。

    只保留 profile 与场景名一致的规则：Profile 是场景级产物，把其它场景的规则
    一起下发会让运行时在本地误判「这条任务属于本场景」。

    参数:
        profile_name: 场景名。
        rules: 意图规则集、规则序列或 None（未提供规则时产物不带规则）。

    返回:
        按得分上界降序、标识升序排列的规则清单。
    """

    if rules is None:
        return []

    declared: Sequence[IntentRule] = (
        rules.rules if isinstance(rules, IntentRuleSet) else tuple(rules)
    )

    materialized: list[ProfileIntentRule] = []
    for rule in declared:
        if not rule.is_active or rule.profile != profile_name:
            continue
        if not rule.keywords and not rule.entities:
            # 没有任何模式的规则永远不命中，下发它只会污染规则清单。
            continue
        materialized.append(
            ProfileIntentRule(
                rule_id=_rule_identifier(rule),
                keywords=list(rule.keywords),
                entities=list(rule.entities),
                score=_rule_score_upper_bound(rule),
                profile=rule.profile,
            )
        )

    materialized.sort(key=lambda item: (-item.score, item.rule_id))
    return materialized


def _compiled_at_now() -> str:
    """返回编译时刻的 ISO 8601 字符串（本地时区，带偏移）。

    用本地时区而不是 UTC：编译产物由人直接阅读，时间戳与值班表、发布单在
    同一时区才便于对账；带偏移的字符串本身不产生歧义。
    """

    return datetime.now().astimezone().isoformat(timespec="seconds")


def compile_profile(
    profile_name: str,
    spec: ContextSpec | LoadedSpec,
    tool_catalog: ToolCatalog,
    measure_catalog: MeasureCatalog,
    *,
    prompt_catalog: PromptCatalog | None = None,
    rules: IntentRuleSet | Sequence[IntentRule] | None = None,
    ttl_seconds: int = DEFAULT_PROFILE_TTL_SECONDS,
    compiled_at: str | None = None,
    provider_declarations: Mapping[str, Any] | DeclarationSource | None = None,
) -> Profile:
    """把一份场景配置确定性地编译成 Profile 产物。

    编译过程不读盘、不取系统时间（compiled_at 可注入）、不调用任何模型：
    输入全部是已装载的内存快照，输出只由输入决定。

    参数:
        profile_name: 场景名，必须与 Spec 的 metadata.name 一致。
        spec: 已通过校验的 ContextSpec，或装载结果 LoadedSpec。
        tool_catalog: 已装载的工具目录，提供工具名到工具定义的映射。
        measure_catalog: 已装载的度量目录，用于把口径声明解析成版本常量。
        prompt_catalog: 已装载的提示词目录。稳定段与轮次段的正文只能来自这里，
            因此它是必需项；以关键字参数传入是为了让「四参数调用」在缺少正文
            时立刻失败，而不是生成一份没有正文的产物。
        rules: 意图规则集或规则序列；None 表示本场景不下发本地解析规则。
        ttl_seconds: 产物有效期（秒），缺省 300，上限 900；超出按上限截断。
        compiled_at: 编译时刻；None 取当前时间。注入固定值即可做快照比对，
            它不参与 spec_hash，因此不影响确定性。
        provider_declarations: Provider 注册声明，允许传
            ProviderDeclarationRegistry 或 provider_id 到声明的映射。
            它提供每个 Provider 的接入通道（channel）与接入参数（channel_config），
            编译器据此把「怎么接」下发进 tools[] 与 providers[]。
            不传时全部按缺省通道回落，产物与改造前完全一致——这是新增参数，
            旧调用方不需要改。

    返回:
        已通过 pydantic 校验的 Profile 产物。

    异常:
        CEPError: 场景名与 Spec 不一致、口径无法解析、稳定段缺正文
            （SPEC_VERSION_INVALID 或 CRITICAL_CONTEXT_MISSING）。
        ValueError: ttl_seconds 超出取值范围（由模型校验器抛出）。
    """

    context_spec = _as_context_spec(spec)
    declared_name = context_spec.metadata.name
    if profile_name != declared_name:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"编译场景名与 Spec 不一致：请求 {profile_name}，"
            f"Spec 声明的场景为 {declared_name}。"
            "产物名与内容不一致时，运行时会按名字缓存一份其实属于别的场景的配置",
            details={
                "profile_name": profile_name,
                "spec_name": declared_name,
                "reason": "profile_name_mismatch",
            },
        )

    resolved_prompt_catalog = _require_prompt_catalog(prompt_catalog)
    body = context_spec.spec
    context = body.context
    rendering = body.rendering

    # 声明映射只解析一次：注册表的 declarations 属性每次访问都会排序并复制，
    # 在逐工具反查通道时反复调用会把一次编译变成几十次复制。
    declarations = _declaration_mapping(provider_declarations)

    measures = _materialize_measures(context.measures, measure_catalog)
    stable_sections = _materialize_stable_sections(
        list(rendering.stable),
        resolved_prompt_catalog,
    )
    turn_template = _materialize_turn_template(
        list(rendering.turn),
        resolved_prompt_catalog,
    )
    providers = _materialize_providers(list(context.sources), declarations)
    tools = _materialize_tools(
        list(rendering.tools),
        tool_catalog,
        measures,
        purpose_provider=_purpose_provider_map(list(context.sources)),
        declarations=declarations,
        tool_arguments=rendering.tool_arguments,
    )
    intent_rules = _materialize_intent_rules(profile_name, rules)

    return Profile(
        profile_name=profile_name,
        spec_version=context_spec.metadata.version,
        # 摘要取 Spec 的规范化内容，与编译时刻无关；ETag 与变更检测都以它为准。
        spec_hash=context_spec.content_hash(),
        compiled_at=compiled_at if compiled_at is not None else _compiled_at_now(),
        ttl_seconds=max(1, min(int(ttl_seconds), MAX_PROFILE_TTL_SECONDS)),
        stable_sections=stable_sections,
        tools=tools,
        providers=providers,
        budget=ProfileBudget(
            max_input=context.budget.max_input,
            output_reserve=context.budget.output_reserve,
            degrade_order=list(context.budget.degrade_order),
        ),
        policy=context.policy.model_dump(mode="json"),
        intent_rules=intent_rules,
        turn_template=turn_template,
        fail_closed=ProfileFailClosed(
            on_critical_missing=(
                context.policy.criticality_on_missing == ON_CRITICAL_MISSING_FAIL_CLOSED
            ),
            # 口径冲突当前固定 Fail Closed：冲突时继续分析，结论会建立在两套
            # 互相矛盾的定义之上。改成 record_and_continue 需要业务侧显式裁决。
            on_measure_conflict=ON_MEASURE_CONFLICT_FAIL_CLOSED,
        ),
        debug_fetch_endpoint=_debug_fetch_endpoint(providers),
    )

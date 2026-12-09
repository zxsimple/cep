"""CEP Profile 编译包（cep.profile）：把场景配置编译成可下发的执行说明。

背景（P1 与 P2）：
    改造前运行时每一轮都要向 CEP 发 /v1/context/resolve，取数一律经
    /v1/tools/invoke 代理，运行时与平台强耦合。本包把场景配置一次性编译成
    Profile 下发给运行时，由运行时自持执行——本地解析意图、本地渲染轮次段、
    按已固化的口径常量直连 Provider 取数。

本包只暴露两类入口，调用方统一从本包导入：

    - 产物模型（models）：Profile 及其全部子结构，即 GET /v1/profiles/{name}
      的响应体与 cep compile 写出的文件内容；
    - 编译器与凭证（compiler）：compile_profile 把配置确定性地编译成产物，
      issue_capability_token 与 verify_capability_token 负责直连取数时的
      能力凭证签发与验签。

三条与其他包共享的工程约定：
    1. 确定性：编译不读盘、不取当前时间（可注入）、不调用模型，同一份配置
       编译两次除 compiled_at 外逐字节一致；
    2. 口径固化：Spec 的 context.measures 必须写进 tools[].constraints，
       运行时不需要回查场景，多轮对话里不含指标名的句子也拿得到版本；
    3. Fail Closed 外显：关键事实缺失与口径冲突时的动作由产物显式声明，
       不让每个运行时各自取默认值。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from .compiler import (
    DEFAULT_TOKEN_TTL_SECONDS,
    DEV_SECRET_WARNING,
    DEV_TOKEN_SECRET,
    MAX_TOKEN_TTL_SECONDS,
    MEASURE_PURPOSE,
    TOKEN_SECRET_ENV,
    TURN_SECTION,
    CapabilityClaims,
    CapabilityTokenError,
    compile_profile,
    issue_capability_token,
    resolve_token_secret,
    verify_capability_token,
)
from .models import (
    DEFAULT_PROFILE_TTL_SECONDS,
    MAX_PROFILE_TTL_SECONDS,
    MEASURE_CONSTRAINTS_KEY,
    ON_CRITICAL_MISSING_FAIL_CLOSED,
    ON_MEASURE_CONFLICT_FAIL_CLOSED,
    ON_MEASURE_CONFLICT_POLICIES,
    PROFILE_SCHEMA_VERSION,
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
    # 产物模型
    "Profile",
    "StableSection",
    "ProfileTool",
    "ProfileProvider",
    "ProfileBudget",
    "ProfileIntentRule",
    "ProfileTurnTemplate",
    "ProfileFailClosed",
    "PROFILE_SCHEMA_VERSION",
    "DEFAULT_PROFILE_TTL_SECONDS",
    "MAX_PROFILE_TTL_SECONDS",
    "MEASURE_CONSTRAINTS_KEY",
    "ON_MEASURE_CONFLICT_POLICIES",
    "ON_MEASURE_CONFLICT_FAIL_CLOSED",
    "ON_CRITICAL_MISSING_FAIL_CLOSED",
    # 编译器与凭证
    "compile_profile",
    "CapabilityClaims",
    "CapabilityTokenError",
    "issue_capability_token",
    "verify_capability_token",
    "resolve_token_secret",
    "TOKEN_SECRET_ENV",
    "DEV_TOKEN_SECRET",
    "DEV_SECRET_WARNING",
    "MAX_TOKEN_TTL_SECONDS",
    "DEFAULT_TOKEN_TTL_SECONDS",
    "MEASURE_PURPOSE",
    "TURN_SECTION",
]

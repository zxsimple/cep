"""CEP 的 Provider 层（cep.provider）：统一 Fragment 契约与三个提供方实现。

本包是「能力供给模式」的后端：Agent 主模型在阶段 7 自主调用只读工具
（query_metric / query_ontology / search_kb）后，经 MCP Facade 再次鉴权，
由对应 Provider 真正执行取数，返回带来源元数据的 Fragment。对外一律从本包
导入，不要依赖子模块路径：

    from cep.provider import ProviderRegistry, Fragment

三条与其他包共享的工程约定：
    1. 不自算 token（V3.2 3.4 节原则 7）：Fragment 不设任何 token 字段，
       装载前显式拦截带 token 的键名（约束 C1）；
    2. 产出不进入 ContextBundle.turn（原则 6）：Fragment 只能作为工具调用
       结果出现，本包只依赖 cep.core，不依赖 cep.builder，也没有任何把
       Fragment 转成 BundleSection 的入口（约束 C2）；
    3. 标识由确定性规则产生（约束 C4）：新记录用 new_ulid，其余标识由调用方
       注入，Provider 内部不做任何随机命名。

MVP 阶段不接真实后端，三个 Provider 都从 config/fixtures 下的脱敏快照取数，
做到「配置即代码」：夹具非法时装载阶段就报错，而不是等 Agent 调工具时才失败。

config/providers 下的注册声明由 ProviderDeclarationRegistry 装载：它校验
「如何访问」这层声明，其中 direct_endpoint 与 auth_mode 是可选的直连信息，
供运行时把场景配置编译成 Profile 后自持执行；留空表示不支持直连，
运行时回落到经 CEP 代理取数。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from .base import (
    DEFAULT_CONTENT_REF,
    FIXTURE_API_VERSION,
    FIXTURE_KIND,
    FIXTURE_SUFFIXES,
    PROVIDER_DOCUMENT_KEYS,
    FixtureProvider,
    Provider,
)
from .declaration import (
    AUTH_MODES,
    DEFAULT_AUTH_MODE,
    DIRECT_ENDPOINT_SCHEMES,
    PROVIDERS_DIRNAME,
    ProviderContract,
    ProviderDeclaration,
    ProviderDeclarationRegistry,
    ProviderHealth,
)
from .errors import ProviderError
from .metric import MetricProvider
from .models import (
    FORBIDDEN_TOKEN_FIELD_HINTS,
    INSTRUCTION_CHANNEL_EVIDENCE,
    Fragment,
    ProviderRequest,
    ProviderResult,
)
from .ontology import OntologyProvider
from .rag import DEFAULT_MAX_RESULTS, RagProvider
from .registry import (
    FIXTURES_DIRNAME,
    PROVIDER_CLASSES,
    PROVIDER_REGISTRY_ID,
    ProviderRegistry,
)

__all__ = [
    # 异常
    "ProviderError",
    # 数据契约
    "Fragment",
    "ProviderRequest",
    "ProviderResult",
    # 契约与基类
    "Provider",
    "FixtureProvider",
    # 三个实现
    "MetricProvider",
    "OntologyProvider",
    "RagProvider",
    # 注册表
    "ProviderRegistry",
    # 注册声明（config/providers）
    "ProviderDeclaration",
    "ProviderDeclarationRegistry",
    "ProviderHealth",
    "ProviderContract",
    "AUTH_MODES",
    "DEFAULT_AUTH_MODE",
    "DIRECT_ENDPOINT_SCHEMES",
    "PROVIDERS_DIRNAME",
    # 常量与约束
    "INSTRUCTION_CHANNEL_EVIDENCE",
    "FORBIDDEN_TOKEN_FIELD_HINTS",
    "FIXTURE_API_VERSION",
    "FIXTURE_KIND",
    "FIXTURE_SUFFIXES",
    "PROVIDER_DOCUMENT_KEYS",
    "DEFAULT_CONTENT_REF",
    "DEFAULT_MAX_RESULTS",
    "FIXTURES_DIRNAME",
    "PROVIDER_REGISTRY_ID",
    "PROVIDER_CLASSES",
]

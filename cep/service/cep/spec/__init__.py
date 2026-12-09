"""CEP 上下文规格（Context Spec）包。

对外暴露三层能力，调用方一律从本包导入，不要依赖子模块路径：

    - 模型层（models）：ContextSpec 及其子模型，把 V3.2 的 V1 至 V8 规则固化为
      pydantic 校验，非法 Spec 在模型装载阶段即报错。
    - 装载层（loader）：读取 YAML、调用模型校验、封装为带路径与内容摘要的
      LoadedSpec，并把校验失败翻译成可定位的中文错误。
    - 注册表层（registry）：启动加载全部 Spec 快照，按场景名与版本号索引，
      并约束 Engine 只能加载 published 版本。

依赖方向固定为 registry → loader → models，不存在反向依赖。
"""

from __future__ import annotations

from .loader import (
    CONFIG_API_VERSION,
    CONFIG_KIND,
    CONFIG_REQUIRED_FIELDS,
    PROFILE_FILENAMES,
    SPEC_SUFFIXES,
    LoadedSpec,
    LoadError,
    load_config,
    load_spec_dir,
    load_spec_file,
    version_key,
)
from .models import (
    Budget,
    ContextSection,
    ContextSpec,
    MemoryPolicy,
    OnDemand,
    Policy,
    Rendering,
    SourceDecl,
    SpecBody,
    SpecMetadata,
)
from .registry import SpecRegistry

__all__ = [
    # models
    "ContextSpec",
    "SpecMetadata",
    "SpecBody",
    "Rendering",
    "ContextSection",
    "SourceDecl",
    "Budget",
    "Policy",
    "MemoryPolicy",
    "OnDemand",
    # loader
    "LoadError",
    "LoadedSpec",
    "load_spec_file",
    "load_spec_dir",
    "load_config",
    "version_key",
    "SPEC_SUFFIXES",
    "PROFILE_FILENAMES",
    "CONFIG_REQUIRED_FIELDS",
    "CONFIG_API_VERSION",
    "CONFIG_KIND",
    # registry
    "SpecRegistry",
]

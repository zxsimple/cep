"""CEP 目录加载层（cep.catalog）：工具目录、度量目录与提示词目录。

本包把三类「配置即代码」的元数据统一成同一种装载契约，对外一律从本包导入，
不要依赖子模块路径：

    - 工具目录（tools）：把 Spec 的 sources[].purpose 映射成具体工具名，
      供阶段 4 能力供给与阶段 5 组装使用。
    - 度量目录（measures）：权威指标口径定义，供阶段 3 路由与阶段 5 组装使用；
      解析为纯函数式的别名子串匹配，绝不调用模型。
    - 提示词目录（prompts）：Spec 的 rendering.stable 段引用的具体文案，
      每段带可追溯出处。

三者共享同一套工程约定：
    1. 构造不做文件 IO，load_all 时先构建完整新索引再原子替换引用，
       任何一处失败都不会留下「装载了一半」的可用状态（与 SpecRegistry 一致）。
    2. 读取方法在未装载时自动补一次装载，避免调用方拿到空快照后误判为不存在。
    3. 全部失败统一抛 CatalogError，并带上文件路径与可操作的中文修正提示。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from ._load import CATALOG_API_VERSION, CATALOG_SUFFIXES
from .errors import CatalogError
from .measures import (
    MEASURE_AUTHORITIES,
    MEASURE_CATALOG_KIND,
    MEASURE_STATUS_ACTIVE,
    MEASURE_STATUS_SUPERSEDED,
    MEASURE_STATUSES,
    MeasureCatalog,
    MeasureDef,
    MeasureVersion,
)
from .prompts import PROMPT_CATALOG_KIND, PromptCatalog, PromptSection
from .tools import TOOL_CATALOG_KIND, TOOL_KINDS, TOOL_PURPOSES, ToolCatalog, ToolDef

__all__ = [
    # 公共异常与常量
    "CatalogError",
    "CATALOG_API_VERSION",
    "CATALOG_SUFFIXES",
    # 工具目录
    "ToolDef",
    "ToolCatalog",
    "TOOL_CATALOG_KIND",
    "TOOL_KINDS",
    "TOOL_PURPOSES",
    # 度量目录
    "MeasureVersion",
    "MeasureDef",
    "MeasureCatalog",
    "MEASURE_CATALOG_KIND",
    "MEASURE_STATUSES",
    "MEASURE_STATUS_ACTIVE",
    "MEASURE_STATUS_SUPERSEDED",
    "MEASURE_AUTHORITIES",
    # 提示词目录
    "PromptSection",
    "PromptCatalog",
    "PROMPT_CATALOG_KIND",
]

"""CEP 工具目录：把 Spec 的 sources[].purpose 映射成 Agent 可调用的工具。

背景（V3.2 能力供给模式）：
    Spec 只声明「需要什么用途的能力」（purpose），不声明工具实现；阶段 4 能力
    供给与阶段 5 组装需要把 purpose 换成具体工具名再下发给 Agent。本模块就是
    这张映射表的装载与查询入口，属于「配置即代码」的一部分，不做任何模型推断。

映射规则：
    1. purpose 是唯一映射键，取值必须来自 Spec.sources[].purpose。
    2. 一个 purpose 允许对应多个工具（by_purpose 返回全部），但能力供给只
       需要确定性的代表入口，purpose_map 取名字升序的第一个。
    3. 允许某个 purpose 没有工具：openviking 的 relevant_memory 只读召回由
       Provider 在组装阶段内部完成，不把记忆检索能力暴露给 Agent 自行调用，
       因此 by_purpose 返回空列表是合法结果而不是配置缺失。

工具通道只读：
    本目录声明的工具一律为只读（authz.readonly 为 true 或省略）。声明
    readonly: false 会直接报错，避免写操作能力在配置层被悄悄引入。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, ClassVar, Final

from pydantic import BaseModel, ConfigDict, Field, ValidationInfo, field_validator

from ._load import TOOL_CATALOG_KIND, CatalogDocument, iter_yaml_files, load_document
from .errors import CatalogError

__all__ = [
    "TOOL_CATALOG_KIND",
    "TOOL_KINDS",
    "TOOL_PURPOSES",
    "ToolDef",
    "ToolCatalog",
]

#: 支持的工具通道类型。当前只有 MCP：平台不直连业务系统，一律经 MCP 只读通道。
TOOL_KINDS: Final[frozenset[str]] = frozenset({"mcp"})

#: Spec.sources[].purpose 的四个取值，作为映射键的参考集合。
#:
#: 这里不做强制校验：purpose 的合法取值由 Spec 侧定义，本目录只负责建立映射。
#: 把词表硬编码成允许列表会让新增用途必须改代码，违背配置即代码的初衷；
#: 反向的「Spec 声明了用途却查不到工具」由组装阶段按 purpose_map 做缺失检查。
TOOL_PURPOSES: Final[tuple[str, ...]] = (
    "metric_definitions",
    "business_semantics",
    "historical_cases_and_sop",
    "relevant_memory",
)


class ToolDef(BaseModel):
    """单个工具的定义。

    属性:
        name: 工具名，即 Agent 侧看到的可调用名称，目录内必须唯一。
        kind: 工具通道类型，当前固定为 mcp。
        purpose: 该工具承担的用途，取值对应 Spec.sources[].purpose。
        description: 面向使用者的中文说明，会作为工具描述下发给 Agent。
        authz: 鉴权声明（scope 与 readonly），只读通道的约束在此体现。
        constraints: 调用约束（例如 max_results、require_source_uri），
            由能力供给层在调用前校验。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(description="工具名，目录内必须唯一")
    kind: str = Field(default="mcp", description="工具通道类型，当前固定为 mcp")
    purpose: str = Field(description="承担的用途，对应 Spec.sources[].purpose")
    description: str = Field(description="面向使用者的中文说明")
    authz: dict[str, Any] = Field(
        default_factory=dict,
        description="鉴权声明，含 scope 与 readonly 两项",
    )
    constraints: dict[str, Any] = Field(
        default_factory=dict,
        description="调用约束，如 max_results 与 require_source_uri",
    )

    @field_validator("name", "purpose")
    @classmethod
    def _check_identifier(cls, value: str, info: ValidationInfo) -> str:
        """名字与用途都必须是非空标识符，禁止空白字符。

        映射键带空白会导致比对永远不命中（例如 purpose 写成 metric definitions），
        而配置看起来完全正常，属于最难排查的一类静默失效。
        """

        field_name = info.field_name
        if not value:
            raise ValueError(
                f"{field_name} 不能为空：该字段是工具目录的检索键，"
                "留空会让能力供给查不到任何工具"
            )
        if any(character.isspace() for character in value):
            raise ValueError(
                f"{field_name} 不允许包含空白字符，当前值：{value!r}："
                "映射键必须与 Spec.sources[].purpose 逐字符一致，"
                "带空白会导致比对永远不命中"
            )
        return value

    @field_validator("description")
    @classmethod
    def _check_description(cls, value: str) -> str:
        """工具描述不能为空：它会直接作为工具说明下发给 Agent。"""

        if not value:
            raise ValueError(
                "description 不能为空：工具描述会作为工具说明下发给 Agent，"
                "缺少描述会让模型无法判断该工具是否适用"
            )
        return value

    @field_validator("kind")
    @classmethod
    def _check_kind(cls, value: str) -> str:
        """工具通道类型必须在支持列表内。"""

        if value not in TOOL_KINDS:
            raise ValueError(
                f"kind 必须为 {'、'.join(sorted(TOOL_KINDS))}，当前值：{value}："
                "平台只经 MCP 只读通道供给能力，其它通道无法接入鉴权与审计"
            )
        return value

    @field_validator("authz")
    @classmethod
    def _check_authz(cls, value: dict[str, Any]) -> dict[str, Any]:
        """鉴权声明必须满足只读约束。

        只允许省略 readonly（表示沿用通道默认的只读语义），一旦显式声明为
        false 就报错：写操作能力不得通过配置层被引入。
        """

        readonly = value.get("readonly")
        if readonly is not None and readonly is not True:
            raise ValueError(
                f"authz.readonly 只能为 true 或省略，当前值：{readonly!r}："
                "工具通道固定为只读（mcp_profile 为 read_only），"
                "任何写操作能力都不得通过目录配置引入"
            )

        scope = value.get("scope")
        if scope is not None and (not isinstance(scope, str) or not scope.strip()):
            raise ValueError(
                f"authz.scope 必须是非空字符串，当前值：{scope!r}："
                "取数必须按范围鉴权，范围缺失会让工具退化为免鉴权调用"
            )

        return value


class ToolCatalogDocument(CatalogDocument):
    """工具目录文件的文档结构（apiVersion / kind / tools）。"""

    _expected_kind: ClassVar[str] = TOOL_CATALOG_KIND

    kind: str = Field(default=TOOL_CATALOG_KIND, description="资源类型，固定为 ToolCatalog")
    tools: list[ToolDef] = Field(
        default_factory=list,
        description="工具定义列表，name 在整份目录内唯一",
    )


class ToolCatalog:
    """按工具名索引全部工具定义的只读目录。

    装载语义与 SpecRegistry 一致：构造不做文件 IO，load_all 时先在局部变量里
    构建完整新索引，校验全部通过后再一次性替换引用（原子指针替换）。任何一处
    失败都不会留下「装载了一半」的可用状态，旧快照继续可用。
    """

    def __init__(self, root: Path) -> None:
        """记录工具目录根路径，初始为空快照。

        参数:
            root: 工具目录，例如 config/tools，其下递归扫描全部 YAML 文件。
        """

        self._root: Path = Path(root)
        # 工具名 → 工具定义。整体替换，绝不原地修改。
        self._tools: dict[str, ToolDef] = {}
        self._loaded: bool = False

    # -- 只读属性 ---------------------------------------------------------

    @property
    def tools_root(self) -> Path:
        """工具目录根路径。"""

        return self._root

    @property
    def is_loaded(self) -> bool:
        """是否已完成过一次成功装载。"""

        return self._loaded

    # -- 装载 -------------------------------------------------------------

    def load_all(self) -> None:
        """扫描并校验目录下全部工具文件后发布新快照。

        异常:
            CatalogError: 目录不存在、任一文件非法，或工具名在目录内重复。
        """

        new_tools: dict[str, ToolDef] = {}
        # 工具名 → 来源文件，仅用于重复声明的报错定位。
        origins: dict[str, Path] = {}

        for path in iter_yaml_files(self._root, label="工具目录"):
            document = load_document(
                path,
                ToolCatalogDocument,
                label="工具目录文件",
            )

            for tool in document.tools:
                existing = origins.get(tool.name)
                if existing is not None:
                    # 同名工具无法判断以哪一份为准，必须报错而不是后者覆盖前者：
                    # 覆盖会让实际生效的鉴权范围与评审时看到的内容不一致。
                    raise CatalogError(
                        f"工具名重复：{tool.name} 同时存在于 {existing} 与 {path}。"
                        "同一工具只能有一个定义文件，"
                        "否则实际生效的用途与鉴权范围会随文件遍历顺序变化",
                        path=path,
                    )
                new_tools[tool.name] = tool
                origins[tool.name] = path

        # 原子指针替换：先完整构建新索引，再一次性替换引用。
        self._tools = new_tools
        self._loaded = True

    def reload(self) -> None:
        """重新装载全部工具定义，语义等同 load_all。"""

        self.load_all()

    # -- 查询 -------------------------------------------------------------

    def get(self, name: str) -> ToolDef:
        """按工具名取定义。

        参数:
            name: 工具名（YAML 中的 tools[].name）。

        返回:
            对应的工具定义。

        异常:
            CatalogError: 工具名不存在。
        """

        self._ensure_loaded()

        tool = self._tools.get(name)
        if tool is None:
            raise CatalogError(
                f"未找到工具 {name}：当前可用工具为 "
                f"{'、'.join(self.names()) or '（无）'}。"
                f"工具定义来自 {self._root} 下的全部 YAML 文件，"
                "请确认该工具已登记且 name 与配置完全一致",
                path=self._root,
            )
        return tool

    def by_purpose(self, purpose: str) -> list[ToolDef]:
        """按用途取工具，返回全部候选（可能为空）。

        空列表是合法结果：并非每个 purpose 都需要暴露工具，例如
        relevant_memory 的记忆召回由 Provider 内部完成，不提供 Agent 可调用入口。

        参数:
            purpose: 用途标识，对应 Spec.sources[].purpose。

        返回:
            该用途下的工具定义列表，按工具名升序；无匹配时为空列表。
        """

        self._ensure_loaded()
        return [
            self._tools[name]
            for name in self.names()
            if self._tools[name].purpose == purpose
        ]

    def names(self) -> list[str]:
        """列出全部工具名，按字典序升序。"""

        self._ensure_loaded()
        return sorted(self._tools)

    def purpose_map(self) -> dict[str, str]:
        """返回「用途 → 首个工具名」的映射，供阶段 4 能力供给直接查表。

        同一用途存在多个工具时取名字升序的第一个作为代表入口；需要全部候选
        请改用 by_purpose。没有任何工具承担的用途不会出现在映射里，
        调用方据此即可判定该来源不需要下发工具。
        """

        self._ensure_loaded()
        mapping: dict[str, str] = {}
        for name in self.names():
            # setdefault 保证「首个」由名字升序决定，与文件遍历顺序无关。
            mapping.setdefault(self._tools[name].purpose, name)
        return mapping

    # -- 内部工具 ---------------------------------------------------------

    def _ensure_loaded(self) -> None:
        """未装载时补一次装载，避免读取方拿到空快照后误判为工具不存在。"""

        if not self._loaded:
            self.load_all()

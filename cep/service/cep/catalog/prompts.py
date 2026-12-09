"""CEP 提示词目录：Spec 稳定段引用的具体文案装载与查询。

背景：
    Spec 的 rendering.stable 只声明「有哪些稳定段」（例如 role_and_constraints、
    task_context），具体文案属于内容资产。把文案与结构分开的好处是：
    结构评审（有哪些段、顺序如何）与文案评审（措辞是否合规）可以由不同角色
    分别进行，文案也能被多个场景复用而不复制。

溯源要求：
    每个段落必须能说明出处（source），组装时随段落一起写入 Manifest，
    保证「这段提示词从哪来」可审计。来源缺失不会被自动补默认值——
    默认值会让未评审的文案混入生产上下文，且事后无法分辨。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path
from typing import ClassVar

from pydantic import BaseModel, ConfigDict, Field, field_validator

from ._load import (
    PROMPT_CATALOG_KIND,
    CatalogDocument,
    iter_yaml_files,
    load_document,
)
from .errors import CatalogError

__all__ = [
    "PROMPT_CATALOG_KIND",
    "PromptSection",
    "PromptCatalog",
]


class PromptSection(BaseModel):
    """单个提示词段落。

    属性:
        content: 段落正文，原样保留（含换行与缩进），不做空白裁剪：
            提示词的首尾空白与换行会影响模型对段边界的判断。
        source: 段落的可追溯出处，约定形如 prompt://cep/stable/段名；
            为空表示该段尚无固定出处。
    """

    model_config = ConfigDict(extra="forbid")

    content: str = Field(description="段落正文，原样保留")
    source: str | None = Field(
        default=None,
        description="可追溯出处，约定形如 prompt://cep/stable/段名",
    )

    @field_validator("content")
    @classmethod
    def _check_content(cls, value: str) -> str:
        """段落正文不能是空白。

        这里只拦「全是空白」的情况，不做 strip：正文的首尾空白与换行是内容
        的一部分，裁剪会让段边界与评审时看到的版本不一致。
        """

        if not value.strip():
            raise ValueError(
                "content 不能为空或全是空白：提示词段落会直接进入上下文，"
                "空段落会占用段位却不提供任何约束"
            )
        return value

    @field_validator("source")
    @classmethod
    def _check_source(cls, value: str | None) -> str | None:
        """出处声明不能是空白字符串。

        写成空串等价于「声明了出处却没有内容」，会让溯源校验误判为已登记。
        """

        if value is None:
            return None
        if not value.strip():
            raise ValueError(
                "source 不能是空白字符串：要么写明可追溯出处（形如 "
                "prompt://cep/stable/段名），要么省略该字段表示暂无固定出处"
            )
        return value.strip()


class PromptCatalogDocument(CatalogDocument):
    """提示词目录文件的文档结构（apiVersion / kind / sections）。"""

    _expected_kind: ClassVar[str] = PROMPT_CATALOG_KIND

    kind: str = Field(
        default=PROMPT_CATALOG_KIND,
        description="资源类型，固定为 PromptCatalog",
    )
    sections: dict[str, PromptSection] = Field(
        default_factory=dict,
        description="段名到段落内容的映射，段名在整份目录内唯一",
    )


class PromptCatalog:
    """按段名索引全部提示词段落的只读目录。

    装载语义与 SpecRegistry 一致：构造不做文件 IO，load_all 时先构建完整新索引，
    全部通过后再原子替换引用。任何一处失败都不会留下「装载了一半」的可用状态。
    """

    def __init__(self, root: Path) -> None:
        """记录提示词目录根路径，初始为空快照。

        参数:
            root: 提示词目录，例如 config/prompts，其下递归扫描全部 YAML 文件。
        """

        self._root: Path = Path(root)
        # 段名 → 段落内容。整体替换，绝不原地修改。
        self._sections: dict[str, PromptSection] = {}
        self._loaded: bool = False

    # -- 只读属性 ---------------------------------------------------------

    @property
    def prompts_root(self) -> Path:
        """提示词目录根路径。"""

        return self._root

    @property
    def is_loaded(self) -> bool:
        """是否已完成过一次成功装载。"""

        return self._loaded

    # -- 装载 -------------------------------------------------------------

    def load_all(self) -> None:
        """扫描并校验目录下全部提示词文件后发布新快照。

        异常:
            CatalogError: 目录不存在、任一文件非法，或段名在目录内重复。
        """

        new_sections: dict[str, PromptSection] = {}
        # 段名 → 来源文件，仅用于重复声明的报错定位。
        origins: dict[str, Path] = {}

        for path in iter_yaml_files(self._root, label="提示词目录"):
            document = load_document(
                path,
                PromptCatalogDocument,
                label="提示词目录文件",
            )

            for section, payload in document.sections.items():
                existing = origins.get(section)
                if existing is not None:
                    # 同名段落无法判断以哪一份为准，必须报错而不是后者覆盖前者：
                    # 覆盖会让实际生效的文案与评审时看到的版本不一致。
                    raise CatalogError(
                        f"提示词段名重复：{section} 同时存在于 {existing} 与 {path}。"
                        "同一段名只能有一个定义文件，"
                        "否则实际生效的文案会随文件遍历顺序变化",
                        path=path,
                    )
                if not section or any(character.isspace() for character in section):
                    raise CatalogError(
                        f"提示词段名非法：{section!r}（{path}）。"
                        "段名必须是非空且不含空白的标识符，"
                        "因为它要与 Spec.rendering.stable 中的条目逐字符比对",
                        path=path,
                    )
                new_sections[section] = payload
                origins[section] = path

        # 原子指针替换：先完整构建新索引，再一次性替换引用。
        self._sections = new_sections
        self._loaded = True

    def reload(self) -> None:
        """重新装载全部提示词段落，语义等同 load_all。"""

        self.load_all()

    # -- 查询 -------------------------------------------------------------

    def get(self, section: str) -> PromptSection:
        """按段名取段落内容。

        参数:
            section: 段名，对应 Spec.rendering.stable 中的条目。

        返回:
            对应的段落。

        异常:
            CatalogError: 段名不存在。
        """

        self._ensure_loaded()

        payload = self._sections.get(section)
        if payload is None:
            raise CatalogError(
                f"未找到提示词段 {section}：当前可用段为 "
                f"{'、'.join(self.names()) or '（无）'}。"
                f"提示词定义来自 {self._root} 下的全部 YAML 文件，"
                "请确认该段已登记且段名与 Spec.rendering.stable 完全一致",
                path=self._root,
            )
        return payload

    def has(self, section: str) -> bool:
        """判断段名是否存在（不抛异常的探测入口）。

        参数:
            section: 段名。

        返回:
            存在返回 True，否则 False。
        """

        self._ensure_loaded()
        return section in self._sections

    def names(self) -> list[str]:
        """列出全部段名，按字典序升序。"""

        self._ensure_loaded()
        return sorted(self._sections)

    # -- 内部工具 ---------------------------------------------------------

    def _ensure_loaded(self) -> None:
        """未装载时补一次装载，避免读取方拿到空快照后误判为段不存在。"""

        if not self._loaded:
            self.load_all()

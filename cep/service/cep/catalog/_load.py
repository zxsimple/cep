"""CEP 目录加载层的 YAML 读取、文档头校验与错误翻译公共实现。

三个目录（工具目录、度量目录、提示词目录）的文件结构不同，但装载流程完全一致：
扫描根目录下的全部 YAML 文件、safe_load 成映射、交给 pydantic 模型校验、
把失败翻译成带文件路径的中文 CatalogError。若三处各写一遍，很容易在
「扫描后缀」「跳过什么文件」「报错里带不带路径」这些细节上漂移，
最终表现为同一类配置错误在不同目录下提示不一致，因此把流程收敛到本模块。

本模块为包内实现细节（模块名以下划线开头），调用方一律从 cep.catalog 导入
ToolCatalog / MeasureCatalog / PromptCatalog，不要依赖这里的具体函数。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, ClassVar, Final, TypeVar

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from .errors import CatalogError

__all__ = [
    "CATALOG_API_VERSION",
    "CATALOG_SUFFIXES",
    "CatalogDocument",
    "format_validation_lines",
    "iter_yaml_files",
    "load_document",
    "read_yaml_mapping",
]

#: 被识别为目录配置的文件后缀（大小写不敏感）。
CATALOG_SUFFIXES: Final[tuple[str, ...]] = (".yaml", ".yml")

#: 全部目录配置共用的 apiVersion 取值。
#: 与 Spec 的 cep/v3 同源：目录是同一套配置体系的组成部分，版本号必须一致，
#: 否则无法判断某份目录文件是否适用于当前解析规则。
CATALOG_API_VERSION: Final[str] = "cep/v3"

#: load_document 的返回类型变量，用于让调用方拿到具体的模型类型。
_ModelT = TypeVar("_ModelT", bound=BaseModel)

#: 各类目录文件的 kind 取值，由各目录模块在文档头校验时使用。
TOOL_CATALOG_KIND: Final[str] = "ToolCatalog"
MEASURE_CATALOG_KIND: Final[str] = "MeasureCatalog"
PROMPT_CATALOG_KIND: Final[str] = "PromptCatalog"


class CatalogDocument(BaseModel):
    """所有目录文件共有的文档头（apiVersion 与 kind）。

    子类只需追加自己的主体字段（tools / measures / sections）。把文档头放在
    基类里统一校验，可以保证「kind 写错」在任何目录下都得到同一种中文报错，
    而不是各目录各写一套提示。

    给 apiVersion 与 kind 默认值是为了支持程序内构造；配置里显式写出错误
    取值仍会报错，不会被默认值悄悄兜住。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    #: 子类必须覆盖的期望 kind。用 ClassVar 声明，pydantic 不会把它当作字段。
    _expected_kind: ClassVar[str] = ""

    apiVersion: str = Field(
        default=CATALOG_API_VERSION,
        description="配置版本标识，固定为 cep/v3",
    )
    kind: str = Field(default="", description="目录资源类型，由具体目录固定")

    @field_validator("apiVersion")
    @classmethod
    def _check_api_version(cls, value: str) -> str:
        """apiVersion 必须恒等于 cep/v3。"""

        if value != CATALOG_API_VERSION:
            raise ValueError(
                f"apiVersion 必须为 {CATALOG_API_VERSION}，当前值：{value}："
                "目录文件的字段语义以 cep/v3 为契约基准，旧版本的字段含义不同，"
                "混用会导致目录内容被错误解析"
            )
        return value

    @field_validator("kind")
    @classmethod
    def _check_kind(cls, value: str) -> str:
        """kind 必须与所属目录的资源类型一致。

        同一个 kind 出现在错误的目录里（例如把 ToolCatalog 放进 measures 目录），
        说明文件放错了位置，此时必须报错：静默接受会让该目录的其它文件
        与服务端代码预期的结构不一致。
        """

        expected = cls._expected_kind
        if expected and value != expected:
            raise ValueError(
                f"kind 必须为 {expected}，当前值：{value}："
                "每种目录只认自己的资源类型，混放会被解析成结构不符的配置"
            )
        return value


def iter_yaml_files(root: Path, *, label: str) -> list[Path]:
    """列出目录下全部 YAML 文件，按路径升序返回。

    排序是必要的：同一份目录在任意机器上都要得到确定的装载顺序，
    否则重复键的报错顺序、以及「首个命中项」的取值都会随文件系统遍历顺序漂移。

    参数:
        root: 目录路径。
        label: 目录的中文名称（如 工具目录），用于拼装错误信息。

    返回:
        按路径升序排列的 YAML 文件列表。

    异常:
        CatalogError: 目录不存在或不是目录。
    """

    root = Path(root)
    if not root.is_dir():
        raise CatalogError(
            f"{label}不存在或不是目录：{root}。"
            "请检查全局配置 cep.config.yaml 中对应的根目录字段是否指向正确的配置目录",
            path=root,
        )

    return sorted(
        (
            candidate
            for candidate in root.rglob("*")
            if candidate.is_file() and candidate.suffix.lower() in CATALOG_SUFFIXES
        ),
        key=lambda candidate: str(candidate),
    )


def read_yaml_mapping(path: Path, *, label: str) -> dict[str, Any]:
    """读取 YAML 文件并确认顶层是映射。

    参数:
        path: 待读取的文件路径。
        label: 文件类别的中文描述（如 工具目录文件），用于拼装错误信息。

    返回:
        safe_load 得到的顶层映射。

    异常:
        CatalogError: 文件不存在、不可读、YAML 语法错误或顶层不是映射。
    """

    path = Path(path)

    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise CatalogError(f"{label}不存在：{path}", path=path, cause=exc) from exc
    except OSError as exc:
        raise CatalogError(
            f"{label}无法读取：{path}（{exc.strerror or exc}）",
            path=path,
            cause=exc,
        ) from exc

    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        # YAML 语法错误没有字段位置，直接把解析器给出的行列信息带出去，
        # 否则使用者只知道「错了」却不知道错在哪一行。
        raise CatalogError(
            f"{label}不是合法的 YAML：{path}\n  解析器信息：{exc}",
            path=path,
            cause=exc,
        ) from exc

    if not isinstance(data, dict):
        raise CatalogError(
            f"{label}顶层必须是映射（形如 key: value）：{path}，"
            f"实际解析结果为 {type(data).__name__}。"
            "空文件或只含列表的 YAML 无法表达 apiVersion / kind / 主体字段三段结构",
            path=path,
        )

    return data


def format_validation_lines(exc: ValidationError) -> list[str]:
    """把 pydantic 校验错误逐条格式化为中文可读的行。

    每条同时保留字段定位（loc）与说明（msg）：只有 msg 无法定位到具体字段，
    只有 loc 看不出为什么错，两者合起来使用者才能直接动手修改。

    参数:
        exc: pydantic 抛出的 ValidationError。

    返回:
        每条形如「  - 字段路径：错误说明」的字符串列表。
    """

    lines: list[str] = []
    for error in exc.errors():
        location = ".".join(str(part) for part in error.get("loc", ()))
        # 模型级校验（model_validator）没有 loc，用 <root> 标注，
        # 避免出现空字段名。
        location = location or "<root>"
        lines.append(f"  - {location}：{error.get('msg', '')}")
    return lines


def load_document(path: Path, model_cls: type[_ModelT], *, label: str) -> _ModelT:
    """装载单个目录文件并做全量校验。

    流程固定为：读取 YAML 映射、交给 pydantic 模型校验。校验失败时抛出的
    CatalogError 会同时带上文件路径与逐条（含 loc 与 msg）的错误说明，
    满足「非法配置启动即报错，且报错可定位」的工程要求。

    参数:
        path: 目录文件路径。
        model_cls: 该目录对应的文档模型类。
        label: 文件类别的中文描述，用于拼装错误信息。

    返回:
        已完成校验的文档模型实例。

    异常:
        CatalogError: 文件不可读、YAML 非法、顶层不是映射或字段校验未通过。
    """

    raw = read_yaml_mapping(path, label=label)

    try:
        document = model_cls.model_validate(raw)
    except ValidationError as exc:
        lines = format_validation_lines(exc)
        message = (
            f"{label}校验失败：{path}（共 {len(lines)} 处错误）\n"
            + "\n".join(lines)
            + "\n非法目录配置不允许进入运行时，请按提示修正后重新装载。"
        )
        raise CatalogError(message, path=path, cause=exc) from exc

    return document

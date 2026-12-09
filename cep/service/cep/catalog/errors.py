"""CEP 目录加载层（cep.catalog）的公共异常。

三个目录（工具目录、度量目录、提示词目录）共用一种失败语义：目录或文件不可用、
YAML 非法、字段校验未通过、查询键不存在。它们都不是「可以降级继续」的错误，
因此在装载阶段必须立即抛出，并且报错要能定位到具体文件。

与 cep.spec.loader.LoadError 保持同一风格（path / message / cause 三个字段），
是为了让上层用一段 except 就能同时处理 Spec 与目录两类配置资产的失败，
不必为两套异常写两套日志与提示逻辑。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path

__all__ = ["CatalogError"]


class CatalogError(Exception):
    """目录配置装载或查询失败。

    参数:
        message: 面向使用者的中文说明，必须包含文件路径（或查询键）与可操作的
            修正提示；上层直接把它写进日志与接口返回。
        path: 出错的文件路径；非文件来源（例如目录不存在、按名字查询不到）时
            为 None，此时定位信息由 message 承担。
        cause: 触发本次失败的底层异常，便于排查调用链。

    暴露属性:
        path / message / cause 均为只读语义，异常一旦创建即不可变内容。
    """

    def __init__(
        self,
        message: str,
        *,
        path: Path | None = None,
        cause: BaseException | None = None,
    ) -> None:
        self.path: Path | None = Path(path) if path is not None else None
        self.message: str = message
        self.cause: BaseException | None = cause
        super().__init__(message)

    def __str__(self) -> str:
        return self.message

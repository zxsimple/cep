"""Manifest 账本的统一异常。

账本相关的失败只有一类语义：「某条记录的读写没有达到调用方的预期」。
因此本模块只定义一个异常类型，用 manifest_id 把失败绑定到具体记录，
用 message 说明失败点，用 cause 保留底层异常，避免排查时丢失原始调用栈。

为什么不用 CEPError：
    CEPError 承载的是 PRD 7.4 的十个业务错误码，用于「分析流程还能不能继续」
    的判定，会进入 Bundle 与上层决策。账本读写失败属于基础设施故障，不属于
    业务语义，混用同一错误码表会让「写盘失败」看起来像一次业务拦截。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

__all__ = ["ManifestError"]


class ManifestError(Exception):
    """Manifest 账本读写失败。

    属性:
        manifest_id: 出问题的记录标识；无法确定时为调用方传入的原值。
        message: 面向使用者的中文说明，描述我在哪一步、因为什么失败。
        cause: 底层异常；没有可保留的底层异常时为 None。
    """

    def __init__(
        self,
        manifest_id: str,
        message: str,
        cause: Exception | None = None,
    ) -> None:
        self.manifest_id = manifest_id
        self.message = message
        self.cause = cause
        super().__init__(f"{message}（manifest_id={manifest_id}）")

    def __str__(self) -> str:
        """返回带记录标识的说明，便于直接写进日志而不丢上下文。"""

        return f"{self.message}（manifest_id={self.manifest_id}）"

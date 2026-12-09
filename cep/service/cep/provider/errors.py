"""Provider 层的统一异常。

为什么单独定义 ProviderError 而不是复用 CEPError：
    CEPError 是「对外的业务错误码」，码表严格取自 PRD 7.4 的十个错误码，
    一旦往里塞 Provider 内部细节（夹具路径、字段名、条目序号），错误码表就
    会被实现细节污染。ProviderError 是「Provider 内部故障」的实现层异常，
    由上层（MCP Facade 或装配链）决定映射成哪个 CEPErrorCode：
    夹具装载失败映射 PROVIDER_UNAVAILABLE，取数超时映射 PROVIDER_TIMEOUT，
    权限不足映射 PERMISSION_DENIED。映射集中在一处，比在每个 Provider 里
    各自挑错误码更不容易漂移。

为什么带 provider_id 字段而不是只拼进 message：
    同一个请求可能并发打到多个 Provider，日志里只有一段中文说明时无法判断
    是哪个提供方出的问题；provider_id 作为结构化字段可以直接进 Manifest 的
    errors[] 与监控标签，而 message 是给人看的说明。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

__all__ = ["ProviderError"]


class ProviderError(Exception):
    """Provider 装载或取数失败。

    属性:
        provider_id: 出问题的提供方标识；注册表自身出错时使用注册表的固定标识。
        message: 面向使用者的中文说明，必须回答「哪里错了」与「怎么改」。
        cause: 触发本次失败的底层异常（如 OSError、yaml.YAMLError），
            用于保留原始堆栈；无底层异常时为 None。
    """

    def __init__(
        self,
        provider_id: str,
        message: str,
        *,
        cause: BaseException | None = None,
    ) -> None:
        self.provider_id: str = provider_id
        self.message: str = message
        self.cause: BaseException | None = cause
        super().__init__(message)

    def __str__(self) -> str:
        """按「[提供方标识] 说明」输出，与 CEPError 的字符串形态保持一致。

        两者在日志里的前缀宽度相同，混排时不会因为一处带标识、一处不带而
        需要额外判断是哪种异常。
        """

        return f"[{self.provider_id}] {self.message}"

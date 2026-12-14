"""
宿主侧错误（errors）：只在 SDK 的错误词表不够用时才新增类型。

【为什么继承 SDK 基类】
SDK 的错误带 code 与 allow_continue 两个可读字段，跨包识别不看类名。宿主新增的错误
也带上这两个字段，上层就只需要一套判定逻辑：缺字段的错误迟早会被当成「网络抖动」
放过去。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import cep_sdk_py as sdk


class ToolNotAllowedError(sdk.CepSdkError):
    """工具不在本场景白名单里：默认拒绝，不做降级。"""

    def __init__(self, message, details=None):
        super().__init__(message, {
            'code': 'tool_not_allowed',
            'allowContinue': False,
            'details': details if isinstance(details, dict) else {},
        })
        self.name = 'ToolNotAllowedError'


class AgentScopeMountError(sdk.CepSdkError):
    """本宿主接不上计划里的某个接入点：形状合法但宿主能力对不上。"""

    def __init__(self, message, details=None):
        super().__init__(message, {
            'code': 'agentscope_mount_error',
            'allowContinue': False,
            'details': details if isinstance(details, dict) else {},
        })
        self.name = 'AgentScopeMountError'

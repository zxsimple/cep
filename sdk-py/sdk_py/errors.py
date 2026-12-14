"""
统一错误类型（errors）：契约里点名的错误类型是跨语言判据，不能被随手改名。

【为什么错误类型要单列一个文件】
适配器会按错误类型决定处置口径：MountConfigError 意味着「配置与运行时约定对不上」，
只能拒绝启动，不能猜一个值继续跑；ProfileUnavailableError 意味着「这次没拿到」，
可以 failOpen 整体降级；ProfileSchemaError 意味着「拿到了但读不懂」，同样拒绝启动。

【为什么要暴露 code 与 status 与 allow_continue 这三个字段】
这是跨包可识别的最小契约。宿主里已经存在自己的一套错误类（例如运行时自带的
CepApiError），SDK 抛出的同类错误在那边 isinstance 不成立。如果判定只靠 isinstance，
403 与 404 的 Fail-Closed 会退化成 failOpen：本该阻断的请求被当成网络抖动放过去，
模型继续用错口径作答，而且没有任何报错。因此本模块的判定一律按形态读字段，
并且同时接受对象属性与字典键两种形态（跨包时对方可能给的是字典）。

【allow_continue 的方向】
False 表示必须停：配置错、版本不认识、CEP 明确拒绝。True 表示可以继续：
通道没接通、CEP 这次不可达、工具业务失败。把这两类混成一种，后果是要么到处误降级，
要么把一次网络抖动升级成整体失败。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

# 错误码词表：跨包识别靠它，不是靠类名。
ERROR_CODES = {
    'MOUNT_CONFIG': 'mount_config_error',
    'PROFILE_SCHEMA': 'profile_schema_error',
    'PROFILE_UNAVAILABLE': 'profile_unavailable',
    'CEP_API': 'cep_api_error',
    'CEP_UNAVAILABLE': 'cep_unavailable',
    'CHANNEL': 'channel_error',
    'MCP_CHANNEL': 'mcp_channel_error',
    'MCP_CONFIG': 'mcp_config_error',
    'MCP_TRANSPORT': 'mcp_transport_error',
    'MCP_TOOL': 'mcp_tool_error',
    'CLI_CHANNEL': 'cli_channel_error',
    'CLI_CONFIG': 'cli_config_error',
    'CLI_EXECUTION': 'cli_execution_error',
    'CLI_OUTPUT': 'cli_output_error',
}


def is_plain_object(value):
    """判断一个值是不是普通对象（非 None、非数组、非标量）。字典算普通对象。"""
    return isinstance(value, dict)


class CepSdkError(Exception):
    """SDK 错误基类：统一带上 code、status、allow_continue、details 四个可识别字段。"""

    def __init__(self, message, init=None):
        super().__init__(message)
        options = init if is_plain_object(init) else {}
        self.name = 'CepSdkError'
        code = options.get('code')
        self.code = code if isinstance(code, str) and code != '' else 'cep_sdk_error'
        status = options.get('status')
        self.status = status if isinstance(status, int) and not isinstance(status, bool) else None
        self.allow_continue = options.get('allowContinue') is True
        details = options.get('details')
        self.details = details if is_plain_object(details) else {}

    @property
    def allowContinue(self):
        """驼峰别名：适配器若按 TS 字段名读取也能拿到同一个值。"""
        return self.allow_continue


class MountConfigError(CepSdkError):
    """宿主无关的接入计划编译失败：Profile 写法与本运行时约定对不上。"""

    def __init__(self, message, details=None):
        super().__init__(message, {
            'code': ERROR_CODES['MOUNT_CONFIG'],
            'allowContinue': False,
            'details': details,
        })
        self.name = 'MountConfigError'


class ProfileSchemaError(CepSdkError):
    """Profile 的形态或版本不符合本运行时的约定（拿到了但读不懂）。"""

    def __init__(self, message, details=None):
        super().__init__(message, {
            'code': ERROR_CODES['PROFILE_SCHEMA'],
            'allowContinue': False,
            'details': details,
        })
        self.name = 'ProfileSchemaError'


class ProfileUnavailableError(CepSdkError):
    """既拿不到 Profile，也没有可用的本地缓存（没拿到，不是读不懂）。"""

    def __init__(self, message, cause=None):
        super().__init__(message, {
            'code': ERROR_CODES['PROFILE_UNAVAILABLE'],
            'allowContinue': True,
            'details': {} if cause is None else {'cause': str(cause)},
        })
        self.name = 'ProfileUnavailableError'
        self.cause = cause


class CepApiError(CepSdkError):
    """
    CEP 明确拒绝（403 无 scope、404 无此场景、422 场景不可装载）。

    支持两种构造形态：结构化 init（与既有宿主实现一致）与「信息加补充字典」。
    前者便于保留服务端的错误码与 allow_continue。
    """

    def __init__(self, message_or_init=None, details=None):
        if is_plain_object(message_or_init):
            init = dict(message_or_init)
        else:
            text = '' if message_or_init is None else str(message_or_init)
            init = {'message': text, 'details': details}
        message = init.get('message')
        if not isinstance(message, str) or message == '':
            message = 'CEP 拒绝了请求'
        code = init.get('code')
        super().__init__(message, {
            'code': code if isinstance(code, str) and code != '' else ERROR_CODES['CEP_API'],
            'status': init.get('status'),
            'allowContinue': init.get('allowContinue') is True,
            'details': init.get('details'),
        })
        self.name = 'CepApiError'
        self.request_id = init.get('requestId')


class CepUnavailableError(CepSdkError):
    """CEP 不可达（连不上、超时、DNS 失败、5xx）：这是「这次没拿到」，可回落缓存。"""

    def __init__(self, message, cause=None):
        super().__init__(message, {
            'code': ERROR_CODES['CEP_UNAVAILABLE'],
            'allowContinue': True,
            'details': {} if cause is None else {'cause': str(cause)},
        })
        self.name = 'CepUnavailableError'
        self.cause = cause


class ChannelError(CepSdkError):
    """
    通道错误基类。

    单独一层是为了让上层区分「通道没接通」（配置或环境问题）与「工具跑了但报错」
    （业务问题）：前者要人去改配置，后者模型可以换个参数重试。
    """

    def __init__(self, message, code=None, details=None):
        super().__init__(message, {
            'code': code if isinstance(code, str) and code != '' else ERROR_CODES['CHANNEL'],
            'allowContinue': True,
            'details': details,
        })
        self.name = 'ChannelError'
        self.channel = None


class McpChannelError(ChannelError):
    """MCP 通道错误基类。"""

    def __init__(self, message, details=None):
        super().__init__(message, ERROR_CODES['MCP_CHANNEL'], details)
        self.name = 'McpChannelError'
        self.channel = 'mcp'


class McpConfigError(McpChannelError):
    """MCP 配置类失败：缺命令、未知传输、root_hint 不认识。"""

    def __init__(self, message, details=None):
        super().__init__(message, details)
        self.name = 'McpConfigError'
        self.code = ERROR_CODES['MCP_CONFIG']


class McpTransportError(McpChannelError):
    """MCP 连接类失败：spawn 失败、握手失败、进程中途退出、请求超时。"""

    def __init__(self, message, details=None):
        super().__init__(message, details)
        self.name = 'McpTransportError'
        self.code = ERROR_CODES['MCP_TRANSPORT']


class McpToolError(McpChannelError):
    """MCP 工具类失败：工具名不存在、必填参数缺失、服务端回 isError。"""

    def __init__(self, message, details=None):
        super().__init__(message, details)
        self.name = 'McpToolError'
        self.code = ERROR_CODES['MCP_TOOL']


class CliChannelError(ChannelError):
    """CLI 通道错误基类。"""

    def __init__(self, message, details=None):
        super().__init__(message, ERROR_CODES['CLI_CHANNEL'], details)
        self.name = 'CliChannelError'
        self.channel = 'cli'


class CliConfigError(CliChannelError):
    """CLI 配置类失败：命令为空、占位符不认识、参数模板形态不对。"""

    def __init__(self, message, details=None):
        super().__init__(message, details)
        self.name = 'CliConfigError'
        self.code = ERROR_CODES['CLI_CONFIG']


class CliExecutionError(CliChannelError):
    """CLI 执行类失败：非零退出码、超时、启动失败。"""

    def __init__(self, message, details=None):
        super().__init__(message, details)
        self.name = 'CliExecutionError'
        self.code = ERROR_CODES['CLI_EXECUTION']


class CliOutputError(CliChannelError):
    """CLI 输出类失败：stdout 不是 JSON。"""

    def __init__(self, message, details=None):
        super().__init__(message, details)
        self.name = 'CliOutputError'
        self.code = ERROR_CODES['CLI_OUTPUT']


def _field(error, *names):
    """
    按形态读取一个字段：先看字典键，再看对象属性。

    找不到时返回 None。跨包场景里对方可能给字典、也可能是另一个包里的异常实例，
    两种都要能读，否则判定会退回 isinstance，正是本模块要避免的形态。
    """
    if isinstance(error, dict):
        for name in names:
            if name in error:
                return error[name]
        return None
    for name in names:
        if hasattr(error, name):
            return getattr(error, name)
    return None


def _name_of(error):
    """取错误的类名：对象属性优先，其次类名（跨包时类名同样可读）。"""
    declared = _field(error, 'name')
    if isinstance(declared, str) and declared != '':
        return declared
    return type(error).__name__ if isinstance(error, BaseException) else ''


def status_of(error):
    """取错误里的 HTTP 状态码（没有就返回 None）。"""
    if error is None or isinstance(error, (str, bytes, int, float, bool)):
        return None
    status = _field(error, 'status')
    if isinstance(status, int) and not isinstance(status, bool):
        return status
    details = _field(error, 'details')
    if isinstance(details, dict):
        inner = details.get('status')
        if isinstance(inner, int) and not isinstance(inner, bool):
            return inner
    return None


def is_cep_api_error(error):
    """
    按形态判定错误是不是「CEP 明确拒绝」。

    判定顺序（任一成立即真）：
      1. allow_continue 为 True 时一律不算（服务端已经明确说可以继续）；
      2. 类名是 CepApiError（本包或别的包）；
      3. code 恰好是 cep_api_error；
      4. error_type 标记为 cep_api_error；
      5. status 是 4xx。

    allow_continue 优先，是因为把它判成 Fail-Closed 会让一次可降级的拒绝升级成
    整体失败，方向与「宁可多降级也不静默出错」刚好相反。
    """
    if error is None or isinstance(error, (str, bytes, int, float, bool)):
        return False
    if _field(error, 'allowContinue', 'allow_continue') is True:
        return False
    if _name_of(error) == 'CepApiError':
        return True
    if _field(error, 'code') == ERROR_CODES['CEP_API']:
        return True
    if _field(error, 'errorType', 'error_type') == ERROR_CODES['CEP_API']:
        return True
    status = status_of(error)
    return status is not None and 400 <= status < 500


def is_cep_unavailable_error(error):
    """
    按形态判定错误是不是「CEP 不可达」。

    判定顺序（任一成立即真）：类名是 CepUnavailableError、code 是 cep_unavailable、
    status 是 5xx。网络层错误通常没有 status，由适配器按自己的传输层错误判断。
    """
    if error is None or isinstance(error, (str, bytes, int, float, bool)):
        return False
    if _name_of(error) == 'CepUnavailableError':
        return True
    if _field(error, 'code') == ERROR_CODES['CEP_UNAVAILABLE']:
        return True
    if _field(error, 'errorType', 'error_type') == ERROR_CODES['CEP_UNAVAILABLE']:
        return True
    status = status_of(error)
    return status is not None and status >= 500


def should_fail_closed(error):
    """是否必须 Fail-Closed（阻断本次请求，不降级）。"""
    return is_cep_api_error(error)


def classify_cep_error(error):
    """把错误归类成三种处置口径之一，供适配器直接分支。"""
    if is_cep_api_error(error):
        return 'api'
    if is_cep_unavailable_error(error):
        return 'unavailable'
    return 'other'

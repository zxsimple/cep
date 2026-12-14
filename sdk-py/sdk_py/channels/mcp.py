"""
MCP 通道（channels/mcp）：把 Profile 下发的接入方式真正跑起来。

【这个执行器在 SDK 里扮演什么角色】
SDK 不是「只产配置」的编译器。Profile 下发的是接入方式本身（channel 为 mcp 加
channel_config：启动什么命令、走什么传输），必须有人在自己的进程里把 MCP 服务端
拉起来、按协议调它的工具。这件事与宿主无关，因此属于 SDK；宿主适配器只需要
把 plan.mcpServers 的条目交给本模块。

【为什么自己实现最小 MCP 客户端，不引依赖】
零运行时依赖是硬约束：SDK 要能被任意宿主以「一个目录」挂起来，多一个依赖就多一份
装不上的风险，而装不上时的失败形态是整个场景起不来。MCP 的 stdio 传输恰好足够简单：
一行一个 JSON-RPC 帧（NDJSON），换行即帧边界。本模块只实现客户端真正会用到的方法：
initialize、notifications/initialized、tools/list、tools/call、ping，关闭时发 shutdown。

【标准输出是协议流，不是日志流】
子进程的标准输出每一行都必须是一个完整 JSON-RPC 对象。现实里第三方 MCP 服务端常把
调试日志写到标准输出（该协议最常见的故障）：如果解析失败就把整条连接判死，一次无关
紧要的日志就会让一个本来可用的 Provider 永久不可用。因此处置是：非 JSON 行记入诊断
并告警，连接继续可用。

【连接复用与崩溃恢复】
同一个 MCP 服务端通常被多个工具共用。每次调用都拉起一个新进程既慢又会把 Provider
侧的会话状态打散，因此按「服务端描述」在模块级注册表里复用连接：同样的描述只起一个
进程。注册表带引用计数，谁 close 只减自己那一条，归零才真正关闭进程。
崩溃恢复的口径是「自愈而不是永久失效」：每次调用前检查子进程是否已退出，
已退出就重新拉起、重新握手、重新列举工具。

【DECISIONS D3：环境变量只下发最小集】
env 由 channel_config.env 的字符串值加 options.provider_env 合并，provider_env 覆盖
同名项、空串丢弃。绝不继承宿主环境：把宿主的凭据交给一个第三方 MCP 服务端进程
是凭据泄露，不是设计差异。PATH 与 HOME 是否补，由适配器通过 provider_env 显式决定。

【DECISIONS D4：只锚定像路径的参数】
--port 不能被拼成 /repo/--port，8010 不能被拼成 /repo/8010。判定只看形态，
逻辑在 paths 模块里，与接入计划共用同一套口径。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request

from ..arguments import filter_arguments
from ..errors import (
    McpChannelError,
    McpConfigError,
    McpToolError,
    McpTransportError,
    is_plain_object,
)
from ..paths import anchor_path

# 默认协商版本：2024-11-05 是当前生态里接受度最广的一版。
DEFAULT_PROTOCOL_VERSION = '2024-11-05'

# 客户端身份，出现在 initialize 请求的 clientInfo 里。
CLIENT_INFO = {'name': 'cep-sdk-mcp-client', 'version': '0.1.0'}

# 本客户端声明具备的能力：不声明资源与提示词，避免服务端发来我们答不了的反向请求。
CLIENT_CAPABILITIES = {'roots': {'listChanged': False}, 'sampling': {}}

# JSON-RPC 版本号。
JSONRPC_VERSION = '2.0'

# 关闭时等待子进程退出的默认上限；超时即杀。
DEFAULT_SHUTDOWN_TIMEOUT_MS = 3000

# 单次协议请求（含握手）的默认上限。
DEFAULT_CALL_TIMEOUT_MS = 15000

# 裸名 node 的候选写法。
NODE_COMMAND_NAMES = ('node', 'nodejs')

# 证据块的行首形态。
_EVIDENCE_BLOCK_PATTERN = re.compile(
    r'^(\d+)\.\s+(?:\[不可信证据\])?\[来源\s+(.+?)\s*\|\s*版本\s+(.+?)\s*\|\s*生效\s+(.+?)\]$'
)

# 取数结果头部的形态。
_EVIDENCE_HEADER_PATTERN = re.compile(
    r'^取数结果：provider=(.*?)，用途=(.*?)，耗时\s*(\d+)\s*ms，返回\s*(\d+)\s*条证据$'
)

# 被数据级授权过滤的条数。
_EVIDENCE_FILTERED_PATTERN = re.compile(r'^另有\s*(\d+)\s*条因数据级授权被 Provider 过滤$')

# 告警行。
_EVIDENCE_WARNING_PATTERN = re.compile(r'^告警：(.*)$')


def _is_non_empty_string(value):
    """判断一个值是不是非空字符串。"""
    return isinstance(value, str) and value.strip() != ''


def _describe_cause(cause):
    """把任意抛出物渲染成一句话。"""
    if isinstance(cause, BaseException):
        return type(cause).__name__ + '：' + str(cause)
    return str(cause)


def _finite(value, fallback):
    """取一个有限数字，否则用回落值。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return fallback
    return value


def resolve_root(root_hint, settings):
    """
    解析 root_hint 到绝对目录。

    SDK 没有内置根目录映射：仓库根、运行时根属于宿主事实，由适配器通过
    options.path_roots 传入。声明了 root_hint 却没有对应根时抛错，不猜一个。
    """
    if _is_non_empty_string(settings.get('root_override')):
        return settings['root_override'].strip()
    key = root_hint.strip() if isinstance(root_hint, str) else ''
    if key == '':
        return settings['default_root'].strip() if _is_non_empty_string(settings.get('default_root')) else None
    path_roots = settings.get('path_roots') if is_plain_object(settings.get('path_roots')) else None
    if path_roots is not None and _is_non_empty_string(path_roots.get(key)):
        return path_roots[key].strip()
    available = '（当前未提供任何根目录）' if path_roots is None else (
        '（当前可用口令：' + '、'.join(str(item) for item in path_roots.keys()) + '）'
    )
    raise McpConfigError(
        'MCP 通道不认识 root_hint ' + json.dumps(key, ensure_ascii=False) + '：' +
        '执行器没有内置的根目录映射，请由适配器通过 options.path_roots 传入 ' + available + '。' +
        'root_hint 用来把 channel_config 里的相对路径锚定到某个根，认不出来就无法确定要启动哪个程序。'
    )


def merge_env(declared_env, provider_env):
    """合并子进程环境变量：只取字符串值，provider_env 覆盖同名声明值，空串丢弃。"""
    merged = {}
    for layer in (declared_env, provider_env):
        if is_plain_object(layer) is False:
            continue
        for key in layer:
            value = layer[key]
            if isinstance(value, str) and value != '':
                merged[key] = value
    return merged


def normalize_server_config(channel_config, options=None):
    """
    把 channel_config 归一化成一份可缓存的「服务端描述」。

    归一化的意义是让连接复用有稳定的键：同一份描述只对应一个子进程。
    """
    settings = options if is_plain_object(options) else {}
    if is_plain_object(channel_config) is False:
        kind = 'None' if channel_config is None else type(channel_config).__name__
        raise McpConfigError('MCP 通道的 channel_config 必须是对象，收到 ' + kind + '。')

    transport = channel_config['transport'].strip() if _is_non_empty_string(channel_config.get('transport')) else 'stdio'
    if transport != 'stdio' and transport != 'http':
        raise McpConfigError(
            'MCP 通道只支持 stdio 与 http 两种传输，Profile 声明的是 ' +
            json.dumps(transport, ensure_ascii=False) +
            '。传输方式认不出来就无法确定怎么与 Provider 建立连接。'
        )

    env = merge_env(channel_config.get('env'), settings.get('provider_env'))
    protocol_version = channel_config['protocol_version'].strip() if _is_non_empty_string(
        channel_config.get('protocol_version')
    ) else DEFAULT_PROTOCOL_VERSION
    timeout_ms = _finite(settings.get('timeout_ms'), None)
    if timeout_ms is None:
        timeout_ms = _finite(channel_config.get('timeout_ms'), DEFAULT_CALL_TIMEOUT_MS)
    shutdown_timeout_ms = _finite(settings.get('shutdown_timeout_ms'), DEFAULT_SHUTDOWN_TIMEOUT_MS)

    if transport == 'http':
        url = channel_config['url'].strip() if isinstance(channel_config.get('url'), str) else ''
        if url == '':
            raise McpConfigError('MCP 通道的 http 传输需要 channel_config.url（MCP 端点地址），当前为空。')
        headers = channel_config.get('headers') if is_plain_object(channel_config.get('headers')) else {}
        return {
            'transport': 'http',
            'url': url,
            'headers': headers,
            'protocolVersion': protocol_version,
            'timeoutMs': timeout_ms,
            'shutdownTimeoutMs': shutdown_timeout_ms,
            'env': env,
            'key': 'http|' + url,
        }

    command_text = channel_config['command'].strip() if isinstance(channel_config.get('command'), str) else ''
    if command_text == '':
        raise McpConfigError('MCP 通道的 stdio 传输需要 channel_config.command（要启动的程序），当前为空。')

    root = resolve_root(channel_config.get('root_hint'), settings)
    raw_args = channel_config.get('args')
    if not isinstance(raw_args, list):
        raw_args = []
    args = [anchor_path(item, root) for item in raw_args if isinstance(item, str) and item.strip() != '']

    declared_cwd = channel_config['cwd'].strip() if _is_non_empty_string(channel_config.get('cwd')) else ''
    if declared_cwd != '':
        cwd = anchor_path(declared_cwd, root)
    elif _is_non_empty_string(settings.get('cwd')):
        cwd = settings['cwd'].strip()
    else:
        cwd = root

    node_executable = settings['node_executable'].strip() if _is_non_empty_string(settings.get('node_executable')) else ''
    command = command_text
    if command_text in NODE_COMMAND_NAMES:
        if node_executable != '':
            command = node_executable
        else:
            # 执行器允许这一处环境依赖：裸名 node 由 PATH 解析。
            command = shutil.which(command_text) or command_text
    elif root is not None:
        command = anchor_path(command, root)

    return {
        'transport': 'stdio',
        'command': command,
        'commandText': command_text,
        'args': args,
        'cwd': cwd,
        'env': env,
        'protocolVersion': protocol_version,
        'timeoutMs': timeout_ms,
        'shutdownTimeoutMs': shutdown_timeout_ms,
        'key': '|'.join(['stdio', command, '\u0000'.join(args), '' if cwd is None else cwd]),
    }


def parse_evidence_text(text):
    """
    解析一段 MCP 工具返回的文本，还原成结构化片段。

    MCP 的工具结果只保证 content 里是若干文本块，结构化的证据清单落在文本里。
    解析顺序：先看结构化内容（协议里可选），再按证据块解析；一块都认不出来时，
    把整段文本作为一条无来源的片段保留——宁可少解析，也不能把 Provider 真的返回过的
    内容丢掉。
    """
    source = text if isinstance(text, str) else ''
    fragments = []
    warnings = []
    filtered_out = 0
    header = None
    current = None

    for line in source.split('\n'):
        block = _EVIDENCE_BLOCK_PATTERN.match(line)
        if block is not None:
            current = {
                'fragment_id': 'mcp-fragment-' + block.group(1),
                'source_uri': block.group(2),
                'version': block.group(3),
                'valid_from': block.group(4),
                'taint': '[不可信证据]' in line,
                'content': '',
            }
            fragments.append(current)
            continue

        header_match = _EVIDENCE_HEADER_PATTERN.match(line)
        if header_match is not None:
            header = {
                'providerId': header_match.group(1),
                'purpose': header_match.group(2),
                'latencyMs': int(header_match.group(3)),
                'fragmentCount': int(header_match.group(4)),
            }
            current = None
            continue

        filtered_match = _EVIDENCE_FILTERED_PATTERN.match(line)
        if filtered_match is not None:
            filtered_out = int(filtered_match.group(1))
            current = None
            continue

        warning_match = _EVIDENCE_WARNING_PATTERN.match(line)
        if warning_match is not None:
            for part in warning_match.group(1).split('；'):
                item = part.strip()
                if item != '':
                    warnings.append(item)
            current = None
            continue

        if current is not None:
            cleaned = re.sub(r'^\s{1,4}', '', line)
            current['content'] = cleaned if current['content'] == '' else current['content'] + '\n' + cleaned

    for fragment in fragments:
        fragment['content'] = fragment['content'].strip()

    if len(fragments) == 0 and source.strip() != '':
        return {
            'fragments': [{'fragment_id': 'mcp-text-1', 'content': source.strip(), 'source_uri': None}],
            'filteredOut': filtered_out,
            'warnings': warnings,
            'header': header,
        }
    return {'fragments': fragments, 'filteredOut': filtered_out, 'warnings': warnings, 'header': header}


def to_internal_result(result, latency_ms):
    """把一份 MCP 工具结果转成 SDK 的内部片段结构。"""
    safe = result if is_plain_object(result) else {}
    measured = latency_ms if isinstance(latency_ms, (int, float)) and not isinstance(latency_ms, bool) else 0

    structured = safe.get('structuredContent')
    if is_plain_object(structured) and isinstance(structured.get('fragments'), list):
        filtered = structured.get('filteredOut')
        return {
            'fragments': structured['fragments'],
            'filteredOut': filtered if isinstance(filtered, (int, float)) and not isinstance(filtered, bool) else 0,
            'warnings': structured['warnings'] if isinstance(structured.get('warnings'), list) else [],
            'latencyMs': measured,
        }

    content = safe.get('content') if isinstance(safe.get('content'), list) else []
    merged = {'fragments': [], 'filteredOut': 0, 'warnings': []}
    for block in content:
        if is_plain_object(block) is False:
            continue
        if block.get('type') != 'text' or not isinstance(block.get('text'), str):
            continue
        parsed = parse_evidence_text(block['text'])
        merged['fragments'].extend(parsed['fragments'])
        merged['filteredOut'] += parsed['filteredOut']
        merged['warnings'].extend(parsed['warnings'])
    merged['latencyMs'] = measured
    return merged


class _StdioConnection:
    """一条 stdio 连接：一行一个 JSON-RPC 帧。"""

    def __init__(self, descriptor, logger, diagnostics):
        self.descriptor = descriptor
        self.logger = logger
        self.diagnostics = diagnostics
        self.transport = 'stdio'
        self.key = descriptor['key']
        self.closed = False
        self.tools_cache = None
        self.init_result = None
        self.exit_code = None
        self.exit_signal = None
        self.pid = None
        self._lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._next_id = 0
        self._pending = {}
        self._stderr_lines = []

        program = descriptor['command']
        arguments = descriptor['args']
        try:
            self._child = subprocess.Popen(
                [program] + arguments,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=descriptor['env'],
                cwd=descriptor['cwd'] if _is_non_empty_string(descriptor.get('cwd')) else None,
            )
        except OSError as cause:
            raise McpTransportError('MCP 子进程启动失败：' + _describe_cause(cause)) from cause
        self.pid = self._child.pid
        self._record('spawn', {
            'command': program,
            'args': list(arguments),
            'cwd': descriptor.get('cwd'),
            'pid': self.pid,
        })

        self._stdout_thread = threading.Thread(target=self._read_stdout, name='cep-mcp-stdout', daemon=True)
        self._stderr_thread = threading.Thread(target=self._read_stderr, name='cep-mcp-stderr', daemon=True)
        self._stdout_thread.start()
        self._stderr_thread.start()

    def _record(self, kind, detail):
        self.diagnostics['events'].append({'kind': kind, 'detail': detail, 'at': int(time.time() * 1000)})

    def _read_stderr(self):
        stream = self._child.stderr
        if stream is None:
            return
        for raw in iter(stream.readline, b''):
            line = raw.decode('utf-8', 'replace').rstrip('\n')
            self._stderr_lines.append(line)
            if len(self._stderr_lines) > 200:
                self._stderr_lines.pop(0)
            self.diagnostics['stderr'].append(line)
            if is_plain_object(self.logger) and callable(self.logger.get('info')):
                self.logger['info']('MCP 子进程 stderr：' + line)

    def _read_stdout(self):
        stream = self._child.stdout
        if stream is None:
            return
        for raw in iter(stream.readline, b''):
            line = raw.decode('utf-8', 'replace').rstrip('\n')
            if line.strip() == '':
                continue
            try:
                message = json.loads(line)
            except ValueError:
                self.diagnostics['badLines'].append(line)
                self._record('bad-line', line[:200])
                if is_plain_object(self.logger) and callable(self.logger.get('warn')):
                    self.logger['warn'](
                        'MCP 通道在 stdout 读到非协议行，已记入诊断并继续（服务端应把日志写到 stderr）：' +
                        line[:200]
                    )
                continue
            if is_plain_object(message) is False:
                self.diagnostics['badLines'].append(line)
                continue
            if isinstance(message.get('method'), str):
                if message.get('id') is None:
                    self._record('notification', message['method'])
                    continue
                self._handle_server_request(message)
                continue
            self._settle(message)
        # 读取结束：子进程大概率已退出，把等待中的请求一并失败掉。
        self._fail_pending(self._exit_error())

    def _exit_error(self):
        code = self._child.poll()
        tail_text = '' if len(self._stderr_lines) == 0 else '子进程 stderr 末行：' + self._stderr_lines[-1]
        return McpTransportError(
            'MCP 子进程已退出（code=' + str(code) + '，signal=' + str(self.exit_signal) + '），本次调用无法完成。' + tail_text,
            {'code': code, 'signal': self.exit_signal},
        )

    def _write_frame(self, message):
        if self.closed or self._child.stdin is None:
            method = message.get('method')
            raise McpTransportError(
                'MCP 子进程 stdin 已关闭，无法发送 ' + ('response' if method is None else str(method)) + '。'
            )
        try:
            payload = json.dumps(message, ensure_ascii=False, separators=(',', ':')) + '\n'
            with self._write_lock:
                self._child.stdin.write(payload.encode('utf-8'))
                self._child.stdin.flush()
        except OSError as cause:
            raise McpTransportError('写 MCP 帧失败：' + _describe_cause(cause)) from cause

    def _handle_server_request(self, message):
        method = message.get('method')
        self._record('server-request', method)
        if method == 'ping':
            self._write_frame({'jsonrpc': JSONRPC_VERSION, 'id': message.get('id'), 'result': {}})
            return
        if method == 'roots/list':
            self._write_frame({'jsonrpc': JSONRPC_VERSION, 'id': message.get('id'), 'result': {'roots': []}})
            return
        # 明确回 Method not found 而不是不理：不理会让服务端一直等这个 id，
        # 它的内部状态就卡住了，表现出来是「后面所有调用都超时」。
        self._write_frame({
            'jsonrpc': JSONRPC_VERSION,
            'id': message.get('id'),
            'error': {'code': -32601, 'message': '客户端不支持反向请求：' + str(method)},
        })

    def _settle(self, message):
        identifier = message.get('id')
        with self._lock:
            entry = self._pending.pop(identifier, None)
        if entry is None:
            self.diagnostics['unmatchedResponses'].append(message)
            return
        error = message.get('error')
        if error is not None and is_plain_object(error):
            self._record('error-response', {'id': identifier, 'method': entry['method'], 'code': error.get('code')})
            entry['error'] = McpTransportError(
                'MCP 服务端返回协议错误 [' + str(error.get('code')) + ']：' + str(error.get('message')) +
                '（本次调用方法 ' + entry['method'] + '）',
                {'code': error.get('code'), 'method': entry['method']},
            )
        else:
            result = message.get('result')
            self._record('response', {
                'id': identifier,
                'method': entry['method'],
                'keys': list(result.keys()) if is_plain_object(result) else [],
                'isError': is_plain_object(result) and result.get('isError') is True,
            })
            entry['result'] = {} if result is None else result
        entry['event'].set()

    def _fail_pending(self, error):
        with self._lock:
            entries = list(self._pending.values())
            self._pending.clear()
        for entry in entries:
            entry['error'] = error
            entry['event'].set()

    def _request(self, method, params=None, timeout_ms=None):
        wait_ms = timeout_ms if isinstance(timeout_ms, (int, float)) else self.descriptor['timeoutMs']
        with self._lock:
            self._next_id += 1
            identifier = self._next_id
            entry = {'event': threading.Event(), 'method': method, 'result': None, 'error': None}
            self._pending[identifier] = entry
        frame = {'jsonrpc': JSONRPC_VERSION, 'id': identifier, 'method': method}
        if params is not None:
            frame['params'] = params
        try:
            self._write_frame(frame)
        except McpTransportError as cause:
            with self._lock:
                self._pending.pop(identifier, None)
            raise cause
        self._record('request', {'id': identifier, 'method': method})
        if entry['event'].wait(wait_ms / 1000.0) is False:
            with self._lock:
                self._pending.pop(identifier, None)
            raise McpTransportError(
                'MCP 请求超时（' + str(wait_ms) + ' ms，方法 ' + method + '）：' +
                '服务端没有在期限内响应，可能是它卡住了，也可能它根本没实现这个方法。'
            )
        if entry['error'] is not None:
            raise entry['error']
        return entry['result']

    def _notify(self, method, params=None):
        frame = {'jsonrpc': JSONRPC_VERSION, 'method': method}
        if params is not None:
            frame['params'] = params
        self._write_frame(frame)
        self._record('notification-out', method)

    @property
    def alive(self):
        if self.closed:
            return False
        return self._child.poll() is None

    def initialize(self):
        """完成一次握手（幂等）。"""
        if self.init_result is not None:
            return self.init_result
        result = self._request('initialize', {
            'protocolVersion': self.descriptor['protocolVersion'],
            'capabilities': CLIENT_CAPABILITIES,
            'clientInfo': CLIENT_INFO,
        })
        self.init_result = result if is_plain_object(result) else {}
        try:
            self._notify('notifications/initialized', {})
        except McpTransportError:
            # 通知发不出去不影响握手结果本身；真正的问题会在下一次请求上暴露。
            pass
        return self.init_result

    def list_tools(self):
        """列举服务端工具（进程内缓存）。"""
        if self.tools_cache is not None:
            return self.tools_cache
        self.initialize()
        result = self._request('tools/list', {})
        tools = result.get('tools') if is_plain_object(result) and isinstance(result.get('tools'), list) else []
        self.tools_cache = tools
        return tools

    def call_tool(self, name, args):
        """调用一个工具。"""
        self.initialize()
        return self._request('tools/call', {'name': name, 'arguments': args})

    def close(self):
        """先礼后兵：发 shutdown，再关 stdin，超时才杀。"""
        if self.closed:
            return
        try:
            # 只等一小会儿：shutdown 是协议未强制的收尾请求，服务端不实现时不能拖住关闭。
            self._request('shutdown', {}, timeout_ms=500)
        except (McpTransportError, McpChannelError):
            # 服务端不支持 shutdown 属于正常情况。
            pass
        self.closed = True
        try:
            if self._child.stdin is not None:
                self._child.stdin.close()
        except OSError:
            pass
        try:
            self._child.wait(timeout=self.descriptor['shutdownTimeoutMs'] / 1000.0)
        except subprocess.TimeoutExpired:
            self._record('kill', {'pid': self.pid})
            try:
                self._child.kill()
            except OSError:
                pass
        self._fail_pending(McpTransportError('MCP 连接已关闭，未完成的请求作废。'))


class _HttpConnection:
    """一条 MCP over HTTP 连接：JSON 或 SSE 响应。"""

    def __init__(self, descriptor, logger, diagnostics):
        self.descriptor = descriptor
        self.logger = logger
        self.diagnostics = diagnostics
        self.transport = 'http'
        self.key = descriptor['key']
        self.closed = False
        self.tools_cache = None
        self.init_result = None
        self.pid = None
        self._lock = threading.Lock()
        self._next_id = 0

    def _record(self, kind, detail):
        self.diagnostics['events'].append({'kind': kind, 'detail': detail, 'at': int(time.time() * 1000)})

    def _send(self, message):
        headers = {
            'content-type': 'application/json',
            'accept': 'application/json, text/event-stream',
        }
        for key, value in self.descriptor['headers'].items():
            if isinstance(value, str):
                headers[str(key)] = value
        payload = json.dumps(message, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        request = urllib.request.Request(self.descriptor['url'], data=payload, headers=headers, method='POST')
        try:
            with urllib.request.urlopen(request, timeout=self.descriptor['timeoutMs'] / 1000.0) as response:
                status = getattr(response, 'status', 200)
                content_type = response.headers.get('content-type') or ''
                text = response.read().decode('utf-8', 'replace')
        except urllib.error.HTTPError as error:
            text = error.read().decode('utf-8', 'replace') if error.fp is not None else ''
            raise McpTransportError(
                'MCP over HTTP 返回 ' + str(error.code) + '：' + text[:300], {'status': error.code}
            ) from error
        except TimeoutError as cause:
            raise McpTransportError(
                'MCP over HTTP 请求超时（' + str(self.descriptor['timeoutMs']) + ' ms）：' + self.descriptor['url']
            ) from cause
        except urllib.error.URLError as cause:
            raise McpTransportError('MCP over HTTP 请求失败：' + _describe_cause(cause)) from cause

        if status == 202 or status == 204:
            return None
        if 'text/event-stream' in content_type:
            for line in text.split('\n'):
                trimmed = line.strip()
                if not trimmed.startswith('data:'):
                    continue
                chunk = trimmed[5:].strip()
                if chunk == '' or chunk == '[DONE]':
                    continue
                try:
                    frame = json.loads(chunk)
                except ValueError:
                    self.diagnostics['badLines'].append(chunk)
                    continue
                identifier = message.get('id')
                if identifier is not None and frame.get('id') != identifier:
                    continue
                return frame
            raise McpTransportError('MCP over HTTP 的 SSE 响应里没有找到与请求 id 对应的帧。')
        try:
            return json.loads(text)
        except ValueError as cause:
            raise McpTransportError('MCP over HTTP 响应不是 JSON：' + text[:300]) from cause

    def _request(self, method, params=None):
        with self._lock:
            self._next_id += 1
            identifier = self._next_id
        frame = {'jsonrpc': JSONRPC_VERSION, 'id': identifier, 'method': method}
        if params is not None:
            frame['params'] = params
        self._record('http-request', {'id': identifier, 'method': method})
        response = self._send(frame)
        if response is None:
            return {}
        error = response.get('error') if is_plain_object(response) else None
        if error is not None:
            raise McpTransportError(
                'MCP over HTTP 返回协议错误 [' + str(error.get('code')) + ']：' + str(error.get('message')) +
                '（本次调用方法 ' + method + '）'
            )
        result = response.get('result') if is_plain_object(response) else None
        return {} if result is None else result

    def _notify(self, method, params=None):
        frame = {'jsonrpc': JSONRPC_VERSION, 'method': method}
        if params is not None:
            frame['params'] = params
        try:
            self._send(frame)
        except McpChannelError as cause:
            if is_plain_object(self.logger) and callable(self.logger.get('warn')):
                self.logger['warn']('MCP over HTTP 发送通知 ' + method + ' 失败（忽略）：' + _describe_cause(cause))

    @property
    def alive(self):
        return self.closed is False

    def initialize(self):
        """完成一次握手（幂等）。"""
        if self.init_result is not None:
            return self.init_result
        result = self._request('initialize', {
            'protocolVersion': self.descriptor['protocolVersion'],
            'capabilities': CLIENT_CAPABILITIES,
            'clientInfo': CLIENT_INFO,
        })
        self.init_result = result if is_plain_object(result) else {}
        self._notify('notifications/initialized', {})
        return self.init_result

    def list_tools(self):
        """列举服务端工具（进程内缓存）。"""
        if self.tools_cache is not None:
            return self.tools_cache
        self.initialize()
        result = self._request('tools/list', {})
        tools = result.get('tools') if is_plain_object(result) and isinstance(result.get('tools'), list) else []
        self.tools_cache = tools
        return tools

    def call_tool(self, name, args):
        """调用一个工具。"""
        self.initialize()
        return self._request('tools/call', {'name': name, 'arguments': args})

    def close(self):
        """关闭连接（HTTP 无长连接，发一次 shutdown 即可）。"""
        if self.closed:
            return
        self.closed = True
        try:
            self._request('shutdown', {})
        except McpChannelError:
            pass
        self.tools_cache = None
        self.init_result = None


# 模块级连接注册表：按服务端描述复用连接，带引用计数。
# 放在模块级而不是每个通道实例里，是因为同一份 Profile 常把同一个 MCP 服务端
# 同时挂给多个工具。按实例缓存会起多个子进程，既浪费又会让 Provider 侧的会话状态分裂。
REGISTRY = {}
REGISTRY_LOCK = threading.Lock()


def descriptor_from_server(server, settings=None):
    """从接入计划里的 server 条目构造描述（条目已锚定、env 已合并，直接使用）。"""
    options = settings if is_plain_object(settings) else {}
    transport = 'http' if server.get('transport') == 'http' else 'stdio'
    timeout_ms = _finite(options.get('timeout_ms'), DEFAULT_CALL_TIMEOUT_MS)
    shutdown_timeout_ms = _finite(options.get('shutdown_timeout_ms'), DEFAULT_SHUTDOWN_TIMEOUT_MS)
    protocol_version = options['protocol_version'].strip() if _is_non_empty_string(options.get('protocol_version')) else DEFAULT_PROTOCOL_VERSION

    if transport == 'http':
        url = server['url'].strip() if isinstance(server.get('url'), str) else ''
        if url == '':
            raise McpConfigError('MCP over HTTP 的 server 条目缺少 url：没有地址无法建立连接。')
        return {
            'transport': 'http',
            'url': url,
            'headers': server.get('headers') if is_plain_object(server.get('headers')) else {},
            'protocolVersion': protocol_version,
            'timeoutMs': timeout_ms,
            'shutdownTimeoutMs': shutdown_timeout_ms,
            'env': {},
            'key': 'http|' + url,
        }

    command = server['command'].strip() if isinstance(server.get('command'), str) else ''
    if command == '':
        raise McpConfigError('MCP stdio 的 server 条目缺少 command：没有可执行文件就拉不起服务端。')
    args = [item for item in server['args']] if isinstance(server.get('args'), list) else []
    args = [item for item in args if isinstance(item, str)]
    env = merge_env(server.get('env'), options.get('provider_env'))
    cwd = options['cwd'].strip() if _is_non_empty_string(options.get('cwd')) else None
    return {
        'transport': 'stdio',
        'command': command,
        'commandText': command,
        'args': args,
        'cwd': cwd,
        'env': env,
        'protocolVersion': protocol_version,
        'timeoutMs': timeout_ms,
        'shutdownTimeoutMs': shutdown_timeout_ms,
        'key': '|'.join(['stdio', command, '\u0000'.join(args), '' if cwd is None else cwd]),
    }


def _as_channel_error(cause, prefix):
    """把任意异常包成带前缀的通道错误，保留原始类型信息。"""
    if isinstance(cause, McpChannelError):
        return type(cause)(prefix + str(cause), getattr(cause, 'details', {}))
    return McpTransportError(prefix + _describe_cause(cause))


def _describe_key(descriptor):
    """渲染服务端描述用于日志。"""
    if descriptor['transport'] == 'http':
        return descriptor['url']
    return descriptor['commandText'] + ' ' + ' '.join(descriptor.get('args') or [])


def _first_text_content(result):
    """取工具结果里的第一段文本，用于错误信息。"""
    content = result.get('content') if is_plain_object(result) and isinstance(result.get('content'), list) else []
    for block in content:
        if is_plain_object(block) and isinstance(block.get('text'), str) and block['text'].strip() != '':
            return block['text'].strip()
    return '（服务端未给出错误正文）'


class McpChannel:
    """MCP 通道实例：按需获取连接、调用工具、回传诊断。"""

    def __init__(self, descriptor, logger):
        self._descriptor = descriptor
        self._logger = logger
        self._held = None
        self._released = False
        self._lock = threading.Lock()
        self.diagnostics = {
            'transport': descriptor['transport'],
            'key': descriptor['key'],
            'command': descriptor.get('commandText'),
            'args': list(descriptor.get('args') or []),
            'cwd': descriptor.get('cwd'),
            'url': descriptor.get('url'),
            'events': [],
            'stderr': [],
            'badLines': [],
            'unmatchedResponses': [],
            'spawns': 0,
        }

    def _release_entry(self, entry):
        with REGISTRY_LOCK:
            entry['refs'] -= 1
            remaining = entry['refs']
            if remaining <= 0 and REGISTRY.get(self._descriptor['key']) is entry:
                REGISTRY.pop(self._descriptor['key'], None)
        if remaining <= 0:
            try:
                entry['connection'].close()
            except McpChannelError:
                pass

    def _acquire(self):
        with self._lock:
            if self._held is not None and self._held['connection'].alive:
                return self._held
            if self._held is not None:
                self._release_entry(self._held)
                self._held = None
        with REGISTRY_LOCK:
            entry = REGISTRY.get(self._descriptor['key'])
            if entry is not None and entry['connection'].alive is not True:
                REGISTRY.pop(self._descriptor['key'], None)
                if is_plain_object(self._logger) and callable(self._logger.get('warn')):
                    self._logger['warn']('MCP 连接已失效（子进程已退出），按需重新拉起：' + _describe_key(self._descriptor))
                entry = None
            if entry is None:
                if self._descriptor['transport'] == 'http':
                    connection = _HttpConnection(self._descriptor, self._logger, self.diagnostics)
                else:
                    connection = _StdioConnection(self._descriptor, self._logger, self.diagnostics)
                self.diagnostics['spawns'] += 1
                entry = {'connection': connection, 'refs': 0, 'descriptor': self._descriptor}
                REGISTRY[self._descriptor['key']] = entry
            entry['refs'] += 1
        with self._lock:
            self._held = entry
        return entry

    def invoke(self, tool_name, args=None):
        """调用一个工具并返回内部结果。"""
        name = tool_name.strip() if isinstance(tool_name, str) else ''
        if name == '':
            raise McpToolError('MCP 通道调用需要非空的工具名。')

        entry = self._acquire()
        connection = entry['connection']

        try:
            tools = connection.list_tools()
        except Exception as cause:  # noqa: BLE001 - 统一包成通道错误
            raise _as_channel_error(cause, 'MCP 通道列举工具失败（工具 ' + name + '）：') from cause

        tool = None
        for item in tools:
            if is_plain_object(item) and item.get('name') == name:
                tool = item
                break
        if tool is None:
            available = '、'.join(str(item.get('name')) for item in tools if is_plain_object(item))
            raise McpToolError(
                'MCP 服务端没有名为 ' + json.dumps(name, ensure_ascii=False) + ' 的工具。' +
                '该服务端提供的工具是：' + ('（空列表）' if available == '' else available) + '。' +
                'Profile 的 tools 里每个 name 必须与服务端列举出来的名字一致，否则模型会去调一个不存在的工具。',
                {'toolName': name, 'available': available},
            )

        filtered = filter_arguments(tool.get('inputSchema'), args)
        schema = tool.get('inputSchema')
        required = [item for item in schema['required']] if is_plain_object(schema) and isinstance(
            schema.get('required'), list
        ) else []
        required = [item for item in required if isinstance(item, str)]
        missing = [key for key in required if key not in filtered['args']]
        if len(missing) > 0:
            raise McpToolError(
                'MCP 工具 ' + name + ' 缺少必填参数：' + '、'.join(missing) + '。' +
                '这些参数应当来自 Profile 的 argument_defaults 或本轮调用方参数；' +
                '运行时不会替模型猜一个值，因为猜错的口径会直接进结论。',
                {'toolName': name, 'missing': missing},
            )

        started_at = time.time()
        try:
            result = connection.call_tool(name, filtered['args'])
        except Exception as cause:  # noqa: BLE001 - 统一包成通道错误
            raise _as_channel_error(cause, 'MCP 工具 ' + name + ' 调用失败：') from cause
        latency_ms = (time.time() - started_at) * 1000

        if is_plain_object(result) and result.get('isError') is True:
            # isError 是工具调用的「业务失败」：工具跑了但没拿到证据。它不是协议错误，
            # 但也不能当空结果吞掉——那会让模型以为「本来就没有这条口径」。
            raise McpToolError(
                'MCP 工具 ' + name + ' 返回业务错误：' + _first_text_content(result), {'toolName': name}
            )

        internal = to_internal_result(result, latency_ms)
        handshake = {
            'protocolVersion': self._descriptor['protocolVersion'] if connection.init_result is None
            else connection.init_result.get('protocolVersion'),
            'serverInfo': None if connection.init_result is None else connection.init_result.get('serverInfo'),
        }
        internal['handshake'] = handshake
        internal['diagnostics'] = {
            'transport': self._descriptor['transport'],
            'command': self.diagnostics['command'],
            'args': self.diagnostics['args'],
            'cwd': self.diagnostics['cwd'],
            'url': self.diagnostics['url'],
            'pid': connection.pid,
            'spawns': self.diagnostics['spawns'],
            'droppedArguments': filtered['dropped'],
            'badLines': list(self.diagnostics['badLines']),
            'stderrTail': self.diagnostics['stderr'][-5:],
            'events': self.diagnostics['events'][-24:],
        }
        return internal

    def list_tools(self):
        """列举工具（供适配器做握手自检）。"""
        entry = self._acquire()
        return {
            'tools': entry['connection'].list_tools(),
            'handshake': entry['connection'].init_result,
            'diagnostics': self.diagnostics,
        }

    def close(self):
        """释放本实例持有的那一条引用。"""
        with self._lock:
            if self._released:
                return
            self._released = True
            held = self._held
            self._held = None
        if held is None:
            return
        with REGISTRY_LOCK:
            held['refs'] -= 1
            remaining = held['refs']
            if remaining <= 0 and REGISTRY.get(self._descriptor['key']) is held:
                REGISTRY.pop(self._descriptor['key'], None)
        if remaining <= 0:
            held['connection'].close()

    def describe(self):
        """返回通道的静态描述。"""
        return {
            'transport': self._descriptor['transport'],
            'command': self._descriptor.get('commandText'),
            'args': self.diagnostics['args'],
            'cwd': self.diagnostics['cwd'],
            'url': self._descriptor.get('url'),
        }


def create_mcp_channel(options=None):
    """
    创建 MCP 通道。

    两种入参形态：
      1. options 里给 server：plan.mcpServers 的条目（已锚定、env 已合并），直接使用；
      2. options 里给 channel_config：原始接入描述，配合 path_roots 等环境事实归一化。
    """
    settings = options if is_plain_object(options) else {}
    logger = settings.get('logger')
    if is_plain_object(settings.get('server')):
        descriptor = descriptor_from_server(settings['server'], settings)
    else:
        descriptor = normalize_server_config(settings.get('channel_config'), settings)
    return McpChannel(descriptor, logger)


def shutdown_all():
    """关闭全部已登记的连接（宿主卸载时必须调），返回关闭的连接数。"""
    with REGISTRY_LOCK:
        entries = list(REGISTRY.values())
        REGISTRY.clear()
    for entry in entries:
        try:
            entry['connection'].close()
        except McpChannelError:
            # 关闭失败不该阻止其他连接释放。
            pass
    return len(entries)


def active_connection_count():
    """当前登记了几条连接（测试与诊断用）。"""
    with REGISTRY_LOCK:
        return len(REGISTRY)


def directory_of(executable):
    """供适配器给子进程补目录用：返回一个可执行文件所在的目录（不读盘）。"""
    return os.path.dirname(executable if isinstance(executable, str) else '')

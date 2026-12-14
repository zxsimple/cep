"""
CLI 通道（channels/cli）：把 Provider 的访问能力当成一个外部命令来接。

【为什么 CLI 也算一种能力供给方式】
不是每个 Provider 都愿意或能够提供 MCP 服务端。有的团队只给了一个只读命令行工具
（自己的取数脚本、某个平台的官方 CLI），那就是它提供访问能力的方式。强行要求所有
Provider 都包装成 MCP，等价于要求它们为 SDK 改造自己——这与「给接入方式」的方向相反。
因此 Profile 可以下发 channel 为 cli 加 channel_config（command 与 args_template），
由本执行器按占位符把工具参数拼进命令行、执行、再把标准输出的 JSON 转成片段。

【安全边界】
本通道只做「拼参数并执行一条声明过的命令」，绝不接受模型临时指定的命令：
command 与 args_template 都来自 Profile 编译产物，模型能影响的只有被替换进占位符的
参数值。一个能执行任意命令的通道，等于把宿主主机的 shell 交给了模型。

【标准输出必须是 JSON】
命令的标准输出按 JSON 解析：Provider 的 CLI 只要能吐结构化结果，就不必为它写适配代码。
解析失败时把原文放进错误信息，而不是假装成功返回空结果——「命令跑出非 JSON」几乎总是
拼错了子命令或把诊断信息打到了标准输出，原文是唯一能让人当场定位的信息。

【DECISIONS D3】
env 只由 channel_config.env 的字符串值加 options.provider_env 合并，不继承宿主环境。
PATH 由适配器显式补，SDK 不替它猜。

【DECISIONS D4】
参数模板一律不做路径拼接：它们是命令行开关，不是路径。命令本身只有「像路径的」
相对命令才按 root_hint 锚定，裸命令名交还给 PATH。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import json
import re
import shutil
import subprocess
import time

from ..errors import CliConfigError, CliExecutionError, CliOutputError, is_plain_object
from ..paths import anchor_path, is_absolute_like, looks_like_path

# 默认执行上限：命令行工具常带网络往返，比 MCP 的默认值给宽一点。
DEFAULT_TIMEOUT_MS = 20000

# 截断原文的长度上限：错误信息要能贴进日志，不能把整份输出都塞进去。
RAW_LIMIT = 2000

# 裸名 node 的候选写法。
NODE_COMMAND_NAMES = ('node', 'nodejs')

# 占位符的合法形态。
_PLACEHOLDER_PATTERN = re.compile(r'^\{[A-Za-z_][A-Za-z0-9_]*\}$')

# 模板里所有花括号候选。
_PLACEHOLDER_CANDIDATE_PATTERN = re.compile(r'\{[^{}]*\}')

# 单个占位符的匹配。
_PLACEHOLDER_REPLACE_PATTERN = re.compile(r'\{([A-Za-z_][A-Za-z0-9_]*)\}')


def _is_non_empty_string(value):
    """判断一个值是不是非空字符串。"""
    return isinstance(value, str) and value.strip() != ''


def _describe_cause(cause):
    """把任意抛出物渲染成一句话。"""
    return type(cause).__name__ + '：' + str(cause)


def tail(text, limit):
    """
    截断长文本，保留尾部（尾部通常是真正的错误原因）。
    """
    value = text if isinstance(text, str) else ('' if text is None else str(text))
    if len(value) <= limit:
        return value
    return '…（前 ' + str(len(value) - limit) + ' 字符已截断）' + value[len(value) - limit:]


def expand_template(template, values):
    """
    把占位符替换成工具参数。

    占位符写法是花括号加参数名。取值规则：字符串原样；数字与布尔转字符串；
    数组用英文逗号连接；对象 JSON 序列化；未声明则抛错，不替换成空串。

    未知占位符必须抛错：替换成空串的后果是命令照样执行、只是少了那一条约束，
    于是拿到一份看起来正常但口径不对的结果——没有任何报错，结论却是错的。

    非法占位符名同样抛错，且必须在替换之前扫：参数值本身可能是对象的 JSON 序列化
    （含花括号），替换之后再扫会把正常值误判成残留占位符。
    """
    source = template if isinstance(template, str) else str(template)
    available = values if is_plain_object(values) else {}

    for candidate in _PLACEHOLDER_CANDIDATE_PATTERN.findall(source):
        if _PLACEHOLDER_PATTERN.match(candidate) is not None:
            continue
        raise CliConfigError(
            'CLI 参数模板里有无法解析的占位符：' + candidate +
            '。占位符只允许字母或下划线开头、仅含字母数字下划线，例如 {measure}。' +
            '把非法名原样传给命令等于让命令少一条约束却照常执行。'
        )

    def _replace(match):
        name = match.group(1)
        if name not in available or available[name] is None:
            keys = '、'.join(available.keys()) if len(available) > 0 else '（空）'
            raise CliConfigError(
                'CLI 参数模板里的占位符 ' + match.group(0) + ' 没有对应的取值。' +
                '本次可用的取值是：' + keys + '。' +
                '替换成空串会让命令少一条约束却照常执行，因此这里直接报错。'
            )
        value = available[name]
        if isinstance(value, list):
            return ','.join(_to_text(item) for item in value)
        if isinstance(value, dict):
            return json.dumps(value, ensure_ascii=False, separators=(',', ':'))
        return _to_text(value)

    return _PLACEHOLDER_REPLACE_PATTERN.sub(_replace, source)


def _to_text(value):
    """把标量渲染成命令行里的字符串，与 JS 的 String() 口径一致。"""
    if value is None:
        return 'null'
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    if isinstance(value, (int, float)):
        from ..canonical import number_text

        return number_text(value)
    return str(value)


def expand_args_template(args_template, values):
    """
    把参数模板展开成真正要执行的参数数组。

    支持数组（每个元素一个参数）与字符串（按空白切分）两种写法。字符串先切分再替换，
    因此参数值本身带空格也不会被切碎——反过来先替换再切分就会把含空格的值拆成两个参数。
    """
    if args_template is None:
        return []
    if isinstance(args_template, list):
        return [expand_template(item, values) for item in args_template if isinstance(item, str)]
    if isinstance(args_template, str):
        parts = [] if args_template.strip() == '' else re.split(r'\s+', args_template.strip())
        return [expand_template(item, values) for item in parts]
    raise CliConfigError(
        'CLI 通道的 args_template 必须是字符串数组或字符串，收到 ' + json.dumps(args_template, ensure_ascii=False) + '。'
    )


def to_internal_result(parsed, latency_ms):
    """
    把命令标准输出的 JSON 转成 SDK 的内部片段结构。

    认得三种形态：对象里带 fragments 数组；顶层就是数组；其它对象或标量当成一条无来源片段。
    """
    measured = latency_ms if isinstance(latency_ms, (int, float)) and not isinstance(latency_ms, bool) else 0
    if isinstance(parsed, list):
        return {'fragments': parsed, 'filteredOut': 0, 'warnings': [], 'latencyMs': measured}
    if is_plain_object(parsed):
        fragments = parsed.get('fragments') if isinstance(parsed.get('fragments'), list) else None
        if isinstance(parsed.get('filteredOut'), (int, float)) and not isinstance(parsed.get('filteredOut'), bool):
            filtered_out = parsed['filteredOut']
        elif isinstance(parsed.get('filtered_out'), (int, float)) and not isinstance(parsed.get('filtered_out'), bool):
            filtered_out = parsed['filtered_out']
        else:
            filtered_out = 0
        warnings = [str(item) for item in parsed['warnings']] if isinstance(parsed.get('warnings'), list) else []
        if fragments is not None:
            return {'fragments': fragments, 'filteredOut': filtered_out, 'warnings': warnings, 'latencyMs': measured}
        text = json.dumps(parsed, ensure_ascii=False, separators=(',', ':'))
        return {
            'fragments': [{'content': text, 'source_uri': None}],
            'filteredOut': filtered_out,
            'warnings': warnings,
            'latencyMs': measured,
        }
    return {
        'fragments': [{'content': _to_text(parsed), 'source_uri': None}],
        'filteredOut': 0,
        'warnings': [],
        'latencyMs': measured,
    }


def run_command(spec):
    """
    执行一次外部命令并收集输出。

    超时用强杀而不是终止信号：终止信号可能被程序忽略，而超时这条路径存在的意义
    就是「无论它愿不愿意都必须结束」。
    """
    command = spec.get('command')
    args = spec.get('args') if isinstance(spec.get('args'), list) else []
    env = spec.get('env') if is_plain_object(spec.get('env')) else {}
    cwd = spec.get('cwd') if _is_non_empty_string(spec.get('cwd')) else None
    timeout_ms = spec.get('timeoutMs') if isinstance(spec.get('timeoutMs'), (int, float)) else DEFAULT_TIMEOUT_MS
    try:
        completed = subprocess.run(
            [command] + args,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            cwd=cwd,
            env=env,
            timeout=timeout_ms / 1000.0,
            check=False,
        )
    except subprocess.TimeoutExpired as cause:
        stdout = cause.stdout.decode('utf-8', 'replace') if isinstance(cause.stdout, bytes) else (cause.stdout or '')
        stderr = cause.stderr.decode('utf-8', 'replace') if isinstance(cause.stderr, bytes) else (cause.stderr or '')
        return {'stdout': stdout, 'stderr': stderr, 'exitCode': -1, 'signal': None, 'timedOut': True}
    except OSError as cause:
        return {
            'stdout': '',
            'stderr': _describe_cause(cause),
            'exitCode': -1,
            'signal': None,
            'timedOut': False,
        }
    return {
        'stdout': completed.stdout.decode('utf-8', 'replace'),
        'stderr': completed.stderr.decode('utf-8', 'replace'),
        'exitCode': completed.returncode,
        'signal': None,
        'timedOut': False,
    }


class CliChannel:
    """CLI 通道实例：按 Profile 声明的命令与模板执行，并留下诊断。"""

    def __init__(self, settings, config, command, cwd, args_template, env, timeout_ms, defaults, logger):
        self._settings = settings
        self._config = config
        self._command = command
        self._cwd = cwd
        self._args_template = args_template
        self._env = env
        self._timeout_ms = timeout_ms
        self._defaults = defaults
        self._logger = logger
        self.diagnostics = {'runs': [], 'command': command, 'cwd': cwd}

    def invoke(self, tool_name, args):
        """执行一次命令并返回内部结果。"""
        values = dict(self._defaults)
        if is_plain_object(args):
            values.update(args)
        values['tool'] = '' if tool_name is None else str(tool_name)
        argv = expand_args_template(self._args_template, values)

        started_at = time.time()
        outcome = run_command({
            'command': self._command,
            'args': argv,
            'cwd': self._cwd,
            'env': self._env,
            'timeoutMs': self._timeout_ms,
        })
        latency_ms = (time.time() - started_at) * 1000

        record = {
            'command': self._command,
            'args': argv,
            'exitCode': outcome['exitCode'],
            'signal': outcome['signal'],
            'timedOut': outcome['timedOut'],
            'stderrTail': tail(outcome['stderr'], 500),
        }
        self.diagnostics['runs'].append(record)
        if is_plain_object(self._logger) and callable(self._logger.get('info')):
            self._logger['info'](
                'CLI 通道执行：' + self._command + ' ' + ' '.join(argv) + '（退出码 ' + str(outcome['exitCode']) + '）'
            )

        if outcome['timedOut'] is True:
            raise CliExecutionError(
                'CLI 通道执行超时（' + str(self._timeout_ms) + ' ms），已终止进程：' +
                self._command + ' ' + ' '.join(argv) +
                ('' if outcome['stderr'].strip() == '' else '。stderr 原文：' + tail(outcome['stderr'], RAW_LIMIT)),
                record,
            )

        if outcome['exitCode'] != 0:
            stdout_text = '（空）' if outcome['stdout'].strip() == '' else tail(outcome['stdout'], RAW_LIMIT)
            stderr_text = '（空）' if outcome['stderr'].strip() == '' else tail(outcome['stderr'], RAW_LIMIT)
            raise CliExecutionError(
                'CLI 通道命令以非零退出码结束（' + str(outcome['exitCode']) + '）：' +
                self._command + ' ' + ' '.join(argv) +
                '。stdout 原文：' + stdout_text + '。stderr 原文：' + stderr_text,
                record,
            )

        try:
            parsed = json.loads(outcome['stdout'])
        except ValueError as cause:
            stdout_text = '（空）' if outcome['stdout'].strip() == '' else tail(outcome['stdout'], RAW_LIMIT)
            details = dict(record)
            details['raw'] = outcome['stdout']
            raise CliOutputError(
                'CLI 通道的 stdout 不是合法 JSON：' + _describe_cause(cause) +
                '。stdout 原文：' + stdout_text + '。命令：' + self._command + ' ' + ' '.join(argv),
                details,
            )

        internal = to_internal_result(parsed, latency_ms)
        internal['diagnostics'] = {
            'command': self._command,
            'args': argv,
            'cwd': self._cwd,
            'exitCode': outcome['exitCode'],
            'stderrTail': tail(outcome['stderr'], 500),
        }
        return internal

    def close(self):
        """CLI 通道按次执行、不持有长连接，因此没有需要释放的资源。"""
        return None

    def describe(self):
        """返回通道的静态描述。"""
        return {'command': self._command, 'cwd': self._cwd, 'argsTemplate': self._args_template}


def create_cli_channel(options=None):
    """
    创建 CLI 通道。

    options 读 server、channel_config、path_roots、root_override、default_root、
    node_executable、provider_env、default_arguments、timeout_ms、logger、cwd。
    """
    settings = options if is_plain_object(options) else {}
    logger = settings.get('logger')
    server = settings.get('server') if is_plain_object(settings.get('server')) else None
    if server is None:
        config = settings.get('channel_config') if is_plain_object(settings.get('channel_config')) else {}
    else:
        raw_config = settings.get('channel_config')
        config = {
            'command': server.get('command'),
            'args_template': server.get('argsTemplate'),
            'env': {} if raw_config is None else raw_config.get('env'),
        }

    command_text = config.get('command').strip() if isinstance(config.get('command'), str) else ''
    if command_text == '':
        raise CliConfigError(
            'CLI 通道需要 channel_config.command（要执行的程序），当前为空。' +
            'CLI 通道只执行 Profile 声明过的命令，不接受模型临时指定的命令。'
        )

    if server is None:
        root = _resolve_root(config.get('root_hint'), settings)
    else:
        root = None
    node_executable = settings.get('node_executable').strip() if _is_non_empty_string(settings.get('node_executable')) else ''

    command = command_text
    if command_text in NODE_COMMAND_NAMES:
        if node_executable != '':
            command = node_executable
        else:
            # 执行器允许这一处环境依赖：裸名 node 由 PATH 解析。
            # 接入计划（纯函数）不做这件事，它必须把解析结果当作环境事实传进来。
            command = shutil.which(command_text) or command_text
    elif root is not None and is_absolute_like(command) is False and looks_like_path(command):
        command = anchor_path(command, root)

    declared_cwd = config.get('cwd').strip() if _is_non_empty_string(config.get('cwd')) else ''
    if declared_cwd != '':
        cwd = anchor_path(declared_cwd, root)
    elif _is_non_empty_string(settings.get('cwd')):
        cwd = settings.get('cwd').strip()
    else:
        cwd = root

    env = _merge_env(config.get('env'), settings.get('provider_env'))
    if isinstance(settings.get('timeout_ms'), (int, float)) and not isinstance(settings.get('timeout_ms'), bool):
        timeout_ms = settings['timeout_ms']
    elif isinstance(config.get('timeout_ms'), (int, float)) and not isinstance(config.get('timeout_ms'), bool):
        timeout_ms = config['timeout_ms']
    else:
        timeout_ms = DEFAULT_TIMEOUT_MS
    defaults = settings.get('default_arguments') if is_plain_object(settings.get('default_arguments')) else {}
    args_template = [] if config.get('args_template') is None else config.get('args_template')

    return CliChannel(settings, config, command, cwd, args_template, env, timeout_ms, defaults, logger)


def _merge_env(declared_env, provider_env):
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


def _resolve_root(root_hint, settings):
    """解析 root_hint 到绝对目录；没有声明时返回默认根。"""
    if _is_non_empty_string(settings.get('root_override')):
        return settings['root_override'].strip()
    key = root_hint.strip() if isinstance(root_hint, str) else ''
    if key == '':
        return settings['default_root'].strip() if _is_non_empty_string(settings.get('default_root')) else None
    path_roots = settings.get('path_roots') if is_plain_object(settings.get('path_roots')) else None
    if path_roots is not None and _is_non_empty_string(path_roots.get(key)):
        return path_roots[key].strip()
    from ..errors import McpConfigError

    available = '（当前未提供任何根目录）' if path_roots is None else (
        '（当前可用口令：' + '、'.join(str(item) for item in path_roots.keys()) + '）'
    )
    raise McpConfigError(
        'CLI 通道不认识 root_hint ' + json.dumps(key, ensure_ascii=False) + '：' +
        '执行器没有内置的根目录映射，请由适配器通过 options.path_roots 传入 ' + available + '。' +
        'root_hint 用来把 channel_config 里的相对路径锚定到某个根，认不出来就无法确定要启动哪个程序。'
    )

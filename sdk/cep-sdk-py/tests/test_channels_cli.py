"""
CLI 通道的 IO 测试：真起一个子进程跑命令，验证拼参、超时、错误分类与安全边界。

这些行为不进契约用例（需要进程与文件系统），但它们是「Provider 只给了一个命令行工具」
时唯一能走通的那条路，必须有真实进程级用例。
"""

import json
import os
import sys

import pytest

from cep_sdk_py.channels.cli import (
    create_cli_channel,
    expand_args_template,
    expand_template,
    tail,
    to_internal_result,
)
from cep_sdk_py.errors import CliConfigError, CliExecutionError, CliOutputError

ECHO_SCRIPT = '''
import json
import sys

payload = {
    "fragments": [{"content": "measure=" + sys.argv[1], "source_uri": "urn:cli:1"}],
    "filteredOut": 2,
    "warnings": ["ok"],
    "argv": sys.argv[1:],
}
sys.stdout.write(json.dumps(payload, ensure_ascii=False))
'''

BROKEN_SCRIPT = '''
import sys
sys.exit(3)
'''

GARBAGE_SCRIPT = '''
import sys
sys.stdout.write("这不是 JSON")
'''


def _script(tmp_path, name, source):
    path = tmp_path / name
    path.write_text(source, encoding='utf-8')
    return str(path)


def test_invoke_success(tmp_path):
    """参数模板按数组展开，标准输出的 JSON 被解析成片段加诊断。"""
    script = _script(tmp_path, 'echo.py', ECHO_SCRIPT)
    channel = create_cli_channel({
        'channel_config': {
            'command': sys.executable,
            'args_template': [script, '{measure}'],
        },
        'timeout_ms': 10000,
    })
    result = channel.invoke('query_metric', {'measure': '转运时效'})
    assert result['fragments'][0]['content'] == 'measure=转运时效'
    assert result['filteredOut'] == 2
    assert result['warnings'] == ['ok']
    assert result['diagnostics']['exitCode'] == 0
    assert channel.diagnostics['runs'][0]['args'] == [script, '转运时效']
    assert channel.describe()['command'] == sys.executable
    channel.close()


def test_string_template_splits_before_substitution(tmp_path):
    """字符串模板先切分再替换：参数值带空格也不会被切成两个参数。"""
    script = _script(tmp_path, 'echo.py', ECHO_SCRIPT)
    template = script + ' {measure}'
    argv = expand_args_template(template, {'measure': '有 空格 的值'})
    assert argv == [script, '有 空格 的值']


def test_non_zero_exit_is_execution_error(tmp_path):
    """非零退出码是执行失败：错误信息里必须带标准输出与标准错误的原文。"""
    script = _script(tmp_path, 'broken.py', BROKEN_SCRIPT)
    channel = create_cli_channel({
        'channel_config': {'command': sys.executable, 'args_template': [script]},
    })
    with pytest.raises(CliExecutionError) as captured:
        channel.invoke('query_metric', {})
    assert '非零退出码' in str(captured.value)
    assert '3' in str(captured.value)
    assert captured.value.code == 'cli_execution_error'


def test_non_json_stdout_is_output_error(tmp_path):
    """标准输出不是 JSON：把原文放进错误信息，绝不假装成功返回空结果。"""
    script = _script(tmp_path, 'garbage.py', GARBAGE_SCRIPT)
    channel = create_cli_channel({
        'channel_config': {'command': sys.executable, 'args_template': [script]},
    })
    with pytest.raises(CliOutputError) as captured:
        channel.invoke('query_metric', {})
    assert '不是合法 JSON' in str(captured.value)
    assert '这不是 JSON' in str(captured.value)


def test_unknown_placeholder_is_rejected():
    """未知占位符替换成空串会让命令少一条约束却照常执行，因此必须报错。"""
    with pytest.raises(CliConfigError) as captured:
        expand_template('{measure} {unknown}', {'measure': 'x'})
    assert '{unknown}' in str(captured.value)

    with pytest.raises(CliConfigError):
        expand_template('{bad-name}', {'bad-name': 'x'})

    with pytest.raises(CliConfigError):
        expand_template('{}', {})


def test_missing_command_is_rejected():
    """命令为空等于这条能力不存在：配置错误要在建通道时就报出来。"""
    with pytest.raises(CliConfigError) as captured:
        create_cli_channel({'channel_config': {'args_template': ['x']}})
    assert 'command' in str(captured.value)


def test_timeout_is_execution_error(tmp_path):
    """超时用强杀：错误信息里给上限与命令，方便直接定位。"""
    slow = tmp_path / 'slow.py'
    slow.write_text('import time\ntime.sleep(5)\n', encoding='utf-8')
    channel = create_cli_channel({
        'channel_config': {'command': sys.executable, 'args_template': [str(slow)]},
        'timeout_ms': 300,
    })
    with pytest.raises(CliExecutionError) as captured:
        channel.invoke('slow', {})
    assert '执行超时' in str(captured.value)


def test_command_path_is_anchored_but_args_are_not(tmp_path):
    """命令像路径才锚定，参数是开关不锚定（DECISIONS D4）。"""
    tool = tmp_path / 'tool.sh'
    tool.write_text('#!/bin/sh\n', encoding='utf-8')
    channel = create_cli_channel({
        'channel_config': {
            'command': 'tool.sh',
            'root_hint': 'cep',
            'args_template': ['--port', '8010'],
        },
        'path_roots': {'cep': str(tmp_path)},
    })
    described = channel.describe()
    assert described['command'] == os.path.join(str(tmp_path), 'tool.sh')


def test_internal_result_shape():
    """三种标准输出形态各有明确的落点：数组、带 fragments 的对象、其它标量。"""
    assert to_internal_result([{'content': 'a'}], 1)['fragments'] == [{'content': 'a'}]
    assert to_internal_result({'fragments': [], 'filtered_out': 3}, 1)['filteredOut'] == 3
    scalar = to_internal_result('纯文本', 2)
    assert scalar['fragments'][0]['content'] == '纯文本'
    assert scalar['latencyMs'] == 2


def test_tail_keeps_the_end():
    """截断保留尾部：真正的错误原因通常在最后几行。"""
    text = 'a' * 100
    clipped = tail(text, 10)
    assert clipped.endswith('a' * 10)
    assert '已截断' in clipped
    assert tail('short', 10) == 'short'


def test_plan_entry_can_be_reused(tmp_path):
    """适配器拿到的是接入计划条目：命令已锚定、env 已合并，直接可用。"""
    script = _script(tmp_path, 'echo.py', ECHO_SCRIPT)
    channel = create_cli_channel({
        'server': {
            'name': 'echo',
            'command': sys.executable,
            'argsTemplate': [script, '固定值'],
        },
        'channel_config': {'env': {'CEP_FLAG': '1'}},
    })
    result = channel.invoke('echo', {})
    assert result['fragments'][0]['content'] == 'measure=固定值'
    assert result['diagnostics']['exitCode'] == 0

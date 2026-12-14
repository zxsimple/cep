"""
MCP 通道的 IO 测试：真起一个 stdio 服务端，走完握手、列举、调用、关闭。

【为什么用桩服务端而不是真 Provider】
这一层要验证的是协议实现本身：帧的读写、id 匹配、非协议行的容忍、错误分类、
连接的复用与释放。真 Provider 会把这三件事混在一次网络往返里，失败时看不出问题在哪。
"""

import json
import os
import sys

import pytest

from cep_sdk_py.channels.mcp import (
    active_connection_count,
    create_mcp_channel,
    normalize_server_config,
    parse_evidence_text,
    shutdown_all,
    to_internal_result,
)
from cep_sdk_py.errors import McpConfigError, McpToolError, McpTransportError

EVIDENCE_TEXT = (
    '取数结果：provider=metric_platform，用途=时效分析，耗时 12 ms，返回 1 条证据\n'
    '1. [来源 urn:cep:metric:tt:v2 | 版本 v2.3 | 生效 2026-01-01]\n'
    '   转运时效为 12.3 小时。\n'
    '另有 2 条因数据级授权被 Provider 过滤\n'
    '告警：口径版本较旧；建议复核'
)

STUB_SERVER = '''
import json
import sys

EVIDENCE = {evidence!r}

def reply(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\\n")
    sys.stdout.flush()

# 故意先往协议流里写一行非 JSON：现实中第三方服务端常把日志打到标准输出。
sys.stdout.write("启动日志不该出现在协议流\\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if line == "":
        continue
    message = json.loads(line)
    method = message.get("method")
    identifier = message.get("id")
    if method is None:
        continue
    if method == "initialize":
        reply({{"jsonrpc": "2.0", "id": identifier, "result": {{
            "protocolVersion": "2024-11-05",
            "capabilities": {{}},
            "serverInfo": {{"name": "stub", "version": "0.0.1"}},
        }}}})
        continue
    if method.startswith("notifications/"):
        continue
    if method == "tools/list":
        reply({{"jsonrpc": "2.0", "id": identifier, "result": {{"tools": [
            {{
                "name": "query_metric",
                "description": "取指标",
                "inputSchema": {{
                    "type": "object",
                    "properties": {{"measure": {{"type": "string"}}}},
                    "required": ["measure"],
                }},
            }},
            {{
                "name": "search_kb",
                "description": "检索知识库",
                "inputSchema": {{"type": "object", "properties": {{}}}},
            }},
        ]}}}})
        continue
    if method == "tools/call":
        name = message.get("params", {{}}).get("name")
        if name == "search_kb":
            reply({{"jsonrpc": "2.0", "id": identifier, "result": {{
                "content": [{{"type": "text", "text": "知识库原样文本"}}],
                "isError": False,
            }}}})
            continue
        reply({{"jsonrpc": "2.0", "id": identifier, "result": {{
            "content": [{{"type": "text", "text": EVIDENCE}}],
            "isError": False,
        }}}})
        continue
    if method == "shutdown":
        reply({{"jsonrpc": "2.0", "id": identifier, "result": {{}}}})
        continue
    reply({{"jsonrpc": "2.0", "id": identifier, "error": {{"code": -32601, "message": "不支持的方法"}}}})
'''

FAIL_SERVER = '''
import json
import sys

for line in sys.stdin:
    line = line.strip()
    if line == "":
        continue
    message = json.loads(line)
    method = message.get("method")
    identifier = message.get("id")
    if method is None:
        continue
    if method == "initialize":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": identifier, "result": {}}) + "\\n")
        sys.stdout.flush()
        continue
    if method.startswith("notifications/"):
        continue
    sys.stdout.write(json.dumps(
        {"jsonrpc": "2.0", "id": identifier, "error": {"code": -32000, "message": "服务端内部错误"}}
    ) + "\\n")
    sys.stdout.flush()
'''


def _write(tmp_path, name, source):
    path = tmp_path / name
    path.write_text(source, encoding='utf-8')
    return str(path)


def _channel(tmp_path, source, name='stub_server.py', **extra):
    script = _write(tmp_path, name, source)
    options = {
        'channel_config': {
            'transport': 'stdio',
            'command': sys.executable,
            'args': [script],
            'env': {'PATH': os.environ.get('PATH', '')},
        },
        'timeout_ms': 10000,
        'shutdown_timeout_ms': 500,
    }
    options.update(extra)
    return create_mcp_channel(options)


def test_handshake_and_invoke(tmp_path):
    """握手、列举、调用、证据解析、非协议行容忍，一次跑完。"""
    channel = _channel(tmp_path, STUB_SERVER.format(evidence=EVIDENCE_TEXT))
    try:
        result = channel.invoke('query_metric', {'measure': '转运时效', 'unknown': 1})
        assert result['fragments'][0]['source_uri'] == 'urn:cep:metric:tt:v2'
        assert result['fragments'][0]['version'] == 'v2.3'
        assert result['fragments'][0]['valid_from'] == '2026-01-01'
        assert result['fragments'][0]['content'] == '转运时效为 12.3 小时。'
        assert result['filteredOut'] == 2
        assert result['warnings'] == ['口径版本较旧', '建议复核']
        assert result['diagnostics']['droppedArguments'] == ['unknown']
        assert result['handshake']['serverInfo'] == {'name': 'stub', 'version': '0.0.1'}
        assert len(result['diagnostics']['badLines']) == 1
        assert result['diagnostics']['stderrTail'] == []
    finally:
        channel.close()
    assert active_connection_count() == 0


def test_plain_text_result_is_kept_as_single_fragment(tmp_path):
    """认不出证据块的返回也要保留：宁可少解析，也不能丢掉 Provider 真的返回过的内容。"""
    channel = _channel(tmp_path, STUB_SERVER.format(evidence=EVIDENCE_TEXT))
    try:
        result = channel.invoke('search_kb', {})
        assert result['fragments'][0]['content'] == '知识库原样文本'
        assert result['fragments'][0]['fragment_id'] == 'mcp-text-1'
    finally:
        channel.close()


def test_missing_tool_is_business_error(tmp_path):
    """工具名不存在是调用方错误：错误信息里要列出服务端实际提供的工具。"""
    channel = _channel(tmp_path, STUB_SERVER.format(evidence=EVIDENCE_TEXT))
    try:
        with pytest.raises(McpToolError) as captured:
            channel.invoke('not_exists', {})
        assert 'query_metric' in str(captured.value)
        assert 'search_kb' in str(captured.value)
    finally:
        channel.close()


def test_missing_required_argument_is_rejected(tmp_path):
    """必填参数缺失不替模型猜：猜错的口径会直接进结论。"""
    channel = _channel(tmp_path, STUB_SERVER.format(evidence=EVIDENCE_TEXT))
    try:
        with pytest.raises(McpToolError) as captured:
            channel.invoke('query_metric', {})
        assert 'measure' in str(captured.value)
    finally:
        channel.close()


def test_protocol_error_becomes_transport_error(tmp_path):
    """服务端返回协议错误时抛通道错误，且保留错误码。"""
    channel = _channel(tmp_path, FAIL_SERVER, name='fail_server.py')
    try:
        with pytest.raises(McpTransportError) as captured:
            channel.invoke('query_metric', {'measure': 'x'})
        assert '协议错误' in str(captured.value)
    finally:
        channel.close()
    shutdown_all()


def test_connection_is_reused_by_key(tmp_path):
    """同一份服务端描述只起一个进程：注册表按描述键复用。"""
    channel_a = _channel(tmp_path, STUB_SERVER.format(evidence=EVIDENCE_TEXT))
    channel_b = _channel(tmp_path, STUB_SERVER.format(evidence=EVIDENCE_TEXT))
    try:
        channel_a.invoke('search_kb', {})
        channel_b.invoke('search_kb', {})
        assert active_connection_count() == 1
        channel_a.close()
        assert active_connection_count() == 1
        channel_b.close()
        assert active_connection_count() == 0
    finally:
        shutdown_all()


def test_normalize_server_config_validates():
    """传输与必填项在归一化阶段就拒绝，不产出一个永远连不上的条目。"""
    with pytest.raises(McpConfigError) as captured:
        normalize_server_config({'transport': 'sse'})
    assert 'stdio' in str(captured.value) and 'http' in str(captured.value)

    with pytest.raises(McpConfigError):
        normalize_server_config({'transport': 'http'})

    with pytest.raises(McpConfigError):
        normalize_server_config({'transport': 'stdio'})

    descriptor = normalize_server_config({
        'transport': 'stdio',
        'command': 'node',
        'args': ['--port', '8010', 'x.js'],
        'root_hint': 'cep',
        'env': {'A': '1', 'B': 2, 'C': ''},
    }, {'path_roots': {'cep': '/repo'}, 'provider_env': {'B': 'override'}})
    assert descriptor['command'].endswith('node')
    assert descriptor['args'] == ['--port', '8010', '/repo/x.js']
    assert descriptor['env'] == {'A': '1', 'B': 'override'}
    assert 'root_hint' not in descriptor['key']


def test_parse_evidence_text_edge_cases():
    """解析器的空输入与纯文本回落。"""
    empty = parse_evidence_text('')
    assert empty == {'fragments': [], 'filteredOut': 0, 'warnings': [], 'header': None}
    assert to_internal_result({'content': [{'type': 'text', 'text': '原样'}]}, 3)['fragments'][0]['content'] == '原样'
    assert to_internal_result({'isError': True}, 0)['fragments'] == []

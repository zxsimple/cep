"""
宿主接线（test_host_wiring）：真连 MCP、真调工具、真回填证据。

【为什么这些测试要真起进程】
「翻译出来的配置对不对」用替身能测，「翻译出来之后连不连得上」只能真连。本文件起真的
mcp-server 子进程（Node），走真的 JSON-RPC，拿真的 Provider 数据；CEP 服务不在或
PATH 上没有 node 时整组跳过，并在跳过原因里说清楚缺什么——不静默通过。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import asyncio
import os
import socket
import urllib.parse

import pytest

import runtime_agentscope as rsa
from runtime_agentscope import paths

CEP_BASE_URL = os.environ.get('CEP_BASE_URL', 'http://127.0.0.1:8010')
SCENE = os.environ.get('CEP_SCENE', 'timeliness-analysis')
PRINCIPAL = os.environ.get('CEP_PRINCIPAL', 'sub:u-agentscope-test@sf')
SCOPES = 'metric:read:sc,ontology:read:logistics,rag:read:kb'


def cep_reachable():
    """CEP 服务是否可达（只做一次 TCP 连接，不发请求）。"""
    parsed = urllib.parse.urlparse(CEP_BASE_URL)
    host = parsed.hostname or '127.0.0.1'
    port = parsed.port or 80
    try:
        with socket.create_connection((host, port), timeout=0.5):
            return True
    except OSError:
        return False


NODE = paths.resolve_node_executable()
SKIP_REASON = ''
if NODE is None:
    SKIP_REASON = 'PATH 上找不到 node'
elif not cep_reachable():
    SKIP_REASON = 'CEP 服务不可达（127.0.0.1:8010）'

pytestmark = pytest.mark.skipif(SKIP_REASON != '', reason=SKIP_REASON or '环境可用')


def make_runtime():
    """建一个指向真 CEP 的运行时。"""
    return rsa.AgentScopeRuntime({
        'home': os.path.join(paths.RUNTIME_ROOT, 'tests', '.tmp-home'),
        'cepBaseUrl': CEP_BASE_URL,
        'scene': SCENE,
        'principal': PRINCIPAL,
        'scopes': SCOPES.split(','),
        'providerEnv': {
            'CEP_BASE_URL': CEP_BASE_URL,
            'CEP_PRINCIPAL': PRINCIPAL,
            'CEP_SCOPES': SCOPES,
        },
        'nodeExecutable': NODE,
    })


def run_async(coroutine):
    """在同步测试里跑一段协程（不引入 pytest-asyncio 依赖）。"""
    return asyncio.run(coroutine)


def test_listed_tools_match_allowed_tools():
    """AgentScope 列出的工具名与接入计划的白名单逐字相同。"""
    async def scenario():
        runtime = make_runtime()
        try:
            context = await runtime.mount()
            listed = []
            for client in runtime._clients.values():
                listed.extend(item.name for item in await client.list_tools())
            return sorted(listed), sorted(context['plan']['allowedTools'])
        finally:
            await runtime.close()

    listed, allowed = run_async(scenario())
    assert listed == allowed
    assert listed != []


def test_direct_invoke_returns_evidence_with_source_uri():
    """直调工具拿到带 source_uri 的证据。"""
    async def scenario():
        runtime = make_runtime()
        try:
            await runtime.mount()
            return await runtime.invoke(
                'mcp__metric_platform__query_metric',
                {'measure': '转运时效', 'definition_version': 'v2.3'},
            )
        finally:
            await runtime.close()

    result = run_async(scenario())
    assert result['args'] == {'measure': '转运时效', 'definition_version': 'v2.3'}
    assert result['evidence'], '工具结果里没有 source_uri'
    assert all('://' in uri for uri in result['evidence'])


def test_agent_turn_feeds_tool_result_back_with_evidence():
    """完整一轮：Agent 发工具调用 → 结果回填 → 证据出现在上下文里。"""
    from agentscope.message import Msg, TextBlock

    async def scenario():
        runtime = make_runtime()
        try:
            await runtime.mount()
            model = rsa.ScriptedChatModel(
                tool_name='mcp__metric_platform__query_ontology',
                tool_args={},
            )
            agent = await runtime.create_agent(model, task='转运时效归因')
            reply = await agent.reply(Msg(
                name='user', role='user',
                content=[TextBlock(text='华南区域有哪些转运中心？')],
            ))
            return model, reply
        finally:
            await runtime.close()

    model, reply = run_async(scenario())
    assert model.calls == 2, '模型应当被调用两轮（发工具调用、收结果再回答）'
    assert model.evidence, '对话上下文里没有证据地址，结果没有回填'
    assert 'onto://' in str(reply.get_text_content())


def test_unlisted_tool_is_denied_before_any_call():
    """白名单闸门在真运行时里同样生效。"""
    async def scenario():
        runtime = make_runtime()
        try:
            await runtime.mount()
            with pytest.raises(rsa.ToolNotAllowedError):
                await runtime.invoke('mcp__metric_platform__drop_table', {})
        finally:
            await runtime.close()

    run_async(scenario())


def test_ledger_record_lands_on_disk(tmp_path):
    """挂载后能落一条账本记录，且落盘文件只有一行。"""
    async def scenario():
        runtime = make_runtime()
        runtime.ledger_root = str(tmp_path)
        try:
            await runtime.mount()
            return runtime.record(outcome='success', turns={'messages': 2, 'toolCalls': 1, 'toolResults': 1})
        finally:
            await runtime.close()

    written = run_async(scenario())
    assert os.path.exists(written['path'])
    with open(written['path'], 'r', encoding='utf-8') as handle:
        assert len(handle.read().splitlines()) == 1
    assert written['record']['outcome'] == 'success'


def test_selfcheck_reports_decoupled_after_mount():
    """挂载后四项自检全真，且挂载后没有新的上下文请求。"""
    async def scenario():
        runtime = make_runtime()
        try:
            await runtime.mount()
            return runtime.selfcheck()
        finally:
            await runtime.close()

    report = run_async(scenario())
    assert report['decoupled'] is True
    assert [item['name'] for item in report['checks']] == [
        'mounted',
        'spec_hash_present',
        'no_context_refetch_after_mount',
        'constraints_localized',
    ]
    assert report['requestCount'] == 1

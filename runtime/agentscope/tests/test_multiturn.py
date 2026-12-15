"""
多轮会话（test_multiturn）：用户能否在同一个 Agent 上连续追问。

【要锁住的缺陷】
改造前每次 create_agent 都新建一个 AgentState，上一轮的 Msg 一条都不在下一轮的
上下文里。后果是「能连发消息」但不叫对话：第二轮看不到第一轮说过的话，追问
「刚才那个 3.2 天是怎么算的」必然答不上；能撑住的只是 systemPrompt 里固化下来的
口径三键（measure／definition_version／valid_from），那是「不答错口径」，不是
「接着上一句说」。

【本文件断言什么】
  A. 单元层（不联网、不起子进程）：
     A1. 默认 keep_history=False 时每次都是新 Agent，不共享上下文；
     A2. 复用时入参中间件的任务文本必须换成本轮的（否则 {task} 填的是上一轮的问题）；
     A3. attach_context 换上下文时缓存作废——跨场景不可能复用旧 Agent；
     A4. close 之后缓存也作废，不会复用一个所有工具都连不上的 Agent。
  B. 接线层（真连 MCP，缺 node 或 CEP 不可达时整组跳过）：
     B1. keep_history=True 时第二轮拿到的就是第一轮那个 Agent；
     B2. 第二轮 reply 时上下文里仍有第一轮的用户原话；
     B3. 第三轮同样能接上（不是只有第二轮特殊）。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import asyncio
import os
import socket
import urllib.parse

import pytest
from agentscope.message import Msg, TextBlock

import runtime_agentscope as rsa
from runtime_agentscope import paths

CEP_BASE_URL = os.environ.get('CEP_BASE_URL', 'http://127.0.0.1:8010')
SCENE = os.environ.get('CEP_SCENE', 'timeliness-analysis')
PRINCIPAL = os.environ.get('CEP_PRINCIPAL', 'sub:u-agentscope-multiturn@sf')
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

needs_real_mcp = pytest.mark.skipif(SKIP_REASON != '', reason=SKIP_REASON or '环境可用')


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


def empty_plan():
    """
    一份没有任何接入点的计划。

    单元层只关心「Agent 与上下文复不复用」，不需要工具；留空接入点才能既不起子进程、
    又不欠一份 MCP 连接（否则 create_toolkit 会因为「接入点没有连接」直接报错）。
    """
    return {
        'profileName': 'demo-scene',
        'specVersion': '1.0.0',
        'specHash': 'sha256:demo',
        'systemPrompt': '## role\n你是时效分析助手。\n',
        'stableSections': [{'section': 'role', 'content': '你是时效分析助手。'}],
        'mcpServers': {},
        'allowedTools': [],
        'skills': [],
        'cliTools': [],
        'toolArguments': {},
        'deniedTools': [],
        'warnings': [],
        'debugEndpoint': None,
    }


def offline_context(profile, plan):
    """手搭一份挂载上下文：单元层断言不需要网络与子进程。"""
    return {
        'profile': profile,
        'plan': plan,
        'systemPrompt': plan.get('systemPrompt', ''),
        'skillBodies': [],
        'warnings': [],
        'latency': {'resolve': 0.0, 'build': 0.0, 'total': 0.0},
    }


def offline_runtime(profile, scene='demo-scene'):
    """建一个离线运行时：装上空计划的上下文，不建任何 MCP 连接。"""
    runtime = rsa.AgentScopeRuntime({
        'home': os.path.join(paths.RUNTIME_ROOT, 'tests', '.tmp-home'),
    })
    runtime.attach_context(offline_context(profile, empty_plan()), scene)
    runtime._clients = {}
    return runtime


# -- A. 单元层 ---------------------------------------------------------------


def test_default_keeps_no_history(profile):
    """A1：默认 keep_history=False，两次 create_agent 得到两个互不相干的 Agent。"""
    async def scenario():
        runtime = offline_runtime(profile)
        # 空计划没有接入点，因此不需要任何连接。
        runtime._clients = {}
        model = rsa.ScriptedChatModel()
        first = await runtime.create_agent(model, task='第一轮任务')
        second = await runtime.create_agent(model, task='第二轮任务')
        return first, second

    first, second = run_async(scenario())
    assert first is not second, '默认不该复用：批处理式一轮一答不该背上上一轮的历史'


def test_reuse_retargets_task(profile):
    """A2：复用时中间件的任务文本必须换成本轮的。"""
    async def scenario():
        runtime = offline_runtime(profile)
        runtime._clients = {}
        model = rsa.ScriptedChatModel()
        await runtime.create_agent(model, task='第一轮任务', keep_history=True)
        await runtime.create_agent(model, task='第二轮任务', keep_history=True)
        return runtime._agent_middleware._task

    assert run_async(scenario()) == '第二轮任务', (
        '不换 {task} 就会出现「第三轮调工具，默认参数里填的却是第一轮的问题」'
    )


def test_attach_context_invalidates_cache(profile):
    """A3：换上下文（切场景）后缓存作废，跨场景不可能复用旧 Agent。"""
    async def scenario():
        runtime = offline_runtime(profile)
        runtime._clients = {}
        model = rsa.ScriptedChatModel()
        first = await runtime.create_agent(model, task='时效问题', keep_history=True)
        # 换一份上下文：等价于解析出别的场景并切了过去。
        runtime.attach_context(offline_context(profile, empty_plan()), 'other-scene')
        second = await runtime.create_agent(model, task='客诉问题', keep_history=True)
        return first, second

    first, second = run_async(scenario())
    assert first is not second, '切场景必须重建 Agent：旧 systemPrompt 与工具集不能带进新场景'


def test_close_invalidates_cache(profile):
    """A4：close 之后缓存作废。"""
    async def scenario():
        runtime = offline_runtime(profile)
        runtime._clients = {}
        model = rsa.ScriptedChatModel()
        await runtime.create_agent(model, task='时效问题', keep_history=True)
        await runtime.close()
        return runtime._agent, runtime._agent_middleware

    agent, middleware = run_async(scenario())
    assert agent is None and middleware is None, '连接关了，缓存的 Agent 不该留下'


# -- B. 接线层（真连 MCP） ---------------------------------------------------


@needs_real_mcp
def test_same_agent_across_turns():
    """B1：keep_history=True 时第二轮拿到的就是第一轮那个 Agent。"""
    async def scenario():
        runtime = make_runtime()
        try:
            await runtime.mount()
            model = rsa.ScriptedChatModel(tool_name=None, final_prefix='第一轮：')
            first = await runtime.create_agent(model, task='转运时效归因', keep_history=True)
            await first.reply(Msg(
                name='user', role='user',
                content=[TextBlock(text='华南区域转运时效为什么下降？')],
            ))
            second = await runtime.create_agent(model, task='继续追问', keep_history=True)
            return first, second
        finally:
            await runtime.close()

    first, second = run_async(scenario())
    assert first is second, '复用的语义就是同一个对象，换一个就不是同一次对话'


@needs_real_mcp
def test_previous_turn_visible_in_context():
    """B2：第二轮 reply 时上下文里仍有第一轮的用户原话。"""
    async def scenario():
        runtime = make_runtime()
        try:
            await runtime.mount()
            model = rsa.ScriptedChatModel(tool_name=None, final_prefix='第一轮：')
            agent = await runtime.create_agent(model, task='转运时效归因', keep_history=True)
            await agent.reply(Msg(
                name='user', role='user',
                content=[TextBlock(text='第一轮的原话：华南区域转运时效为什么下降？')],
            ))
            size_after_first = len(agent.state.context)
            # 第二轮用另一个模型实例：它已经调满两轮，不会重放工具调用剧本。
            followup = rsa.ScriptedChatModel(tool_name=None, final_prefix='第二轮：')
            await runtime.create_agent(followup, task='那改善建议呢', keep_history=True)
            await agent.reply(Msg(
                name='user', role='user',
                content=[TextBlock(text='那改善建议呢，按 SOP 该怎么做')],
            ))
            joined = ' '.join(str(item.get_text_content()) for item in agent.state.context)
            return size_after_first, len(agent.state.context), joined
        finally:
            await runtime.close()

    size_after_first, size_after_second, joined = run_async(scenario())
    assert size_after_second > size_after_first, '第二轮必须往同一份上下文里追加，而不是换一份'
    assert '第一轮的原话：华南区域转运时效为什么下降？' in joined, (
        '上一轮的用户原话必须在上下文里——这正是改造前缺的那一环'
    )


@needs_real_mcp
def test_third_turn_still_connected():
    """B3：第三轮同样能接上，不是只有第二轮特殊。"""
    async def scenario():
        runtime = make_runtime()
        try:
            await runtime.mount()
            model = rsa.ScriptedChatModel(tool_name=None, final_prefix='轮次：')
            agent = await runtime.create_agent(model, task='转运时效归因', keep_history=True)
            for text in ('第一句原话：时效为什么下降', '第二句原话：干线具体情况', '第三句原话：那改善建议呢'):
                await runtime.create_agent(model, task=text, keep_history=True)
                await agent.reply(Msg(
                    name='user', role='user',
                    content=[TextBlock(text=text)],
                ))
            joined = ' '.join(str(item.get_text_content()) for item in agent.state.context)
            return joined
        finally:
            await runtime.close()

    joined = run_async(scenario())
    assert '第一句原话：时效为什么下降' in joined, '第三轮不该把第一轮挤掉'
    assert '第三句原话：那改善建议呢' in joined, '本轮自己的话当然也要在'

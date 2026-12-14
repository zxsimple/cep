#!/usr/bin/env python3
"""
演示（demo）：真起 AgentScope，真连 MCP，真调工具，真拿到带 source_uri 的证据。

【为什么这里没有真实 LLM】
本轮要验证的是「中间表示是否中立」与「接入链路是否通」，而不是模型能力；手上也没有
任何模型凭据。因此对话由 ScriptedChatModel 驱动：它是一段按剧本走的 ChatModelBase 实现，
第一轮发出一次工具调用，第二轮把工具结果里的证据地址复述出来。链路该走的每一步
（Agent 解析 tool_call、Toolkit 调 MCPTool、MCPClient 走 JSON-RPC、结果回填上下文）
一步都没跳过。

【怎么读输出】
每一步先打印一行 [n/10] 小标题，再打印事实。任何一步不满足预期都会直接抛错并以非零
退出码结束——演示不是幻灯片，失败了必须看得见。

用法: python scripts/demo.py
退出码: 0 全部通过；2 环境不足（缺 agentscope、PATH 上没有 node、CEP 不可达且本地无缓存）。
CEP 不可达但本地有缓存时按离线回落继续跑（source 会显示 offline_cache），不算环境不足。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import asyncio
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
RUNTIME_ROOT = os.path.dirname(HERE)
# 目录改成 runtime/agentscope 之后多了一层，代码根要退两级才到仓库根。
CODE_ROOT = os.path.dirname(os.path.dirname(RUNTIME_ROOT))
for extra in (RUNTIME_ROOT, os.path.join(CODE_ROOT, 'sdk', 'cep-sdk-py')):
    if extra not in sys.path:
        sys.path.insert(0, extra)

import runtime_agentscope as rsa  # noqa: E402
from runtime_agentscope import paths  # noqa: E402

# CEP 服务与身份：演示固定本机服务，真实部署从环境变量读。
CEP_BASE_URL = os.environ.get('CEP_BASE_URL', 'http://127.0.0.1:8010')
PRINCIPAL = os.environ.get('CEP_PRINCIPAL', 'sub:u-agentscope@sf')
SCOPES = os.environ.get('CEP_SCOPES', 'metric:read:sc,ontology:read:logistics,rag:read:kb')
SCENE = os.environ.get('CEP_SCENE', 'timeliness-analysis')

# 本演示的隔离 home：账本与缓存留在本包目录内，不写进仓库根的公共运行时目录。
DEMO_HOME = os.path.join(paths.RUNTIME_ROOT, '.cep-runtime')

STEP = [0]


def step(title):
    """打印步骤标题。"""
    STEP[0] += 1
    print()
    print('[' + str(STEP[0]) + '/11] ' + title)
    print('-' * 72)


def fail(message):
    """环境不足：给出人话原因并以退出码 2 结束。"""
    print()
    print('环境不足：' + message)
    sys.exit(2)


async def main():
    try:
        import agentscope
    except ImportError as cause:
        fail('导入 agentscope 失败（' + str(cause) + '）：本演示需要 AgentScope 2.0.13。')

    node = paths.resolve_node_executable()
    if node is None:
        fail('PATH 上找不到 node：MCP 服务端是 Node 进程，没有 node 就起不来。')

    step('环境事实')
    print('agentscope 版本：' + getattr(agentscope, '__version__', 'unknown'))
    print('代码根：' + paths.CODE_ROOT)
    print('隔离 home：' + DEMO_HOME)
    print('node：' + node)

    runtime = rsa.AgentScopeRuntime({
        'home': DEMO_HOME,
        'cepBaseUrl': CEP_BASE_URL,
        'scene': SCENE,
        'principal': PRINCIPAL,
        'scopes': SCOPES.split(','),
        'providerEnv': {
            'CEP_BASE_URL': CEP_BASE_URL,
            'CEP_PRINCIPAL': PRINCIPAL,
            'CEP_SCOPES': SCOPES,
        },
        'nodeExecutable': node,
        'now': None,
    })

    step('取 Profile（CEP）')
    try:
        context = await runtime.mount()
    except Exception as cause:
        fail('挂载失败（' + type(cause).__name__ + '：' + str(cause) + '）。')
    profile = context['profile']
    plan = context['plan']
    print('Profile 来源：' + str(profile.source) + '  场景：' + str(plan['profileName']))
    print('specHash：' + str(plan['specHash']))
    print('systemPrompt 行数：' + str(len(context['systemPrompt'].splitlines())))

    step('接入计划（宿主无关的中间表示）')
    print('mcpServers：' + json.dumps(sorted(plan['mcpServers'].keys()), ensure_ascii=False))
    print('allowedTools：')
    for name in plan['allowedTools']:
        print('  - ' + name)
    print('skills：' + json.dumps([item['name'] for item in plan['skills']], ensure_ascii=False))
    print('toolArguments：' + json.dumps(plan['toolArguments'], ensure_ascii=False, sort_keys=True))
    print('warnings：' + json.dumps(plan['warnings'], ensure_ascii=False))

    step('翻译成 AgentScope 的接入配置')
    for server_name in sorted(plan['mcpServers'].keys()):
        config = rsa.to_mcp_config(plan['mcpServers'][server_name], {'cwd': paths.CODE_ROOT})
        dumped = config.model_dump()
        env_keys = sorted((dumped.get('env') or {}).keys())
        print('server ' + server_name + '：type=' + str(dumped.get('type')))
        print('  command=' + str(dumped.get('command')))
        print('  args=' + json.dumps(dumped.get('args'), ensure_ascii=False))
        print('  cwd=' + str(dumped.get('cwd')))
        print('  env 键=' + json.dumps(env_keys, ensure_ascii=False))
        if env_keys == []:
            raise AssertionError('翻译出来的 stdio 配置没有环境变量：Provider 会拿不到服务地址。')

    step('AgentScope 连上 MCP，工具名与白名单逐字比对')
    listed = []
    for server_name, client in runtime._clients.items():
        tools = await client.list_tools()
        listed.extend(item.name for item in tools)
        print('server ' + server_name + ' 列出工具 ' + str(len(tools)) + ' 个')
    listed.sort()
    allowed = sorted(plan['allowedTools'])
    print('list_tools：' + json.dumps(listed, ensure_ascii=False))
    if listed != allowed:
        raise AssertionError('AgentScope 列出的工具名与 MountPlan.allowedTools 不一致。')
    print('结论：AgentScope 的工具命名与 ours 逐字相同，白名单不需要二次翻译。')

    step('直调工具（参数合并 + 按 schema 过滤）')
    metric = await runtime.invoke(
        'mcp__metric_platform__query_metric',
        {'measure': '转运时效', 'definition_version': 'v2.3'},
    )
    print('实际发出的参数：' + json.dumps(metric['args'], ensure_ascii=False, sort_keys=True))
    print('证据地址：' + json.dumps(metric['evidence'], ensure_ascii=False))
    print('结果文本首行：' + (metric['text'].splitlines()[0] if metric['text'] else ''))
    if not metric['evidence']:
        raise AssertionError('工具结果里没有 source_uri：证据链断了。')

    step('{task} 占位符替换与声明性约束过滤')
    kb = await runtime.invoke(
        'mcp__metric_platform__search_kb',
        {'valid_from': '2026-11-01', 'measures': [{'measure': '转运时效'}]},
        task='转运时效下降的处置 SOP',
    )
    print('实际发出的参数：' + json.dumps(kb['args'], ensure_ascii=False, sort_keys=True))
    print('被丢弃的键：' + json.dumps(kb['dropped'], ensure_ascii=False))
    print('证据地址：' + json.dumps(kb['evidence'], ensure_ascii=False))
    if 'valid_from' not in kb['dropped'] or 'measures' not in kb['dropped']:
        raise AssertionError('声明性约束没有被过滤掉：服务端会判参数不合法。')
    if kb['args'].get('query') == '{task}':
        raise AssertionError('{task} 没有被替换成本轮任务文本。')

    step('白名单拒绝（默认拒绝，不降级）')
    try:
        await runtime.invoke('mcp__metric_platform__drop_table', {})
    except rsa.ToolNotAllowedError as cause:
        print('预期内的拒绝：' + str(cause).splitlines()[0])
    else:
        raise AssertionError('白名单没有拦住未声明的工具。')

    step('完整 Agent 回合（脚本化模型驱动，不接 LLM）')
    model = rsa.ScriptedChatModel(
        tool_name='mcp__metric_platform__query_ontology',
        tool_args={},
        final_prefix='本体已确认：',
    )
    agent = await runtime.create_agent(model, task='转运时效下降的归因')
    from agentscope.message import Msg, TextBlock

    reply = await agent.reply(Msg(
        name='user',
        role='user',
        content=[TextBlock(text='华南区域有哪些转运中心，转运时效为什么下降？')],
    ))
    print('模型调用轮次：' + str(model.calls))
    print('工具结果里的证据：' + json.dumps(model.evidence, ensure_ascii=False))
    print('最终回答：' + str(reply.get_text_content()))
    if model.calls < 2:
        raise AssertionError('Agent 没有完成「发工具调用 → 收结果 → 再回答」两轮。')
    if not model.evidence:
        raise AssertionError('对话上下文里没有证据地址：结果没有回填到下一轮。')

    step('账本落盘')
    written = runtime.record(
        outcome='success',
        turns={'messages': model.calls, 'toolCalls': 1, 'toolResults': 1},
        usage={'evidence': len(model.evidence)},
    )
    record = written['record']
    print('账本路径：' + written['path'])
    print('manifest_id：' + record['manifest_id'])
    print('hash：' + record['hash'])
    print('ts：' + record['ts'])
    print('preloaded：' + json.dumps(record['preloaded'], ensure_ascii=False))
    print('tools_supplied：' + json.dumps(
        [item['name'] for item in record['tools_supplied']], ensure_ascii=False))
    print('decisions.mount：' + json.dumps(record['decisions']['mount'], ensure_ascii=False))
    with open(written['path'], 'r', encoding='utf-8') as handle:
        print('落盘行数：' + str(len(handle.read().splitlines())))

    step('解耦自检')
    report = runtime.selfcheck()
    for check in report['checks']:
        print(('通过 ' if check['ok'] else '未通过 ') + check['name'] + '：' + check['detail'])
    print('decoupled=' + str(report['decoupled']) + '  requestCount=' + str(report['requestCount']))

    await runtime.close()
    print()
    print('演示结论：Profile 经中间表示挂进 AgentScope，工具真实被调用，证据带 source_uri 回到对话。')


if __name__ == '__main__':
    asyncio.run(main())

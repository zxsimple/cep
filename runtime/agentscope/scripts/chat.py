#!/usr/bin/env python3
"""
交互式对话（chat）：启动一个 AgentScope 运行时，按行读用户输入，逐轮 reply。

【它和 demo.py 的区别】
demo 用脚本化模型跑一轮就退出，证明的是链路；本脚本保持同一个 Agent（keep_history=True），
让用户连续提问。每轮先把本轮问题交给 create_agent（它会重解析场景并 retarget 入参中间件），
再把同一句话作为 user 消息交给 agent.reply。第二轮因此看得到第一轮说过的话。

【为什么模型由调用方注入】
本宿主不内置任何 LLM 凭据，也不猜模型名。凭据从环境变量读，缺了就明确报环境不足，
不悄悄退回脚本化模型——那样看起来「能聊」，实际不是真实推理。

【约定】
  退出码：0 正常退出；2 环境不足（缺 agentscope / node / 模型凭据等）；
          1 真错误（挂载失败等）。
  交互命令：/help、/new（丢历史开新会话）、/session、/exit（/quit 亦可）。
  模型选择：
    AGENTSCOPE_PROVIDER = deepseek（缺省，若设置 DEEPSEEK_API_KEY）
                         | openai | anthropic
    AGENTSCOPE_MODEL    模型名，缺省 deepseek-chat / gpt-4o-mini / claude-sonnet-4-5
    AGENTSCOPE_API_KEY  通用 API key；也可用 DEEPSEEK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY
    AGENTSCOPE_BASE_URL 通用网关地址；也可用同名的 <PROVIDER>_BASE_URL
  自检模式（测试替身，不接 LLM，仅验证对话循环）：
    python scripts/chat.py --scripted

用法: python scripts/chat.py
约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号与模板字符串。
"""

import asyncio
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
RUNTIME_ROOT = os.path.dirname(HERE)
# 目录改成 runtime/agentscope 之后多了一层，代码根要退两级才到仓库根。
CODE_ROOT = os.path.dirname(os.path.dirname(RUNTIME_ROOT))
for extra in (RUNTIME_ROOT, os.path.join(CODE_ROOT, 'sdk', 'cep-sdk-py')):
    if extra not in sys.path:
        sys.path.insert(0, extra)

import runtime_agentscope as rsa  # noqa: E402
from runtime_agentscope import paths  # noqa: E402

CEP_BASE_URL = os.environ.get('CEP_BASE_URL', 'http://127.0.0.1:8010')
PRINCIPAL = os.environ.get('CEP_PRINCIPAL', 'sub:u-agentscope@sf')
SCOPES = os.environ.get('CEP_SCOPES', 'metric:read:sc,ontology:read:logistics,rag:read:kb')
SCENE = os.environ.get('CEP_SCENE', 'timeliness-analysis')
HOME = os.environ.get('CEP_AGENTSCOPE_HOME', os.path.join(RUNTIME_ROOT, '.cep-runtime'))

PROVIDERS = {
    'deepseek': {
        'credential': 'DeepSeekCredential',
        'model': 'DeepSeekChatModel',
        'key_env': 'DEEPSEEK_API_KEY',
        'base_env': 'DEEPSEEK_BASE_URL',
        'default_model': 'deepseek-chat',
    },
    'openai': {
        'credential': 'OpenAICredential',
        'model': 'OpenAIChatModel',
        'key_env': 'OPENAI_API_KEY',
        'base_env': 'OPENAI_BASE_URL',
        'default_model': 'gpt-4o-mini',
    },
    'anthropic': {
        'credential': 'AnthropicCredential',
        'model': 'AnthropicChatModel',
        'key_env': 'ANTHROPIC_API_KEY',
        'base_env': 'ANTHROPIC_BASE_URL',
        'default_model': 'claude-sonnet-4-5',
    },
}


class ChatEnvironmentError(Exception):
    """环境不足（缺模型凭据等）：按轮次报告，而不是直接退出整个对话。"""


def fail(message, code=2):
    """环境不足：给出人话原因并以退出码 2 结束。"""
    print()
    print('环境不足：' + message)
    sys.exit(code)


def detect_provider():
    """按环境变量推断 provider。显式 AGENTSCOPE_PROVIDER 优先。"""
    explicit = os.environ.get('AGENTSCOPE_PROVIDER', '').strip().lower()
    if explicit != '':
        if explicit not in PROVIDERS:
            raise ChatEnvironmentError('AGENTSCOPE_PROVIDER=' + explicit + ' 不支持；可用：' + '、'.join(sorted(PROVIDERS)))
        return explicit
    for name, spec in PROVIDERS.items():
        if os.environ.get(spec['key_env'], '').strip() != '':
            return name
    return ''


def build_model(scripted):
    """按环境变量建一个真实聊天模型；scripted 时返回测试替身。"""
    if scripted:
        return rsa.ScriptedChatModel(tool_name=None, final_prefix='已完成（脚本化模型，不接 LLM）：')
    provider = detect_provider()
    if provider == '':
        raise ChatEnvironmentError(
            '没有可用的模型凭据。请设置下面任一组环境变量后重试：\n'
            '  DEEPSEEK_API_KEY=...            （deepseek，缺省）\n'
            '  OPENAI_API_KEY=...              （openai）\n'
            '  ANTHROPIC_API_KEY=...           （anthropic）\n'
            '也可用 AGENTSCOPE_PROVIDER + AGENTSCOPE_API_KEY + AGENTSCOPE_BASE_URL 显式指定。\n'
            '只想验证对话循环可加 --scripted（测试替身，不接 LLM）。'
        )
    spec = PROVIDERS[provider]
    key = (
        os.environ.get('AGENTSCOPE_API_KEY', '').strip()
        or os.environ.get(spec['key_env'], '').strip()
    )
    if key == '':
        raise ChatEnvironmentError('provider=' + provider + ' 缺少 API key：请设置 AGENTSCOPE_API_KEY 或 ' + spec['key_env'])
    base_url = (
        os.environ.get('AGENTSCOPE_BASE_URL', '').strip()
        or os.environ.get(spec['base_env'], '').strip()
    )
    model_name = (
        os.environ.get('AGENTSCOPE_MODEL', '').strip()
        or spec['default_model']
    )
    import agentscope.credential as credentials
    import agentscope.model as models
    credential_cls = getattr(credentials, spec['credential'])
    model_cls = getattr(models, spec['model'])
    credential_kwargs = {'api_key': key}
    if base_url != '':
        credential_kwargs['base_url'] = base_url
    credential = credential_cls(**credential_kwargs)
    return model_cls(credential=credential, model=model_name)


def print_help():
    print('可用命令：')
    print('  /help     显示本帮助')
    print('  /new      下一轮开新会话（不续上一轮历史）')
    print('  /session  显示当前会话')
    print('  /exit     退出（/quit 亦可）')
    print('其余任何输入都作为本轮问题发给模型。')


async def main():
    scripted = '--scripted' in sys.argv[1:]
    try:
        import agentscope  # noqa: F401
    except ImportError as cause:
        fail('导入 agentscope 失败（' + str(cause) + '）：本脚本需要 AgentScope 2.0.13。')

    node = paths.resolve_node_executable()
    if node is None:
        fail('PATH 上找不到 node：MCP 服务端是 Node 进程，没有 node 就起不来。')

    model = None

    runtime = rsa.AgentScopeRuntime({
        'home': HOME,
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
    })

    print('CEP Runtime · 交互模式')
    print('宿主=AgentScope 2.0.13，场景=' + SCENE + '，CEP=' + CEP_BASE_URL)

    print('正在挂载 Profile ...')
    try:
        context = await runtime.mount()
    except Exception as cause:
        fail('挂载失败（' + type(cause).__name__ + '：' + str(cause) + '）。', code=1)
    print('已挂载：profile=' + str(context['plan']['profileName']) +
          '，工具=' + str(len(context['plan']['allowedTools'])) + ' 个')
    print('输入问题开始对话；/help 看命令，/exit 退出。')

    from agentscope.message import Msg, TextBlock

    session_number = 1
    turns = 0
    succeeded = 0

    def on_tool_call(event):
        """工具中间件回调：把本轮被调用的工具名写出来，便于看见取数动作。"""
        print('  · 调用工具 ' + str(event.get('tool', '')))

    try:
        while True:
            try:
                line = input('你> ' if sys.stdin.isatty() else '')
            except EOFError:
                break
            except KeyboardInterrupt:
                print()
                break
            prompt = line.strip()
            if prompt == '':
                continue
            if prompt in ('/exit', '/quit'):
                break
            if prompt == '/help':
                print_help()
                continue
            if prompt == '/new':
                # 换一份同内容上下文等于清空缓存 Agent 与对话历史；
                # systemPrompt 与工具集不变，只是不带旧 Msg。
                runtime.attach_context(runtime.context, runtime.scene)
                session_number += 1
                print('下一轮将开新会话。')
                continue
            if prompt == '/session':
                print('当前会话=' + str(session_number))
                continue

            turns += 1
            started = time.monotonic()
            try:
                if model is None:
                    model = build_model(scripted)
                agent = await runtime.create_agent(model, task=prompt, sink=on_tool_call, keep_history=True)
                reply = await agent.reply(Msg(
                    name='user',
                    role='user',
                    content=[TextBlock(text=prompt)],
                ))
                text = reply.get_text_content()
                if text is None or str(text).strip() == '':
                    print('助手> （本轮没有文本回答）')
                else:
                    print('助手> ' + str(text))
                succeeded += 1
                print('（第 ' + str(turns) + ' 轮 · 用时 ' + str(int((time.monotonic() - started) * 1000)) + 'ms）')
                try:
                    runtime.record(outcome='success')
                except Exception as cause:
                    print('  · 账本落盘失败：' + str(cause))
            except KeyboardInterrupt:
                print()
                print('本轮失败：已中断。')
            except ChatEnvironmentError as cause:
                print('本轮失败：' + str(cause))
            except Exception as cause:
                print('本轮失败：' + type(cause).__name__ + '：' + str(cause))
    finally:
        await runtime.close()

    if succeeded > 0 or turns == 0:
        print('再见。')
        return 0
    print('没有任何一轮成功。')
    return 2


if __name__ == '__main__':
    try:
        sys.exit(asyncio.run(main()))
    except KeyboardInterrupt:
        print()
        sys.exit(0)

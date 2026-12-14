"""
运行时（runtime）：本宿主对外的编排层，只有接线，没有核心语义。

【一轮的形状】
  mount   取 Profile、编译接入计划、把每个接入点接成 MCPClient、记下挂载时刻
  agent   用计划的 systemPrompt 与白名单工具建 Agent（模型由调用方注入）
  invoke  直调一次工具：白名单 → 合并默认参数 → 按 schema 过滤 → 调 → 取文本与证据
  record  一轮结束时落一条账本
  close   关闭全部 MCP 连接

【为什么 mount 之后不再回源】
Profile 是静态配置，挂载期取一次即可。requestLog 因此只在 mount 里留一行；挂载后的
上下文请求数必须恒为 0，selfcheck 就是这条纪律的断言。

【为什么模型必须由调用方注入】
本宿主不内置任何 LLM 凭据，也不猜模型名。演示需要一个「不带凭据也能跑通链路」的
替身，那是演示脚本的事，不是运行时的事。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import os
import time

from agentscope.agent import Agent
from agentscope.state import AgentState
from agentscope.tool import Toolkit

import sdk_py as sdk

from . import arguments, ledger, mcp_mount, mount, paths, results
from .errors import AgentScopeMountError

# 一轮结束时的 outcome 取值（与账本词表一致）。
OUTCOMES = ('success', 'degraded', 'blocked')


class AgentScopeRuntime:
    """
    AgentScope 宿主适配器。

    参数: options.home 隔离 home 目录；cepBaseUrl / scene / principal / scopes 传给
          fetch_profile；providerEnv 注入 Provider 进程的环境变量；cacheDir 缓存目录；
          ledgerRoot 账本根（缺省 home/manifests）；fetchImpl / now 便于测试注入。
    """

    def __init__(self, options=None):
        settings = options if isinstance(options, dict) else {}
        self.settings = settings
        self.home = paths.resolve_home(settings.get('home'))
        self.cache_dir = settings.get('cacheDir') or self.home
        self.ledger_root = settings.get('ledgerRoot') or os.path.join(self.home, 'manifests')
        self._clients = {}
        self._request_log = []
        self._mount_state = None
        self.context = None
        self.plan = None
        self.profile = None

    def _now(self):
        clock = self.settings.get('now')
        return int(clock() if callable(clock) else time.time() * 1000)

    async def mount(self):
        """
        取 Profile 并把每个接入点接上。

        返回: 挂载上下文（profile、plan、systemPrompt、skillBodies、warnings、latency）。
        """
        self._request_log.append({'at': self._now()})
        fetch_options = dict(self.settings)
        fetch_options.setdefault('cacheDir', self.cache_dir)
        fetch_options.setdefault('pathRoots', paths.ROOT_HINTS)
        node_executable = paths.resolve_node_executable(self.settings.get('nodeExecutable'))
        if node_executable is not None:
            fetch_options['nodeExecutable'] = node_executable
        context = mount.fetch_context(fetch_options)

        self.context = context
        self.plan = context['plan']
        self.profile = context['profile']

        for server_name in sorted((self.plan.get('mcpServers') or {}).keys()):
            client = mcp_mount.build_client(self.plan, server_name, {
                'cwd': paths.CODE_ROOT,
                'hostEnv': self.settings.get('hostEnv'),
                'executionTimeout': self.settings.get('executionTimeout'),
            })
            await client.connect()
            self._clients[server_name] = client

        self._mount_state = {'profile': self.profile, 'mountCompletedAt': self._now()}
        return context

    async def create_toolkit(self, task='', sink=None):
        """
        建一个只装白名单工具的 Toolkit。

        注意这里是异步的：AgentScope 2.0.13 的 Toolkit.add_tool 是协程，
        同步调用只会得到一条「协程未被等待」的运行时告警，而工具一个都没注册上。
        """
        if self.plan is None:
            raise AgentScopeMountError('尚未挂载：先调用 await runtime.mount()，再来建工具集。')
        toolkit = Toolkit()
        middleware = arguments.ArgumentMiddleware(self.plan, task=task, sink=sink)
        for server_name, bare_names in sorted(mcp_mount.allowed_tools_by_server(self.plan).items()):
            client = self._clients.get(server_name)
            if client is None:
                raise AgentScopeMountError(
                    '接入点 ' + server_name + ' 没有已建立的连接：工具无法注册，先检查 mount 是否成功。'
                )
            for bare in bare_names:
                tool = await client.get_tool(bare)
                # 先把「场景已固定」的必填项从 schema 里摘掉，再挂中间件：
                # AgentScope 在调用前按 schema 校验，校验失败连中间件都进不去。
                defaults = sdk.tool_argument_view(self.plan, bare)['argument_defaults']
                tool.input_schema = arguments.effective_input_schema(tool.input_schema, defaults)
                attach_middleware(tool, middleware)
                await toolkit.add_tool(tool)
        return toolkit

    async def create_agent(self, model, task='', sink=None, name='cep-analyst'):
        """用计划的 systemPrompt 与白名单工具建一个 Agent。"""
        toolkit = await self.create_toolkit(task=task, sink=sink)
        return Agent(
            name=name,
            system_prompt=self.context['systemPrompt'] if self.context else '',
            model=model,
            toolkit=toolkit,
            state=AgentState(permission_context=mcp_mount.build_permission_context(self.plan or {})),
        )

    async def invoke(self, tool_name, call_args=None, task=''):
        """
        直调一次工具。

        返回: {name, text, evidence, args, dropped, warnings, state, elapsedMs}。
        """
        plan = self.plan or {}
        mcp_mount.assert_tool_allowed(plan, tool_name)
        server, bare = mcp_mount.split_tool_name(tool_name)
        client = self._clients.get(server) if server else None
        if client is None:
            raise AgentScopeMountError('工具 ' + str(tool_name) + ' 所属的接入点没有连接：无法调用。')

        tool = await client.get_tool(bare)
        merged, warnings = arguments.merge_arguments(plan, tool_name, call_args or {}, task)
        args, dropped = arguments.filter_arguments(getattr(tool, 'input_schema', None), merged)

        started = time.perf_counter()
        outcome = await tool(**args)
        chunk = outcome
        if hasattr(outcome, '__aiter__'):
            chunk = None
            async for item in outcome:
                chunk = item
        text = sdk.extract_tool_result_text(chunk)
        return {
            'name': tool_name,
            'text': text,
            'evidence': results.extract_evidence(text),
            'args': args,
            'dropped': dropped,
            'warnings': warnings,
            'state': str(getattr(chunk, 'state', '')),
            'elapsedMs': round((time.perf_counter() - started) * 1000, 3),
        }

    def record(self, outcome='success', error=None, turns=None, usage=None, decisions=None,
               latency=None, manifest_id=None, now_ms=None):
        """落一条账本记录，返回 {record, path}。"""
        if self.context is None:
            raise AgentScopeMountError('尚未挂载：没有 Profile 与接入计划，账本无法落盘。')
        record = ledger.build_turn_record({
            'profile': self.profile,
            'scene': self.settings.get('scene'),
            'principal': self.settings.get('principal'),
            'resolvedBy': self.settings.get('resolvedBy'),
            'plan': self.plan,
            'turns': turns,
            'decisions': decisions,
            'outcome': outcome if outcome in OUTCOMES else 'success',
            'error': error,
            'latency': latency or self.context['latency'],
            'usage': usage,
            'manifestId': manifest_id,
            'nowMs': now_ms if isinstance(now_ms, int) else self._now(),
        })
        return {'record': record, 'path': ledger.write_record(record, self.ledger_root)}

    def selfcheck(self):
        """解耦自检：四项检查与请求计数。"""
        return sdk.check_decoupled({
            'mountState': self._mount_state,
            'profileClient': {'requestLog': self._request_log},
        })

    async def close(self):
        """关闭全部 MCP 连接（幂等：重复关闭不会报错）。"""
        for server_name in list(self._clients.keys()):
            client = self._clients.pop(server_name)
            try:
                await client.close()
            except Exception:
                # 关闭失败不该覆盖本轮已经拿到的证据：连接是资源，不是结论。
                pass


def attach_middleware(tool, middleware):
    """
    给已构造好的 MCPTool 挂上入参中间件。

    为什么不用构造函数：MCPClient.get_tool 不接收 middlewares，而 ToolBase 在调用时
    读取实例上的 _middlewares。这是本适配器唯一触碰 AgentScope 私有字段的地方，
    README 的「宿主的坑」里有记录；公开 API 支持后应当替换。
    """
    existing = getattr(tool, '_middlewares', None)
    if isinstance(existing, list):
        existing.append(middleware)
    return tool

"""
运行时（runtime）：本宿主对外的编排层，只有接线，没有核心语义。

【一轮的形状】
  mount   取 Profile、编译接入计划、把每个接入点接成 MCPClient、记下挂载时刻
  scene   按本轮任务文本解析场景（命中即采用、零命中沿用上一次）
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

import cep_sdk_py as sdk

from . import arguments, ledger, mcp_mount, mount, paths, results, scene_tracker
from .errors import AgentScopeMountError

# 一轮结束时的 outcome 取值（与账本词表一致）。
OUTCOMES = ('success', 'degraded', 'blocked')

# 沿用上一次场景时账本的 resolved_by 取值（与账本词表一致）。
# 命中规则时的取值由 SDK 的解析结果直接给出，适配器不重复写一遍词表。
RESOLVED_BY_AGENT_DEFAULT = 'agent_default'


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
        # 实际生效的场景：配置给的是挂载期的初始场景，运行中可能按解析结果切换，
        # 账本必须记实际生效的那个。
        self._scene = self.settings.get('scene')
        # 本轮解析出的 resolved_by：命中规则取 SDK 返回值，沿用与配置兜底是 agent_default。
        self._resolved_by = None
        # 本轮场景解析的留痕（reason、rule_id、requested_scene、switch_blocked 等）。
        self._scene_resolution = None
        self._tracker = None
        # 多轮会话复用：keep_history=True 时缓存上一次的 Agent 与它的入参中间件。
        # 缓存的 Agent 自带 AgentState.context，上一轮的 Msg 因此能被下一轮看到。
        # 切场景（attach_context）时一律清空：systemPrompt、工具白名单与口径全换了，
        # 把旧场景的对话历史带进新场景，等于拿 A 场景的上下文回答 B 场景的问题。
        self._agent = None
        self._agent_middleware = None

    def _now(self):
        clock = self.settings.get('now')
        return int(clock() if callable(clock) else time.time() * 1000)

    def _mount_options(self):
        """挂载与切场景共用的取 Profile 选项：路径与解释器都必须从自身位置推导。"""
        options = dict(self.settings)
        options.setdefault('cacheDir', self.cache_dir)
        options.setdefault('pathRoots', paths.ROOT_HINTS)
        node_executable = paths.resolve_node_executable(self.settings.get('nodeExecutable'))
        if node_executable is not None:
            options['nodeExecutable'] = node_executable
        return options

    def _client_options(self):
        """建 MCPClient 用的宿主选项。"""
        return {
            'cwd': paths.CODE_ROOT,
            'hostEnv': self.settings.get('hostEnv'),
            'executionTimeout': self.settings.get('executionTimeout'),
        }

    async def _connect_clients(self, plan):
        """
        为一个接入计划建好全部连接。

        失败时把已经建起来的连接关掉再抛：半套连接会让「哪个接入点可用」变得不可判定，
        下一轮报的错也就与真实原因无关了。
        """
        clients = {}
        try:
            for server_name in sorted((plan.get('mcpServers') or {}).keys()):
                client = mcp_mount.build_client(plan, server_name, self._client_options())
                await client.connect()
                clients[server_name] = client
        except Exception:
            await self._close_clients(clients)
            raise
        return clients

    async def _close_clients(self, clients):
        """关闭一组连接（幂等；关闭失败不抛，连接是资源不是结论）。"""
        for server_name in list(clients.keys()):
            client = clients.pop(server_name)
            try:
                await client.close()
            except Exception:
                pass

    def _ensure_tracker(self):
        """
        建本轮场景解析用的跟踪器（挂载后幂等）。

        规则只在这里读一次：从 Profile 取意图规则的知识收在 SDK 的 intent_rules_of 里，
        适配器不认识那个字段名——这也是「适配器里不许出现 Profile 字段名」判据的落点。
        """
        if self._tracker is None and self.profile is not None:
            self._tracker = scene_tracker.SceneTracker(
                rules=sdk.intent_rules_of(self.profile),
                default_scene=self._scene,
                logger=self.settings.get('logger'),
            )
        return self._tracker

    def attach_context(self, context, scene=None):
        """
        把一份已编译的挂载上下文装进运行时。

        这是「装配」与「联网」的分界线：mount 先取上下文再装上，切场景则从本地缓存
        编译出上下文装上。离线演练与测试也能只用这一段，不必起 MCP 子进程。
        """
        self.context = context
        self.plan = context['plan']
        self.profile = context['profile']
        if isinstance(scene, str) and scene.strip() != '':
            self._scene = scene.strip()
        self._resolved_by = None
        self._scene_resolution = None
        self._tracker = None
        # 装配换了一份上下文，缓存的 Agent 立刻作废：它的 systemPrompt 与工具集
        # 是按上一份上下文建的，留着等于用旧能力回答新场景。
        self._agent = None
        self._agent_middleware = None
        self._ensure_tracker()

    async def mount(self):
        """
        取 Profile 并把每个接入点接上。

        返回: 挂载上下文（profile、plan、systemPrompt、skillBodies、warnings、latency）。
        """
        self._request_log.append({'at': self._now()})
        context = mount.fetch_context(self._mount_options())
        self.attach_context(context, self.settings.get('scene'))
        self._resolved_by = self.settings.get('resolvedBy')
        self._clients = await self._connect_clients(self.plan)
        self._mount_state = {'profile': self.profile, 'mountCompletedAt': self._now()}
        return context

    @property
    def scene(self):
        """本会话当前实际生效的场景（可能已经按解析结果切换过）。"""
        return self._scene

    async def scene_for_turn(self, task=''):
        """
        解析本轮场景：命中即采用、零命中沿用上一次。

        参数: task 本轮任务原文。
        返回: 解析结果，另加 switched（本轮是否真的切了场景）与 switchBlocked
              （解析出了别的场景但取不到它的 Profile，于是没切）。
        异常: AgentScopeMountError（尚未挂载）；sdk.SceneUnresolvedError（无规则无记忆
              无默认场景）。
        """
        tracker = self._ensure_tracker()
        if tracker is None:
            raise AgentScopeMountError('尚未挂载：没有 Profile 与意图规则，无法解析本轮场景。')
        resolution = tracker.resolve(task)
        switched = False
        switch_blocked = False
        if resolution['scene'] != self._scene:
            switched = await self._switch_scene(resolution['scene'])
            switch_blocked = switched is False
        # 切换被拒时这一轮实际用的仍是原场景：账本记实际口径，不记愿望。
        self._resolved_by = (
            RESOLVED_BY_AGENT_DEFAULT if switch_blocked else resolution['resolvedBy']
        )
        self._scene_resolution = {
            'reason': resolution['reason'],
            'rule_id': resolution['ruleId'],
            'keywords': list(resolution['keywords']),
            'entities': list(resolution['entities']),
            'requested_scene': resolution['scene'],
            'switch_blocked': switch_blocked,
        }
        result = dict(resolution)
        result['scene'] = self._scene
        result['switched'] = switched
        result['switchBlocked'] = switch_blocked
        return result

    async def _switch_scene(self, target):
        """
        按本地缓存的 Profile 切场景（不发任何网络请求）。

        【为什么不静默重挂】切场景等于换掉 systemPrompt、工具白名单与权限，还要重连
        全部 MCP 接入点：代价大且可能失败。取不到目标场景的 Profile（CEP 只编译了当前
        场景、本地也没有缓存）时若静默重挂，用户会以为换了场景、实际还在用旧口径——
        这比直接告警并按旧场景作答更坏。因此取不到就告警并保持当前场景，这一轮账本的
        resolved_by 记沿用（agent_default），而不是命中。

        参数: target 解析出来的目标场景。
        返回: 是否真的切过去了。
        """
        cached = sdk.read_cached_profile({
            'cacheDir': self.cache_dir,
            'scene': target,
            'logger': self.settings.get('logger'),
        })
        if cached is None:
            self._warn(
                '本轮任务指向场景 ' + str(target) + '，但与当前会话场景 ' + str(self._scene)
                + ' 不同，且本地没有该场景的 Profile 缓存：不重挂，继续用当前场景作答。'
                + '要切到该场景，请按该场景重新挂载（或先让运行时不带该场景取一次 Profile 写入缓存）。'
            )
            return False
        try:
            context = mount.build_context(cached['profile'], self._mount_options())
            clients = await self._connect_clients(context['plan'])
        except Exception as error:
            self._warn(
                '按本地缓存切换场景 ' + str(target) + ' 失败，保持当前场景 '
                + str(self._scene) + '：' + str(error)
            )
            return False
        old_clients = self._clients
        self._clients = clients
        self.context = context
        self.plan = context['plan']
        self.profile = context['profile']
        self._scene = target
        await self._close_clients(old_clients)
        self._info(
            '已按本地缓存的 Profile 切换场景：' + str(target)
            + '（缓存时刻 ' + str(cached.get('fetchedAt')) + '）'
        )
        return True

    def _warn(self, text):
        """宿主告警出口：日志门面缺失时保持静默。"""
        logger = self.settings.get('logger')
        emit = logger.get('warn') if isinstance(logger, dict) else getattr(logger, 'warn', None)
        if callable(emit):
            emit(text)

    def _info(self, text):
        """宿主信息出口。"""
        logger = self.settings.get('logger')
        emit = logger.get('info') if isinstance(logger, dict) else getattr(logger, 'info', None)
        if callable(emit):
            emit(text)

    async def create_toolkit(self, task='', sink=None):
        """
        建一个只装白名单工具的 Toolkit。

        注意这里是异步的：AgentScope 2.0.13 的 Toolkit.add_tool 是协程，
        同步调用只会得到一条「协程未被等待」的运行时告警，而工具一个都没注册上。
        """
        toolkit, _middleware = await self._build_toolkit(task=task, sink=sink)
        return toolkit

    async def _build_toolkit(self, task='', sink=None):
        """
        建工具集并交出它的入参中间件。

        与 create_toolkit 分开是为了多轮复用：复用 Agent 时要拿到中间件去 retarget
        本轮任务文本，而公开签名返回 Toolkit 已经定型，不能为此改返回类型。

        返回: (toolkit, middleware)。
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
        return toolkit, middleware

    async def create_agent(self, model, task='', sink=None, name='cep-analyst', keep_history=False):
        """
        用计划的 systemPrompt 与白名单工具建一个 Agent。

        参数 keep_history: 为 True 时复用上一次建的 Agent（连同它的 AgentState.context），
            第二轮 agent.reply() 因此看得到第一轮说过的话。默认 False 保留「一次装配
            一次对话」的旧语义——批处理式的一轮一答不该背上上一轮的历史。
            切场景时缓存必然已被 attach_context 清空，所以跨场景不可能复用。
        """
        # 每轮入口：先按本轮任务文本解析场景。必须在建工具集之前——切场景会换掉
        # systemPrompt 与白名单，先建工具集就会把旧场景的能力带进这一轮。
        await self.scene_for_turn(task)
        if keep_history and self._agent is not None:
            # 复用前换掉 {task}：中间件是上一轮建的，不换就会拿旧问题填本轮默认参数。
            if self._agent_middleware is not None:
                self._agent_middleware.retarget(task, sink)
            return self._agent
        toolkit, middleware = await self._build_toolkit(task=task, sink=sink)
        agent = Agent(
            name=name,
            system_prompt=self.context['systemPrompt'] if self.context else '',
            model=model,
            toolkit=toolkit,
            state=AgentState(permission_context=mcp_mount.build_permission_context(self.plan or {})),
        )
        self._agent = agent
        self._agent_middleware = middleware
        return agent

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
        merged = dict(decisions) if isinstance(decisions, dict) else {}
        if self._scene_resolution is not None:
            merged['resolution'] = dict(self._scene_resolution)
        record = ledger.build_turn_record({
            'profile': self.profile,
            'scene': self._scene,
            'principal': self.settings.get('principal'),
            'resolvedBy': self._resolved_by or self.settings.get('resolvedBy'),
            'plan': self.plan,
            'turns': turns,
            'decisions': merged,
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
        await self._close_clients(self._clients)
        # 连接没了，缓存的 Agent 与它持有的工具对象也就没用了：留着只会让下一次
        # keep_history 复用到一个所有工具都连不上的 Agent。
        self._agent = None
        self._agent_middleware = None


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

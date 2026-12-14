"""
MCP 接线（mcp-mount）：把接入计划的 mcpServers 翻译成 AgentScope 的 MCPClient。

【为什么这一层几乎不用翻译】
AgentScope 2.0.13 的 MCPClient 与我们的接入计划用的是同一套约定：
  - 工具名就是 mcp__server__tool（实测 2026-12-14：list_tools 返回的三个名字与
    MountPlan.allowedTools 逐字相同）；
  - 服务名只允许 [A-Za-z0-9_-]，与 SDK 的 sanitize_server_name 同一字符集；
  - 白名单有 enable_tools，权限有 allow_rules，两者都按工具名索引。
因此这里的三件事只是形状搬运：transport 换成 pydantic 模型的判别字段、env 补上宿主
自己的 PATH 与 HOME、白名单从「全名」拆成「每个 server 的裸名」。

【一个必须记住的不对称】
list_tools 返回带前缀的全名，get_tool 要裸名。适配器只在一个地方做这个转换，
避免每个调用点各写一遍（写错的表现是「工具在清单里却取不到」）。

【enable_tools 不是安全边界】
实测 get_tool 会从完整缓存里解析名字，即使该名字被 enable_tools 挡掉。也就是说
enable_tools 只影响「给模型看什么」，不阻止「调用什么」。真正的拦截由三处共同承担：
注册进 Toolkit 的只有白名单内的工具、权限上下文只给白名单放行、直调入口再过一次
assert_tool_allowed。这是本宿主与本仓库契约之间唯一需要额外补的一层。
判定本身不再由本文件实现：全名与裸名怎么归一、默认拒绝与 deniedTools 谁优先，
都是三个宿主共用的语义，收在 SDK 的 is_tool_allowed 里（本文件只把它的结论翻成异常）。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import os
import re

from agentscope.mcp import HttpMCPConfig, MCPClient, StdioMCPConfig
from agentscope.permission import PermissionBehavior, PermissionContext, PermissionMode, PermissionRule

import cep_sdk_py as sdk

from .errors import AgentScopeMountError, ToolNotAllowedError

# AgentScope 与 LLM Provider 都要求服务名只含这些字符（MCPClient 构造时校验）。
SERVER_NAME_PATTERN = re.compile(r'[A-Za-z0-9_-]+')

# 工具名的前缀与分隔符，与 MountPlan.allowedTools 的约定一致。
MCP_TOOL_PREFIX = 'mcp__'

# 权限规则的来源标签：落进 PermissionContext 后能看出这条放行是谁给的。
RULE_SOURCE = 'cep-profile'

# 宿主下发给 Provider 子进程的最小环境变量（DECISIONS D3）。
HOST_ENV_KEYS = ('PATH', 'HOME')


def split_tool_name(full_name):
    """
    把 mcp__server__tool 拆成 (server, tool)。

    规则与 SDK 的 is_tool_allowed 同一条：server 是前缀之后到最后一个双下划线为止，
    tool 是最后一个双下划线之后。为什么要从后往前找：接入端点撞名时 SDK 会给服务名
    追加指纹，白名单里于是出现 mcp__a_b__cafa3589__tool_b 这种四段形式。按固定三段切
    会把它判成拆不开，而 SDK 的闸门已经放行它——闸门放行、宿主却取不到客户端，表现是
    「工具在白名单里却报接入点没有连接」，比直接拒绝更难查。

    返回 (None, None) 表示不是合法的 MCP 全名：猜一个 server 会让调用落到另一个
    Provider 上，比直接失败更难查。
    """
    if not isinstance(full_name, str):
        return None, None
    # 与 SDK 的闸门同一口径：先裁首尾空白。闸门会放行带空白的名字，宿主这里若原样
    # 判断就会「闸门说可调、适配器说拆不开」。
    raw = full_name.strip()
    if not raw.startswith(MCP_TOOL_PREFIX):
        return None, None
    rest = raw[len(MCP_TOOL_PREFIX):]
    cut = rest.rfind('__')
    if cut <= 0:
        return None, None
    server = rest[:cut]
    tool = rest[cut + 2:]
    if server == '' or tool == '':
        return None, None
    return server, tool


def allowed_tools_by_server(plan):
    """
    按服务名归集白名单里的裸工具名。

    返回 {server: [tool, ...]}，顺序沿用 allowedTools（SDK 已按字典序排好）。
    """
    grouped = {}
    names = plan.get('allowedTools') if isinstance(plan, dict) else None
    for full_name in names if isinstance(names, list) else []:
        server, tool = split_tool_name(full_name)
        if server is None:
            continue
        grouped.setdefault(server, []).append(tool)
    return grouped


def provider_environment(entry, options=None):
    """
    下发给 Provider 子进程的环境变量。

    只给 PATH 与 HOME 加上接入计划里已经算好的条目：只读数据源需要的是「找得到解释器」
    与「有家目录」，宿主凭据一律不下发（D3）。空串丢弃——空 PATH 比没有 PATH 更难查。
    """
    settings = options if isinstance(options, dict) else {}
    extra = settings.get('hostEnv') if isinstance(settings.get('hostEnv'), dict) else os.environ
    env = {}
    for key in HOST_ENV_KEYS:
        value = extra.get(key)
        if isinstance(value, str) and value != '':
            env[key] = value
    declared = entry.get('env') if isinstance(entry, dict) else None
    for key, value in declared.items() if isinstance(declared, dict) else []:
        if isinstance(value, str) and value != '':
            env[key] = value
    return env


def to_mcp_config(entry, options=None):
    """
    把一个 mcpServers 条目翻译成 AgentScope 的配置模型。

    参数: entry 计划里的条目（transport / command / args / env / url / headers）；
          options.cwd 子进程工作目录（缺省用代码根）、options.hostEnv 宿主环境来源。
    返回: StdioMCPConfig 或 HttpMCPConfig。
    """
    settings = options if isinstance(options, dict) else {}
    if not isinstance(entry, dict):
        raise AgentScopeMountError('接入计划的 mcpServers 条目不是对象：无法翻译成本宿主的接入配置。')
    transport = entry.get('transport')
    if transport == 'http':
        url = entry.get('url')
        if not isinstance(url, str) or url == '':
            raise AgentScopeMountError('接入计划里 transport 为 http 的条目缺少 url：没有地址就无从连接。')
        headers = entry.get('headers') if isinstance(entry.get('headers'), dict) else {}
        return HttpMCPConfig(
            type='http_mcp',
            url=url,
            headers={k: v for k, v in headers.items() if isinstance(v, str) and v != ''} or None,
        )
    command = entry.get('command')
    if not isinstance(command, str) or command == '':
        raise AgentScopeMountError('接入计划里 transport 为 stdio 的条目缺少 command：没有可执行文件就起不了子进程。')
    args = entry.get('args') if isinstance(entry.get('args'), list) else []
    return StdioMCPConfig(
        type='stdio_mcp',
        command=command,
        args=[item for item in args if isinstance(item, str)],
        env=provider_environment(entry, settings) or None,
        cwd=settings.get('cwd'),
    )


def build_client(plan, server_name, options=None):
    """
    为一个接入点构造 MCPClient。

    白名单里的裸工具名同时交给 enable_tools：这一步只影响「列给模型看什么」，
    调用侧另有 assert_tool_allowed 兜底（见文件头）。
    """
    servers = plan.get('mcpServers') if isinstance(plan, dict) else None
    entry = servers.get(server_name) if isinstance(servers, dict) else None
    if entry is None:
        raise AgentScopeMountError(
            '接入计划里没有名为 ' + str(server_name) + ' 的 MCP 接入点：无法为它建客户端。'
        )
    if SERVER_NAME_PATTERN.fullmatch(str(server_name)) is None:
        raise AgentScopeMountError(
            '服务名 ' + str(server_name) + ' 含 AgentScope 不允许的字符（只允许字母、数字、下划线与短横线）：'
            '服务名会拼进模型可见的工具名，改服务名或让 SDK 的清洗规则覆盖这类字符。'
        )
    bare = allowed_tools_by_server(plan).get(server_name) or []
    return MCPClient(
        name=str(server_name),
        is_stateful=True,
        mcp_config=to_mcp_config(entry, options),
        enable_tools=bare or None,
        execution_timeout=options.get('executionTimeout') if isinstance(options, dict) else None,
    )


def build_permission_context(plan, source=RULE_SOURCE):
    """
    用接入计划的白名单与拒绝清单构造权限上下文。

    模式取 DONT_ASK：没有规则命中的工具被拒绝而不是弹窗等确认。无人值守的运行时里
    「等确认」等于挂起，而默认拒绝才是本仓库安全边界要的语义。
    """
    allow_rules = {}
    names = plan.get('allowedTools') if isinstance(plan, dict) else None
    for full_name in names if isinstance(names, list) else []:
        if not isinstance(full_name, str) or full_name == '':
            continue
        allow_rules[full_name] = [PermissionRule(
            tool_name=full_name,
            rule_content=None,
            behavior=PermissionBehavior.ALLOW,
            source=source,
        )]
    deny_rules = {}
    denied = plan.get('deniedTools') if isinstance(plan, dict) else None
    for full_name in denied if isinstance(denied, list) else []:
        if not isinstance(full_name, str) or full_name == '':
            continue
        deny_rules[full_name] = [PermissionRule(
            tool_name=full_name,
            rule_content=None,
            behavior=PermissionBehavior.DENY,
            source=source,
        )]
    return PermissionContext(
        mode=PermissionMode.DONT_ASK,
        allow_rules=allow_rules,
        deny_rules=deny_rules,
    )


def assert_tool_allowed(plan, tool_name):
    """
    直调入口的白名单闸门：不在白名单里就抛错，不做降级。

    enable_tools 挡不住 get_tool（见文件头），因此这一层不是重复劳动。判定交给 SDK 的
    is_tool_allowed：全名与裸名怎么归一、空名算谁的问题、deniedTools 与白名单谁优先，
    三个宿主必须是同一套答案。本函数只剩「把结论翻成宿主自己的异常类型」这一件事——
    直接抛 SDK 的错误对象会让上层失去 ToolNotAllowedError 这个可判别的宿主契约。

    抛出的 message 就是 SDK 给的 reason（逐字透传）：拒绝原因本身要可操作，宿主不该
    改写一遍、也不该再拼一句自己的话。
    """
    verdict = sdk.is_tool_allowed(plan, tool_name)
    if verdict['allowed'] is False:
        raise ToolNotAllowedError(verdict['reason'], {'tool': tool_name})
    return True

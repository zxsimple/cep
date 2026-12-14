"""
接入计划编译（mount-planner）：把 CEP 下发的 Profile 翻译成宿主无关的 MountPlan。

【这是整条链路的核心】
它把「怎么接」（transport、命令、环境变量、端点）与「去哪取数」（Provider 的
工具与口径）彻底分开：本函数不发起任何取数请求、不持有任何 Provider 凭据，
只产出接入方式。中间表示让核心稳定、适配器可替换。

【纯函数是硬约束】
不读盘、不联网、不读机器时钟、不读环境变量、不取解释器路径。所有环境事实
（根目录、可执行文件、Provider 环境变量、宿主能力）由 options 显式传入。
只要有一处环境依赖，两种语言就永远算不出同一份 expect，契约用例直接失效。

【两条来自裁决的口径，优先级高于任何现有实现】
  D3 子进程环境只下发最小集：channel_config.env 的字符串值加 options.providerEnv，
     不继承宿主环境。把宿主凭据交给第三方 MCP 服务端是泄露，不是设计差异。
  D4 参数只锚定「像路径的」值：--port 与 8010 不能被拼成 /repo/--port。

【D5 端点指纹必须包含 root_hint】
同一段相对路径在两个根下是两份不同的脚本。把 root_hint 排除在指纹外，这两个端点
会被判成同一个而合并成一个进程，工具被静默路由到错的脚本——宁可多起一个进程，
也不静默合并。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import re

from .arguments import has_any_key, merge_default_layers
from .canonical import canonical_json, fingerprint8, js_dedupe_sorted, js_sort_key, js_sorted, sha256_hex
from .errors import MountConfigError, is_plain_object
from .paths import anchor_declared_path, anchor_path, looks_like_path
from .prompt_builder import build_prompt, normalize_stable_sections

# 宿主自带、缺省必须显式拒绝的工具名（纵深防御的一层）。
DEFAULT_DENIED_TOOLS = (
    'Bash',
    'BashOutput',
    'KillShell',
    'Read',
    'Write',
    'Edit',
    'MultiEdit',
    'NotebookEdit',
    'Glob',
    'Grep',
    'WebFetch',
    'WebSearch',
    'Task',
    'Agent',
    'TodoWrite',
    'AskUserQuestion',
)

# 本运行时认识的通道取值。
RECOGNIZED_CHANNELS = ('mcp', 'skill', 'cli', 'http')

# 通道缺失时的回落值：向后兼容旧 Profile。
DEFAULT_CHANNEL = 'mcp'

# 裸名 node 的候选写法。
NODE_COMMAND_NAMES = ('node', 'nodejs')

# 非 [A-Za-z0-9_-] 的字符段。
_INVALID_NAME_PATTERN = re.compile(r'[^A-Za-z0-9_-]+')


def sanitize_server_name(name):
    """
    清洗 server 名，使其可作为 MCP 工具名的中间段。

    规则：去首尾空白；非 [A-Za-z0-9_-] 的字符每段替换成一个下划线；去首尾下划线；
    结果为空时回落 mcp 加下划线加原名摘要前 8 位（保证同名输入得到同名输出）。
    """
    text = name.strip() if isinstance(name, str) else ''
    replaced = _INVALID_NAME_PATTERN.sub('_', text)
    trimmed = replaced.lstrip('_').rstrip('_')
    if trimmed != '':
        return trimmed
    return 'mcp_' + sha256_hex(text)[:8]


def endpoint_signature(channel_config):
    """
    生成接入端点签名：契约固定为 transport、command、args、url、env、root_hint。

    取值一律来自 Profile 里声明的原始值（不做根目录锚定、不换可执行文件）：
    签名要回答的是「Profile 声明的是不是同一份接入方式」，而不是「本机上解析成什么」。
    args 只保留字符串项，env 只保留字符串值，缺省分别按空数组与空对象。
    """
    config = channel_config if is_plain_object(channel_config) else {}
    raw_args = config.get('args')
    args = [item for item in raw_args if isinstance(item, str)] if isinstance(raw_args, list) else []
    raw_env = config.get('env')
    env = {}
    if is_plain_object(raw_env):
        for key in raw_env:
            if isinstance(raw_env[key], str):
                env[key] = raw_env[key]
    return {
        'transport': config['transport'].strip() if isinstance(config.get('transport'), str) else '',
        'command': config['command'].strip() if isinstance(config.get('command'), str) else '',
        'args': args,
        'url': config['url'].strip() if isinstance(config.get('url'), str) else '',
        'env': env,
        'root_hint': config['root_hint'].strip() if isinstance(config.get('root_hint'), str) else '',
    }


def resolve_root_hint(root_hint, path_roots, tool_name):
    """
    解析 root_hint 到锚点根目录。

    三种情形：没有声明 root_hint 时返回 None（没有锚点，不锚定）；
    path_roots 未提供时返回 None（核心不猜宿主环境，解析是适配器的职责）；
    path_roots 提供了但缺这个口令时抛错——猜一个根会读到另一个碰巧存在的同名文件。
    """
    key = root_hint.strip() if isinstance(root_hint, str) else ''
    if key == '':
        return None
    if is_plain_object(path_roots) is False:
        return None
    if key in path_roots and isinstance(path_roots[key], str) and path_roots[key].strip() != '':
        return path_roots[key].strip()
    available = '（空）' if len(path_roots) == 0 else '、'.join(js_sorted([str(item) for item in path_roots]))
    raise MountConfigError(
        '工具 ' + tool_name + ' 的 channel_config.root_hint 取值 ' + _json_text(key) +
        ' 在 options.pathRoots 里没有对应的根目录：' +
        '可用的口令是 ' + available + '。' +
        'root_hint 决定相对路径锚定在哪个根，猜一个根会读到另一个碰巧存在的同名文件。',
        {'toolName': tool_name, 'rootHint': key},
    )


def merge_provider_env(declared_env, provider_env):
    """
    合并子进程环境变量：只取字符串值，provider_env 覆盖同名声明值，空串丢弃。

    不自动注入 PATH 与 HOME，更不下发宿主环境：那是凭据泄露（D3）。
    宿主环境由适配器通过 provider_env 显式决定，SDK 不替它猜。
    """
    merged = {}
    for layer in (declared_env, provider_env):
        if is_plain_object(layer) is False:
            continue
        for key in layer:
            value = layer[key]
            if not isinstance(value, str) or value == '':
                continue
            merged[key] = value
    return merged


def normalize_mcp_server(channel_config, settings):
    """把 MCP 工具的 channel_config 归一化成 server 条目，并校验合法取值。"""
    tool_name = settings.get('toolName') if isinstance(settings.get('toolName'), str) else ''
    if is_plain_object(channel_config) is False:
        kind = 'None' if channel_config is None else type(channel_config).__name__
        raise MountConfigError(
            '工具 ' + tool_name + ' 的 channel_config 必须是对象，当前是 ' + kind + '。' +
            'MCP 通道需要知道 transport 与接入地址，无法从别的形状推断。',
            {'toolName': tool_name},
        )

    transport = channel_config['transport'].strip() if isinstance(channel_config.get('transport'), str) else ''
    if transport == '':
        raise MountConfigError(
            '工具 ' + tool_name + ' 的 MCP 通道缺少 channel_config.transport：' +
            '本运行时只支持 stdio 与 http 两种传输，猜一种会得到一个永远连不上的挂载。',
            {'toolName': tool_name},
        )
    if transport != 'stdio' and transport != 'http':
        raise MountConfigError(
            'MCP 通道只支持 stdio 与 http 两种传输，工具 ' + tool_name + ' 声明的是 ' +
            _json_text(transport) + '。传输方式认不出来就无法确定怎么与 Provider 建立连接。',
            {'toolName': tool_name, 'transport': transport},
        )

    if transport == 'http':
        url = channel_config['url'].strip() if isinstance(channel_config.get('url'), str) else ''
        if url == '':
            raise MountConfigError(
                '工具 ' + tool_name + ' 的 MCP http 传输需要 channel_config.url（MCP 端点地址），当前为空：' +
                '没有地址就无法建立连接，宁可拒绝也不产出一个连不上的条目。',
                {'toolName': tool_name},
            )
        # http 的 headers 必须一起带出来。否则带鉴权的 MCP 端点会在计划层丢掉
        # Authorization 之类的请求头，连接被拒却看不出是计划丢了东西还是端点配错了。
        # 只收字符串值的键：非字符串（数字、对象、null）塞进请求头只会在发送时才炸。
        raw_headers = channel_config.get('headers')
        if is_plain_object(raw_headers) is False:
            return {'transport': 'http', 'url': url}
        headers = {}
        header_keys = list(raw_headers.keys())
        header_keys.sort(key=lambda item: js_sort_key(str(item)))
        for key in header_keys:
            value = raw_headers[key]
            if isinstance(value, str):
                headers[str(key)] = value
        if len(headers) == 0:
            return {'transport': 'http', 'url': url}
        return {'transport': 'http', 'url': url, 'headers': headers}

    command = channel_config['command'].strip() if isinstance(channel_config.get('command'), str) else ''
    if command == '':
        raise MountConfigError(
            '工具 ' + tool_name + ' 的 MCP stdio 传输需要 channel_config.command（要启动的程序），当前为空：' +
            '没有可执行文件就拉不起 MCP 服务端。',
            {'toolName': tool_name},
        )

    root = resolve_root_hint(channel_config.get('root_hint'), settings.get('pathRoots'), tool_name)
    raw_args = channel_config.get('args')
    if not isinstance(raw_args, list):
        raw_args = []
    args = []
    for item in raw_args:
        if not isinstance(item, str) or item.strip() == '':
            continue
        args.append(anchor_path(item, root))

    node_executable = settings.get('nodeExecutable') if isinstance(settings.get('nodeExecutable'), str) else ''
    node_executable = node_executable.strip()
    command_text = node_executable if (command in NODE_COMMAND_NAMES and node_executable != '') else command

    return {
        'transport': 'stdio',
        'command': anchor_command_path(command_text, root, node_executable),
        'args': args,
        'env': merge_provider_env(channel_config.get('env'), settings.get('providerEnv')),
    }


def anchor_command_path(command, root, node_executable):
    """锚定命令本身：裸命令名交给宿主解析，带路径的相对命令按根目录锚定。"""
    if command in NODE_COMMAND_NAMES and isinstance(node_executable, str) and node_executable != '':
        return node_executable
    if looks_like_path(command) is False:
        return command
    return anchor_path(command, root)


def resolve_provider_key(tool, channel, fingerprint, providers):
    """
    解析工具的 provider_key（三级回退）。

    1. tool.provider_id 非空；
    2. providers 里 channel 与端点签名都匹配的那一条（多条取字典序最小）；
    3. 都解析不到时造稳定名 endpoint 加下划线加端点指纹——不能放弃聚合，
       否则退回「一个工具一个进程」。
    """
    provider_id = tool.get('provider_id')
    if isinstance(provider_id, str) and provider_id.strip() != '':
        return provider_id.strip()
    matched = []
    for provider in providers:
        if is_plain_object(provider) is False:
            continue
        declared = provider.get('channel')
        provider_channel = declared.strip() if isinstance(declared, str) and declared.strip() != '' else DEFAULT_CHANNEL
        if provider_channel != channel:
            continue
        if fingerprint8(endpoint_signature(provider.get('channel_config'))) != fingerprint:
            continue
        raw_id = provider.get('provider_id')
        identifier = raw_id.strip() if isinstance(raw_id, str) else ''
        if identifier != '':
            matched.append(identifier)
    matched = js_sorted(matched)
    return matched[0] if len(matched) > 0 else 'endpoint_' + fingerprint


def resolve_missing_channel(tool):
    """
    解析 channel 缺失时该回落到哪个通道。

    两种输入的「信息量」不同，不能统一成一种：
      - channel_config 存在且带 transport：接入描述已经说明怎么接，按 mcp 直连；
      - channel_config 缺失或为空：什么都没有，声称 mcp 只会得到「缺 transport」的错误，
        把一个「不知道」硬说成「知道，是 mcp」；此时按 http（经 CEP 代理取数）是唯一
        确定可行的通路，也是改造前旧 Profile 的历史行为。
    反过来也不能统一成 http：那会让「channel 忘了写但 channel_config 写全了」的
    Profile 被无谓地绕回代理，白丢直连能力。
    """
    config = tool.get('channel_config')
    if is_plain_object(config) is False:
        return {'channel': 'http', 'legacy': True}
    transport = config.get('transport')
    if isinstance(transport, str) and transport.strip() != '':
        return {'channel': 'mcp', 'legacy': False}
    return {'channel': 'http', 'legacy': True}


def assign_server_names(groups):
    """
    给每个端点分组分配 server 名。

    基名取组内 Provider 名字典序最小者清洗后的结果，保证同一份 Profile 换个工具顺序
    也得到同一个名字。清洗后撞名时按端点指纹字典序分配：先者保留基名，其余追加
    双下划线加指纹；仍冲突再追加下划线加序号。
    """
    ordered = sorted(groups.values(), key=lambda group: js_sort_key(group['fingerprint']))
    used = set()
    for group in ordered:
        candidates = js_sorted(group['providerKeys'])
        if len(candidates) > 0:
            base = sanitize_server_name(candidates[0])
        else:
            base = sanitize_server_name('endpoint_' + group['fingerprint'])
        name = base
        if name in used:
            name = base + '__' + group['fingerprint']
            suffix = 2
            while name in used:
                name = base + '__' + group['fingerprint'] + '_' + str(suffix)
                suffix += 1
        used.add(name)
        group['name'] = name
    return sorted(ordered, key=lambda group: js_sort_key(group['name']))


def build_allowlist(plan):
    """
    从接入计划里取出可自动放行的工具名。

    规则：只保留 mcp 双下划线 server 双下划线 tool 形态（三段、段非空、
    字符集 [A-Za-z0-9_-]）；去重并按字典序升序。宿主自带工具、skill 与 cli 通道的
    工具、形态不完整的名字一律丢弃。
    """
    allowed = plan.get('allowedTools') if is_plain_object(plan) else None
    if not isinstance(allowed, list):
        allowed = []
    return js_dedupe_sorted([item for item in allowed if is_mcp_tool_name(item)])


def is_mcp_tool_name(name):
    """
    判断名字是否是完整的 mcp 双下划线 server 双下划线 tool 形态。

    用双下划线切分后必须恰好三段：这样四段名与空段都会被丢掉，
    而不是被宽松匹配成某个不存在的工具。
    """
    if not isinstance(name, str):
        return False
    parts = name.split('__')
    if len(parts) != 3:
        return False
    if parts[0] != 'mcp':
        return False
    for part in parts:
        if part == '' or re.match(r'^[A-Za-z0-9_-]+$', part) is None:
            return False
    return True


def _json_text(value):
    """把一个短值渲染成带引号的文本，用于错误信息里的原样展示。"""
    return canonical_json(value)


def build_mount_plan(profile, options=None):
    """编译接入计划（13 个字段，见契约 mount-plan.schema.json）。"""
    if is_plain_object(profile) is False:
        kind = 'None' if profile is None else type(profile).__name__
        raise TypeError(
            'build_mount_plan 需要 Profile 对象：收到 ' + kind +
            '。Profile 是 CEP 下发的执行说明，字段语义全部依赖它的形状。'
        )

    settings = options if is_plain_object(options) else {}
    providers = profile.get('providers')
    if not isinstance(providers, list):
        providers = []
    tools = profile.get('tools')
    if not isinstance(tools, list):
        tools = []
    host_supports_cli = settings.get('hostSupportsCli') is not False
    environment = {
        'pathRoots': settings.get('pathRoots') if is_plain_object(settings.get('pathRoots')) else None,
        'nodeExecutable': settings.get('nodeExecutable') if isinstance(settings.get('nodeExecutable'), str) else '',
        'providerEnv': settings.get('providerEnv') if is_plain_object(settings.get('providerEnv')) else {},
    }

    warnings = []
    prompt_tools = []
    skills = []
    cli_tools = []
    tool_arguments = {}
    groups = {}
    legacy_http_endpoint = None

    for raw_tool in tools:
        if is_plain_object(raw_tool) is False:
            continue
        name = raw_tool['name'].strip() if isinstance(raw_tool.get('name'), str) else ''
        if name == '':
            warnings.append('Profile 里有一个工具没有 name，已跳过：它在宿主侧无法被调用。')
            continue

        declared_channel = raw_tool.get('channel')
        raw_channel = declared_channel.strip() if isinstance(declared_channel, str) else ''
        missing = resolve_missing_channel(raw_tool) if raw_channel == '' else None
        channel = missing['channel'] if raw_channel == '' else raw_channel
        if channel not in RECOGNIZED_CHANNELS:
            warnings.append('工具 ' + name + ' 的 channel 取值 ' + channel + ' 本运行时不认识，已跳过接入。')
            continue

        constraints = raw_tool.get('constraints')
        if is_plain_object(constraints) is False:
            constraints = {}
        description = raw_tool.get('description') if isinstance(raw_tool.get('description'), str) else ''
        config = raw_tool.get('channel_config')
        if is_plain_object(config) is False:
            config = {}

        if channel == 'skill':
            skill_name = config['name'].strip() if isinstance(config.get('name'), str) else ''
            skill_path = config['path'].strip() if isinstance(config.get('path'), str) else ''
            if skill_name == '' and skill_path == '':
                raise MountConfigError(
                    '工具 ' + name + ' 的 channel=skill 但 channel_config.name 与 channel_config.path 都为空：' +
                    '宿主既不知道挂哪份 Skill 也不知道去哪读，等于这条能力不存在。',
                    {'toolName': name},
                )
            root = resolve_root_hint(config.get('root_hint'), environment['pathRoots'], name)
            skills.append({
                'name': skill_name,
                'path': anchor_declared_path(skill_path, root),
                'providerKey': resolve_provider_key(
                    raw_tool, channel, fingerprint8(endpoint_signature(config)), providers
                ),
            })
            prompt_tools.append({
                'name': name,
                'channel': channel,
                'description': description,
                'constraints': constraints,
                'serverName': '',
            })
            continue

        if channel == 'cli':
            command = config['command'].strip() if isinstance(config.get('command'), str) else ''
            if command == '':
                raise MountConfigError(
                    '工具 ' + name + ' 的 channel=cli 需要 channel_config.command（要执行的程序），当前为空：' +
                    '没有命令就无法以命令行方式接入。',
                    {'toolName': name},
                )
            root = resolve_root_hint(config.get('root_hint'), environment['pathRoots'], name)
            cli_tools.append({
                'name': name,
                'providerKey': resolve_provider_key(
                    raw_tool, channel, fingerprint8(endpoint_signature(config)), providers
                ),
                'command': anchor_command_path(command, root, environment['nodeExecutable']),
                'argsTemplate': config.get('args_template') if isinstance(config.get('args_template'), str) else '',
            })
            if host_supports_cli is False:
                warnings.append(
                    '工具 ' + name + ' 的 channel 为 cli：宿主只接受 MCP 形态的工具白名单，' +
                    '该工具在本宿主里不会对模型可见。若需要它可用，请把该 Provider 改为 mcp 通道，' +
                    '或改用支持命令行通道的宿主。'
                )
            defaults = merge_default_layers(config, raw_tool)
            if has_any_key(defaults):
                tool_arguments[name] = defaults
            prompt_tools.append({
                'name': name,
                'channel': channel,
                'description': description,
                'constraints': constraints,
                'serverName': '',
            })
            continue

        if channel == 'http':
            if missing is not None and missing['legacy'] is True:
                # channel 与 channel_config 都缺失：按 http 走代理是唯一确定可行的通路。
                # 这类旧 Profile 在改造前就是这么工作的，因此不额外告警，只登记代理地址；
                # 首条声明决定地址，保证同一份 Profile 每次构建得到同一个 debugEndpoint。
                if legacy_http_endpoint is None:
                    provider_key = resolve_provider_key(
                        raw_tool, channel, fingerprint8(endpoint_signature(raw_tool.get('channel_config'))), providers
                    )
                    legacy_http_endpoint = '/v1/providers/' + provider_key + '/read'
            else:
                warnings.append(
                    '工具 ' + name + ' 的 channel 为 http：该通道只经 CEP 代理读取，属于调试通道，不进入白名单。'
                )
            prompt_tools.append({
                'name': name,
                'channel': channel,
                'description': description,
                'constraints': constraints,
                'serverName': '',
            })
            continue

        fingerprint = fingerprint8(endpoint_signature(raw_tool.get('channel_config')))
        provider_key = resolve_provider_key(raw_tool, channel, fingerprint, providers)
        group = groups.get(fingerprint)
        if group is None:
            group = {
                'fingerprint': fingerprint,
                'channelConfig': raw_tool.get('channel_config'),
                'providerKeys': [],
                'toolNames': [],
            }
            groups[fingerprint] = group
        group['providerKeys'].append(provider_key)
        group['toolNames'].append(name)

        defaults = merge_default_layers(config, raw_tool)
        if has_any_key(defaults):
            tool_arguments[name] = defaults

        prompt_tools.append({
            'name': name,
            'channel': channel,
            'description': description,
            'constraints': constraints,
            'serverName': '',
        })

    # providers 上只声明了 skill 通道的 Provider 也要补进 skills：
    # Skill 不是工具，无法从 tools 维度发现，漏掉它等于漏掉一整段行为指引。
    for provider in providers:
        if is_plain_object(provider) is False:
            continue
        declared = provider.get('channel')
        provider_channel = declared.strip() if isinstance(declared, str) and declared.strip() != '' else DEFAULT_CHANNEL
        if provider_channel != 'skill':
            continue
        raw_id = provider.get('provider_id')
        provider_key = raw_id.strip() if isinstance(raw_id, str) else ''
        config = provider.get('channel_config')
        if is_plain_object(config) is False:
            config = {}
        skill_name = config['name'].strip() if isinstance(config.get('name'), str) else ''
        skill_path = config['path'].strip() if isinstance(config.get('path'), str) else ''
        if skill_name == '' and skill_path == '':
            continue
        existed = False
        for item in skills:
            if item['name'] != skill_name:
                continue
            anchor = anchor_declared_path(
                skill_path, resolve_root_hint(config.get('root_hint'), environment['pathRoots'], provider_key)
            )
            if item['path'] == anchor:
                existed = True
                break
        if existed:
            continue
        root = resolve_root_hint(config.get('root_hint'), environment['pathRoots'], provider_key)
        skills.append({
            'name': skill_name,
            'path': anchor_declared_path(skill_path, root),
            'providerKey': provider_key if provider_key != '' else 'endpoint_' + fingerprint8(endpoint_signature(config)),
        })

    named_groups = assign_server_names(groups)
    mcp_servers = {}
    allowed_tools = []
    for group in named_groups:
        entry = normalize_mcp_server(group['channelConfig'], {
            'toolName': group['toolNames'][0] if len(group['toolNames']) > 0 else '',
            'pathRoots': environment['pathRoots'],
            'nodeExecutable': environment['nodeExecutable'],
            'providerEnv': environment['providerEnv'],
        })
        mcp_servers[group['name']] = entry
        for tool_name in group['toolNames']:
            allowed_tools.append('mcp__' + group['name'] + '__' + tool_name)

    server_name_of_tool = {}
    for group in named_groups:
        for tool_name in group['toolNames']:
            server_name_of_tool[tool_name] = group['name']
    for tool in prompt_tools:
        if tool['channel'] != 'mcp':
            continue
        if tool['name'] in server_name_of_tool:
            tool['serverName'] = server_name_of_tool[tool['name']]

    sorted_servers = {}
    server_keys = list(mcp_servers.keys())
    server_keys.sort(key=lambda item: js_sort_key(str(item)))
    for key in server_keys:
        sorted_servers[key] = mcp_servers[key]

    prompt = build_prompt({
        'sections': normalize_stable_sections(profile),
        'tools': prompt_tools,
        'includeSectionSource': settings.get('includeSectionSource') is True,
    })

    configured_denied = settings.get('deniedTools')
    if isinstance(configured_denied, list):
        denied_tools = [item for item in configured_denied if isinstance(item, str)]
    else:
        denied_tools = list(DEFAULT_DENIED_TOOLS)

    debug_endpoint = profile.get('debug_fetch_endpoint')
    if isinstance(debug_endpoint, str) and debug_endpoint.strip() != '':
        final_endpoint = debug_endpoint.strip()
    else:
        final_endpoint = legacy_http_endpoint

    return {
        'profileName': profile['profile_name'] if isinstance(profile.get('profile_name'), str) else '',
        'specVersion': profile['spec_version']
        if isinstance(profile.get('spec_version'), str) and profile['spec_version'].strip() != ''
        else 'unknown',
        'specHash': profile['spec_hash'] if isinstance(profile.get('spec_hash'), str) else '',
        'systemPrompt': prompt['systemPrompt'],
        'stableSections': prompt['stableSections'],
        'mcpServers': sorted_servers,
        'allowedTools': js_dedupe_sorted(allowed_tools),
        'skills': skills,
        'cliTools': cli_tools,
        'toolArguments': tool_arguments,
        'deniedTools': denied_tools,
        'warnings': warnings,
        'debugEndpoint': final_endpoint,
    }

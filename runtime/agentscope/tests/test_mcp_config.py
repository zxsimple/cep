"""
接入翻译（test_mcp_config）：MountPlan.mcpServers 到 AgentScope 配置模型的映射。

【测什么】
字段是否原样过桥（命令、参数、地址、请求头）、环境变量是否按 D3 的最小集下发、
非法输入是否拒绝而不是猜、白名单是否按服务名拆成裸名。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import pytest
from agentscope.mcp import HttpMCPConfig, MCPClient, StdioMCPConfig
from agentscope.permission import PermissionBehavior, PermissionMode

import cep_sdk_py as sdk

import runtime_agentscope as rsa


def test_stdio_entry_becomes_stdio_config(plan_json):
    config = rsa.to_mcp_config(plan_json['mcpServers']['metric_platform'], {'cwd': '/srv/cep'})
    assert isinstance(config, StdioMCPConfig)
    assert config.type == 'stdio_mcp'
    assert config.command == '/opt/fake/node'
    assert config.args == ['/srv/cep/mcp-server/src/server.js']
    assert config.cwd == '/srv/cep'
    # 计划里的 env 必须保留（Provider 靠它拿服务地址与身份）。
    assert config.env['CEP_BASE_URL'] == 'http://127.0.0.1:8010'


def test_stdio_env_carries_only_minimal_host_facts(plan_json):
    config = rsa.to_mcp_config(
        plan_json['mcpServers']['metric_platform'],
        {'hostEnv': {'PATH': '/usr/bin', 'HOME': '/home/demo', 'ANTHROPIC_API_KEY': 'sk-secret'}},
    )
    assert config.env['PATH'] == '/usr/bin'
    assert config.env['HOME'] == '/home/demo'
    # 凭据不下发 Provider（DECISIONS D3）。
    assert 'ANTHROPIC_API_KEY' not in config.env


def test_http_entry_becomes_http_config(plan_json):
    config = rsa.to_mcp_config(plan_json['mcpServers']['legacy_http'])
    assert isinstance(config, HttpMCPConfig)
    assert config.type == 'http_mcp'
    assert config.url == 'http://127.0.0.1:8010/mcp'
    assert config.headers == {'X-Demo': 'yes'}


def test_http_without_url_is_rejected():
    with pytest.raises(rsa.AgentScopeMountError) as caught:
        rsa.to_mcp_config({'transport': 'http'})
    assert 'url' in str(caught.value)


def test_stdio_without_command_is_rejected():
    with pytest.raises(rsa.AgentScopeMountError) as caught:
        rsa.to_mcp_config({'transport': 'stdio'})
    assert 'command' in str(caught.value)


def test_non_object_entry_is_rejected():
    with pytest.raises(rsa.AgentScopeMountError):
        rsa.to_mcp_config('not-an-object')


def test_build_client_passes_bare_tool_names_as_whitelist(plan_json):
    client = rsa.build_client(plan_json, 'metric_platform')
    assert isinstance(client, MCPClient)
    assert client.name == 'metric_platform'
    assert client.is_stateful is True
    assert sorted(client.enable_tools) == ['query_metric', 'query_ontology', 'search_kb']


def test_build_client_rejects_name_outside_agentscope_charset(plan_json):
    plan_json['mcpServers']['bad.name'] = plan_json['mcpServers']['metric_platform']
    with pytest.raises(rsa.AgentScopeMountError) as caught:
        rsa.build_client(plan_json, 'bad.name')
    assert 'bad.name' in str(caught.value)


def test_build_client_rejects_unknown_server(plan_json):
    with pytest.raises(rsa.AgentScopeMountError):
        rsa.build_client(plan_json, 'not_declared')


def test_permission_context_maps_allow_and_deny(plan_json):
    context = rsa.build_permission_context(plan_json)
    assert context.mode == PermissionMode.DONT_ASK
    assert sorted(context.allow_rules.keys()) == sorted(plan_json['allowedTools'])
    assert sorted(context.deny_rules.keys()) == ['Bash', 'Read', 'Write']
    rule = context.allow_rules['mcp__metric_platform__query_metric'][0]
    assert rule.behavior == PermissionBehavior.ALLOW
    assert rule.tool_name == 'mcp__metric_platform__query_metric'


def test_split_tool_name_takes_last_separator():
    """
    裸名规则与 SDK 闸门同一条：取最后一个双下划线之后。

    为什么不再按固定三段切：撞名端点的服务名自带双下划线指纹，SDK 的 is_tool_allowed
    会放行 mcp__a_b__cafa3589__tool_b，宿主按三段切却会判它拆不开——闸门说可调、适配器
    说找不到接入点，正是本轮要消灭的那类分叉。
    """
    assert rsa.split_tool_name('mcp__srv__tool') == ('srv', 'tool')
    assert rsa.split_tool_name('mcp__a_b__cafa3589__tool_b') == ('a_b__cafa3589', 'tool_b')
    # 首尾空白与 SDK 闸门同一口径：闸门裁过空白后放行，宿主不能因此拆不开。
    assert rsa.split_tool_name('  mcp__srv__tool  ') == ('srv', 'tool')
    # 拆不开的形态仍然拒绝：猜一个 server 会让调用落到另一个 Provider 上。
    assert rsa.split_tool_name('mcp__srv__') == (None, None)
    assert rsa.split_tool_name('Bash') == (None, None)
    assert rsa.split_tool_name('mcp__srv') == (None, None)
    assert rsa.split_tool_name(None) == (None, None)


def test_split_tool_name_agrees_with_sdk_bare_name():
    """
    宿主拆名与 SDK 裸名必须同一结论，逐条对着白名单核一遍。

    这是「两处规则」唯一的护栏：SDK 的闸门决定能不能调，宿主的拆名决定能不能找到客户端。
    两处规则一旦分叉，表现就是闸门放行、直调却报「接入点没有连接」——比直接拒绝更难查，
    因为它比对的是两段不同步的代码。撞名端点（服务名自带双下划线指纹）正是分叉最先暴露的
    输入，因此两条都放进来。
    """
    plan = {
        'allowedTools': [
            'mcp__metric_platform__query_metric',
            'mcp__a_b__cafa3589__tool_b',
        ],
        'deniedTools': [],
    }
    for full_name in plan['allowedTools']:
        server, bare = rsa.split_tool_name(full_name)
        verdict = sdk.is_tool_allowed(plan, full_name)
        assert verdict['allowed'] is True, full_name + ' 应被闸门放行'
        assert server is not None, full_name + ' 应能定位到接入点'
        assert bare == verdict['bareName'], full_name + ' 的裸名两处结论不一致'
    # 裸名调用：闸门放行，但宿主拆不出 server——直调时必须自己知道去哪个接入点，
    # 这是本宿主的事实，不能靠 split_tool_name 猜一个（猜错会把请求发给另一个 Provider）。
    assert sdk.is_tool_allowed(plan, 'tool_b')['allowed'] is True
    assert rsa.split_tool_name('tool_b') == (None, None)


def test_allowed_tools_grouped_by_server(plan_json):
    grouped = rsa.allowed_tools_by_server(plan_json)
    assert list(grouped.keys()) == ['metric_platform']
    assert grouped['metric_platform'] == ['query_metric', 'query_ontology', 'search_kb']


def test_whitelist_gate_denies_unlisted_tool(plan_json):
    assert rsa.assert_tool_allowed(plan_json, 'mcp__metric_platform__query_metric') is True
    with pytest.raises(rsa.ToolNotAllowedError) as caught:
        rsa.assert_tool_allowed(plan_json, 'mcp__metric_platform__drop_table')
    assert caught.value.allow_continue is False
    assert caught.value.code == 'tool_not_allowed'


def test_whitelist_gate_accepts_bare_name(plan_json):
    """裸名也放行：AgentScope 的 get_tool 要裸名，闸门不能只认全名。"""
    assert rsa.assert_tool_allowed(plan_json, 'query_metric') is True


def test_whitelist_gate_reason_is_the_sdk_text_verbatim(plan_json):
    """
    拒绝原因逐字来自 SDK，宿主不许自己再拼一遍。

    两个宿主对同一件事报两种说法时，接第四个宿主的人不知道该信哪个；文案本身就是契约。
    """
    name = 'mcp__metric_platform__drop_table'
    expected = sdk.is_tool_allowed(plan_json, name)['reason']
    with pytest.raises(rsa.ToolNotAllowedError) as caught:
        rsa.assert_tool_allowed(plan_json, name)
    assert str(caught.value) == expected
    assert 'Profile' in str(caught.value)

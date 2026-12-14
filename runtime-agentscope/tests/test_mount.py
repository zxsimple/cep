"""
挂载上下文（test_mount）：编译与拼装，不联网、不读真文件。

【测什么】
build_context 的产物是否就是宿主需要的四样东西（plan、systemPrompt、skillBodies、
warnings）、Skill 正文的注入位置、宿主不支持 CLI 时是否留下告警（静默跳过最伤人）。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import runtime_agentscope as rsa
from conftest import make_plan_options, make_profile


def test_build_context_returns_plan_and_prompt():
    context = rsa.build_context(make_profile(), make_plan_options())
    assert context['plan']['profileName'] == 'demo-scene'
    assert context['systemPrompt'].startswith('## role_and_constraints')
    assert '## 可用工具与口径' in context['systemPrompt']
    assert set(context['latency'].keys()) == {'resolve', 'route', 'build'}


def test_cli_tool_produces_visible_warning():
    context = rsa.build_context(make_profile(), make_plan_options())
    # 本宿主没有命令行执行器，cli 工具必须出现在告警里而不是被静默丢掉。
    joined = '\n'.join(context['warnings'])
    assert 'local_report' in joined


def test_allowed_tools_only_cover_mcp_channel():
    context = rsa.build_context(make_profile(), make_plan_options())
    assert context['plan']['allowedTools'] == [
        'mcp__metric_platform__query_metric',
        'mcp__metric_platform__query_ontology',
        'mcp__metric_platform__search_kb',
    ]
    assert 'cep-demo-skill' not in '\n'.join(context['plan']['allowedTools'])


def test_skill_body_is_appended_after_tool_section():
    plan = {
        'systemPrompt': '## role\n你是助手。',
        'skills': [],
        'warnings': [],
    }
    bodies = {'bodies': [{'name': 'cep-demo-skill', 'content': '先看口径，再下结论。', 'missing': False}]}
    prompt = rsa.compose_system_prompt(plan, bodies)
    assert prompt.startswith('## role')
    assert prompt.rstrip().endswith('先看口径，再下结论。')
    assert rsa.SKILL_SECTION_PREFIX in prompt


def test_empty_skill_body_is_not_injected():
    plan = {'systemPrompt': '## role\n你是助手。', 'skills': [], 'warnings': []}
    bodies = {'bodies': [{'name': 'x', 'content': '   ', 'missing': True}]}
    assert rsa.compose_system_prompt(plan, bodies) == '## role\n你是助手。'


def test_missing_skill_file_becomes_warning_not_error():
    profile = make_profile()
    for tool in profile['tools']:
        if tool['channel'] == 'skill':
            tool['channel_config']['path'] = 'skills/not-there/SKILL.md'
    context = rsa.build_context(profile, make_plan_options())
    assert context['skillBodies'][0]['missing'] is True
    assert any('读取失败' in item for item in context['warnings'])
    # 缺一份正文不该让整个挂载失败。
    assert context['systemPrompt'] != ''


def test_host_supports_cli_removes_warning():
    options = make_plan_options()
    options['hostSupportsCli'] = True
    context = rsa.build_context(make_profile(), options)
    assert 'local_report' not in '\n'.join(context['warnings'])


def test_path_anchoring_keeps_switches_and_anchors_paths():
    # 带开关参数的接入点：参数里的开关不得被当成路径拼到根上（DECISIONS D4）。
    profile = make_profile()
    for tool in profile['tools']:
        config = tool.get('channel_config') or {}
        if config.get('transport') == 'stdio':
            config['args'] = ['mcp-server/src/server.js', '--port', '8010']
    for provider in profile['providers']:
        config = provider.get('channel_config') or {}
        if config.get('transport') == 'stdio':
            config['args'] = ['mcp-server/src/server.js', '--port', '8010']

    from conftest import FAKE_ROOT

    context = rsa.build_context(profile, make_plan_options())
    entry = context['plan']['mcpServers']['metric_platform']
    assert entry['command'] == '/opt/fake/node'
    assert entry['args'][0] == FAKE_ROOT + '/mcp-server/src/server.js'
    assert entry['args'][1:] == ['--port', '8010']

"""
测试夹具（conftest）：路径、样例 Profile、样例接入计划。

【为什么这里自己拼 sys.path】
本包还没有发布到任何包索引，测试要能在一个干净的 checkout 里直接跑。两个目录
（runtime/agentscope 与 sdk/cep-sdk-py）都从本文件位置向上推导，不写死任何绝对路径。

【为什么样例 Profile 是手写的】
契约用例在 sdk/spec/cases 里，那是 SDK 的验收面；本包测的是「宿主接线」，需要的是
一个形状确定、不依赖网络的 Profile。手写一份最小 Profile 比拉真服务稳定，也不会因为
CEP 改了一个字段就让宿主测试红掉。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import os
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
RUNTIME_ROOT = os.path.dirname(HERE)
# 目录改成 runtime/agentscope 之后多了一层，代码根要退两级才到仓库根。
CODE_ROOT = os.path.dirname(os.path.dirname(RUNTIME_ROOT))
for extra in (RUNTIME_ROOT, os.path.join(CODE_ROOT, 'sdk', 'cep-sdk-py')):
    if extra not in sys.path:
        sys.path.insert(0, extra)

# 假的根目录：路径锚定只是字符串拼接，不需要真的存在。
FAKE_ROOT = os.path.join(RUNTIME_ROOT, 'tests', '.fake-root')


def make_profile():
    """一份最小但各通道齐全的 Profile。"""
    return {
        'schema_version': 1,
        'profile_name': 'demo-scene',
        'spec_version': '1.0.0',
        'spec_hash': 'sha256:demo',
        'stable_sections': [
            {'section': 'role_and_constraints', 'content': '你是时效分析助手。', 'source': 'prompt://demo/role'},
        ],
        'tools': [
            {
                'name': 'query_metric',
                'channel': 'mcp',
                'channel_config': {
                    'transport': 'stdio',
                    'command': 'node',
                    'args': ['mcp-server/src/server.js'],
                    'root_hint': 'cep',
                },
                'description': '查询指标',
                'constraints': {
                    'require_source_uri': True,
                    'measure': '转运时效',
                    'definition_version': 'v2.3',
                    'valid_from': '2026-11-01',
                    'measures': [{'measure': '转运时效', 'definition_version': 'v2.3'}],
                },
                'authz': {'scope': 'metric:read:sc', 'readonly': True},
                'argument_defaults': {},
            },
            {
                'name': 'query_ontology',
                'channel': 'mcp',
                'channel_config': {
                    'transport': 'stdio',
                    'command': 'node',
                    'args': ['mcp-server/src/server.js'],
                    'root_hint': 'cep',
                },
                'description': '查询本体',
                'constraints': {'measures': [{'measure': '转运时效'}]},
                'authz': {'scope': 'ontology:read:logistics'},
                'argument_defaults': {'domain': 'logistics/sc'},
            },
            {
                'name': 'search_kb',
                'channel': 'mcp',
                'channel_config': {
                    'transport': 'stdio',
                    'command': 'node',
                    'args': ['mcp-server/src/server.js'],
                    'root_hint': 'cep',
                },
                'description': '检索知识库',
                'constraints': {'require_source_uri': True, 'max_results': 5},
                'authz': {'scope': 'rag:read:kb'},
                'argument_defaults': {'query': '{task}'},
            },
            {
                'name': 'local_report',
                'channel': 'cli',
                'channel_config': {'command': 'node', 'args': ['tools/report.js'], 'root_hint': 'cep'},
                'description': '本地报表',
                'constraints': {},
                'argument_defaults': {},
            },
            {
                'name': 'legacy_proxy',
                'channel': 'http',
                'channel_config': {},
                'description': '旧版代理',
                'constraints': {},
                'argument_defaults': {},
            },
            {
                'name': 'cep-demo-skill',
                'channel': 'skill',
                'channel_config': {'name': 'cep-demo-skill', 'path': 'skills/demo/SKILL.md', 'root_hint': 'cep'},
                'description': '技能',
                'constraints': {},
                'argument_defaults': {},
            },
        ],
        'providers': [
            {
                'provider_id': 'metric_platform',
                'channel': 'mcp',
                'channel_config': {
                    'transport': 'stdio',
                    'command': 'node',
                    'args': ['mcp-server/src/server.js'],
                    'root_hint': 'cep',
                },
            },
            {
                'provider_id': 'ontology',
                'channel': 'mcp',
                'channel_config': {
                    'transport': 'stdio',
                    'command': 'node',
                    'args': ['mcp-server/src/server.js'],
                    'root_hint': 'cep',
                },
            },
            {
                'provider_id': 'rag',
                'channel': 'mcp',
                'channel_config': {
                    'transport': 'stdio',
                    'command': 'node',
                    'args': ['mcp-server/src/server.js'],
                    'root_hint': 'cep',
                },
            },
        ],
        'budget': {'max_input': 8192, 'output_reserve': 1024, 'degrade_order': ['skill']},
    }


def make_plan_options():
    """编译接入计划用的宿主环境事实。"""
    return {
        'pathRoots': {'cep': FAKE_ROOT},
        'nodeExecutable': '/opt/fake/node',
        'providerEnv': {'CEP_BASE_URL': 'http://127.0.0.1:8010'},
        'hostSupportsCli': False,
    }


@pytest.fixture()
def profile():
    """样例 Profile。"""
    return make_profile()


@pytest.fixture()
def plan(profile):
    """样例接入计划（不联网、不读盘）。"""
    import cep_sdk_py as sdk

    return sdk.build_mount_plan(profile, make_plan_options())


@pytest.fixture()
def plan_json():
    """一个手写的接入计划，字段名与结构完全按 MountPlan schema 写。"""
    return {
        'profileName': 'demo-scene',
        'specVersion': '1.0.0',
        'specHash': 'sha256:demo',
        'systemPrompt': '## role\n你是时效分析助手。\n',
        'stableSections': [{'section': 'role', 'content': '你是时效分析助手。', 'source': 'prompt://demo/role'}],
        'mcpServers': {
            'metric_platform': {
                'transport': 'stdio',
                'command': '/opt/fake/node',
                'args': ['/srv/cep/mcp-server/src/server.js'],
                'env': {'CEP_BASE_URL': 'http://127.0.0.1:8010'},
            },
            'legacy_http': {
                'transport': 'http',
                'url': 'http://127.0.0.1:8010/mcp',
                'headers': {'X-Demo': 'yes'},
            },
        },
        'allowedTools': [
            'mcp__metric_platform__query_metric',
            'mcp__metric_platform__query_ontology',
            'mcp__metric_platform__search_kb',
        ],
        'skills': [],
        'cliTools': [],
        'toolArguments': {
            'query_ontology': {'domain': 'logistics/sc'},
            'search_kb': {'query': '{task}'},
        },
        'deniedTools': ['Bash', 'Read', 'Write'],
        'warnings': [],
        'debugEndpoint': None,
    }

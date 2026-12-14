"""
工具入参（test_arguments）：默认参数合并、声明性约束过滤、必填项下放。

【为什么这几条必须锁住】
默认参数没补上，工具在清单里看着可用、实际调不动；声明性约束没滤掉，每次调用都被
服务端判参数不合法；必填项没从 schema 里摘掉，Agent 在校验阶段就被拦下，中间件根本
不会执行（这条是实测踩出来的，见 effective_input_schema 的注释）。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import cep_sdk_py as sdk

import runtime_agentscope as rsa

SCHEMA = {
    'type': 'object',
    'properties': {'query': {'type': 'string'}, 'max_results': {'type': 'integer'}},
    'required': ['query'],
}


def test_merge_arguments_accepts_bare_and_full_name():
    """全名与裸名都拿到同一份默认参数：名字形态的收敛在 SDK 的视图里做。"""
    plan = {'toolArguments': {'search_kb': {'query': '{task}'}}}
    bare, _ = rsa.merge_arguments(plan, 'search_kb', {}, task='任务')
    full, _ = rsa.merge_arguments(plan, 'mcp__metric_platform__search_kb', {}, task='任务')
    assert bare == {'query': '任务'}
    assert full == {'query': '任务'}


def test_plan_tool_view_is_not_implemented_here():
    """视图包装收进了 SDK：本包再留一份就是两套实现，且写错只表现为默认参数没生效。"""
    assert not hasattr(rsa, 'plan_tool_view')
    assert sdk.tool_argument_view(
        {'toolArguments': {'t': {'a': 1}}}, 'mcp__metric_platform__t'
    ) == {'name': 't', 'argument_defaults': {'a': 1}}


def test_defaults_are_applied_when_caller_omits_them():
    plan = {'toolArguments': {'query_ontology': {'domain': 'logistics/sc'}}}
    merged, warnings = rsa.merge_arguments(plan, 'mcp__metric_platform__query_ontology', {}, task='')
    assert merged == {'domain': 'logistics/sc'}
    assert warnings == []


def test_caller_wins_over_defaults():
    plan = {'toolArguments': {'query_ontology': {'domain': 'logistics/sc'}}}
    merged, _ = rsa.merge_arguments(
        plan, 'mcp__metric_platform__query_ontology', {'domain': 'logistics/sz'})
    assert merged['domain'] == 'logistics/sz'


def test_task_placeholder_is_replaced():
    plan = {'toolArguments': {'search_kb': {'query': '{task}'}}}
    merged, warnings = rsa.merge_arguments(plan, 'search_kb', {}, task='转运时效下降')
    assert merged['query'] == '转运时效下降'
    assert warnings == []


def test_missing_task_keeps_literal_and_warns():
    plan = {'toolArguments': {'search_kb': {'query': '{task}'}}}
    merged, warnings = rsa.merge_arguments(plan, 'search_kb', {}, task='')
    assert merged['query'] == '{task}'
    assert len(warnings) == 1
    assert '占位符' in warnings[0]


def test_declarative_constraints_are_dropped():
    merged = {'query': '时效', 'measures': [{'measure': '转运时效'}], 'valid_from': '2026-11-01'}
    args, dropped = rsa.filter_arguments(SCHEMA, merged)
    assert args == {'query': '时效'}
    assert dropped == ['measures', 'valid_from']


def test_unknown_argument_is_dropped_and_declared_key_kept():
    args, dropped = rsa.filter_arguments(SCHEMA, {'query': 'x', 'max_results': 3, 'nope': 1})
    assert args == {'query': 'x', 'max_results': 3}
    assert dropped == ['nope']


def test_filter_without_schema_keeps_everything():
    args, dropped = rsa.filter_arguments(None, {'a': 1, 'measures': []})
    assert args == {'a': 1, 'measures': []}
    assert dropped == []


def test_effective_schema_drops_scene_fixed_required():
    adjusted = rsa.effective_input_schema(SCHEMA, {'query': '{task}'})
    assert adjusted['required'] == []
    # 原对象不被改写：计划与 schema 由 SDK 产出，宿主不该就地改动。
    assert SCHEMA['required'] == ['query']


def test_effective_schema_keeps_required_without_defaults():
    assert rsa.effective_input_schema(SCHEMA, {}) is SCHEMA
    assert rsa.effective_input_schema(SCHEMA, {'other': 1}) is SCHEMA


def test_effective_schema_tolerates_missing_schema():
    assert rsa.effective_input_schema(None, {'query': 'x'}) is None

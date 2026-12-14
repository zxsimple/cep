"""
适配器助手测试（test_adapter_helpers）：三个宿主共用的消费逻辑。

【为什么单独测】
契约用例（sdk/spec/cases/shared-helpers.json）锁的是对外语义；这里补的是契约不覆盖
的边界：入参不改接入计划、返回的是拷贝、空白与数字的处理，以及「块数组不能被当成
字符串处理」这条踩过三次的坑——把块数组当字符串取只会得到 0 长度，数据明明在。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import cep_sdk_py as sdk


class Block:
    """最小块替身：属性形态（AgentScope 的块是类实例，不是字典）。"""

    def __init__(self, type, **fields):
        self.type = type
        for key, value in fields.items():
            setattr(self, key, value)


class Chunk:
    """最小 ToolChunk 替身：只有 content 与 state，没有 text 属性。"""

    def __init__(self, content, state='success'):
        self.content = content
        self.state = state


def assert_reason_not_allowed(verdict, name):
    """不在白名单时的 reason 必须逐字等于契约文案，且写明责任方。"""
    assert verdict['reason'] == (
        '工具 ' + name + ' 不在本场景的 Profile 工具清单里（MountPlan.allowedTools 白名单）：'
        '默认拒绝，不得调用。若这是必需的取数能力，应由 CEP 在 Profile 的 tools 里声明并重新下发，'
        '而不是由运行时临时放行。'
    )


# ---- 一、白名单闸门 ----------------------------------------------------


def test_full_and_bare_name_both_allowed():
    plan = {'allowedTools': ['mcp__metric_platform__query_metric'], 'deniedTools': []}
    full = sdk.is_tool_allowed(plan, 'mcp__metric_platform__query_metric')
    bare = sdk.is_tool_allowed(plan, 'query_metric')
    assert full == {'allowed': True, 'reason': '', 'bareName': 'query_metric'}
    assert bare == {'allowed': True, 'reason': '', 'bareName': 'query_metric'}


def test_tool_name_whitespace_is_trimmed():
    plan = {'allowedTools': ['mcp__metric_platform__query_metric']}
    verdict = sdk.is_tool_allowed(plan, '  mcp__metric_platform__query_metric  ')
    assert verdict['allowed'] is True
    assert verdict['bareName'] == 'query_metric'


def test_same_bare_name_on_other_server_is_denied():
    plan = {'allowedTools': ['mcp__a__query_metric']}
    verdict = sdk.is_tool_allowed(plan, 'mcp__b__query_metric')
    assert verdict['allowed'] is False
    assert verdict['bareName'] == 'query_metric'
    assert_reason_not_allowed(verdict, 'mcp__b__query_metric')


def test_full_name_requires_exact_match_even_if_bare_is_allowed():
    """
    白名单里只有裸名时，全名调用不放行：全名带着 server 信息，必须精确命中。

    这条不是过度严格：按裸名放行等于把请求发给任何同名工具，取到错数据源却不报错。
    """
    plan = {'allowedTools': ['query_metric']}
    verdict = sdk.is_tool_allowed(plan, 'mcp__any__query_metric')
    assert verdict['allowed'] is False


def test_denied_wins_over_allowed_both_name_shapes():
    plan = {
        'allowedTools': ['mcp__metric_platform__query_metric'],
        'deniedTools': ['query_metric'],
    }
    from_bare = sdk.is_tool_allowed(plan, 'mcp__metric_platform__query_metric')
    assert from_bare['allowed'] is False
    assert from_bare['reason'] == (
        '工具 mcp__metric_platform__query_metric 在 deniedTools 显式拒绝清单里：'
        '显式拒绝优先于白名单，不得调用。若确实需要，应由 CEP 在 Profile 的 deniedTools 里'
        '去掉它并重新下发，而不是由运行时临时放行。'
    )

    reversed_plan = {
        'allowedTools': ['mcp__metric_platform__query_metric'],
        'deniedTools': ['mcp__metric_platform__query_metric'],
    }
    from_full = sdk.is_tool_allowed(reversed_plan, 'query_metric')
    assert from_full['allowed'] is False
    assert 'deniedTools' in from_full['reason']


def test_denied_entry_whitespace_is_trimmed():
    plan = {'allowedTools': ['mcp__a__t'], 'deniedTools': ['  t  ']}
    assert sdk.is_tool_allowed(plan, 'mcp__a__t')['allowed'] is False


def test_empty_and_non_string_names_are_denied_with_host_side_reason():
    plan = {'allowedTools': ['mcp__metric_platform__query_metric']}
    for tool_name in ('', '   ', None, 0, ['query_metric']):
        verdict = sdk.is_tool_allowed(plan, tool_name)
        assert verdict['allowed'] is False
        assert verdict['bareName'] == ''
        assert verdict['reason'] == (
            '工具名为空：无法判定是否在白名单内，按默认拒绝处理。'
            '这是宿主接线的问题（回调没有给出工具名），不是 Profile 的问题：'
            '先修宿主侧的取值来源，再谈放行。'
        )


def test_null_and_malformed_plans_are_denied_without_raising():
    for plan in (None, [], 'plan', 7):
        verdict = sdk.is_tool_allowed(plan, 'query_metric')
        assert verdict['allowed'] is False
        assert verdict['bareName'] == 'query_metric'


def test_non_list_allow_and_deny_fields_are_tolerated():
    plan = {'allowedTools': 'mcp__a__t', 'deniedTools': {'t': True}}
    verdict = sdk.is_tool_allowed(plan, 't')
    assert verdict['allowed'] is False


def test_collided_server_name_bare_is_last_segment():
    name = 'mcp__a_b__cafa3589__tool_b'
    verdict = sdk.is_tool_allowed({'allowedTools': [name]}, name)
    assert verdict == {'allowed': True, 'reason': '', 'bareName': 'tool_b'}


def test_gate_does_not_mutate_plan():
    plan = {'allowedTools': ['mcp__a__t'], 'deniedTools': ['x']}
    snapshot = {'allowedTools': list(plan['allowedTools']), 'deniedTools': list(plan['deniedTools'])}
    sdk.is_tool_allowed(plan, 'mcp__a__t')
    sdk.is_tool_allowed(plan, 'mcp__a__nope')
    assert plan == snapshot


# ---- 二、默认参数视图 --------------------------------------------------


def test_argument_view_for_full_and_bare_name():
    plan = {'toolArguments': {'query_ontology': {'domain': 'logistics/sc'}}}
    expected = {'name': 'query_ontology', 'argument_defaults': {'domain': 'logistics/sc'}}
    assert sdk.tool_argument_view(plan, 'query_ontology') == expected
    assert sdk.tool_argument_view(plan, 'mcp__metric_platform__query_ontology') == expected


def test_argument_view_prefers_full_name_key_then_bare_name_key():
    plan = {
        'toolArguments': {
            'mcp__a__t': {'only_full': 1},
            't': {'only_bare': 2},
        }
    }
    assert sdk.tool_argument_view(plan, 'mcp__a__t')['argument_defaults'] == {'only_full': 1}
    assert sdk.tool_argument_view(plan, 'mcp__b__t')['argument_defaults'] == {'only_bare': 2}


def test_argument_view_skips_empty_full_name_entry_for_non_empty_bare_entry():
    plan = {'toolArguments': {'mcp__a__t': {}, 't': {'domain': 'd'}}}
    assert sdk.tool_argument_view(plan, 'mcp__a__t')['argument_defaults'] == {'domain': 'd'}


def test_argument_view_missing_tool_returns_empty_defaults():
    plan = {'toolArguments': {'query_ontology': {'domain': 'logistics/sc'}}}
    assert sdk.tool_argument_view(plan, 'search_kb') == {
        'name': 'search_kb',
        'argument_defaults': {},
    }


def test_argument_view_tolerates_null_and_empty_plan():
    assert sdk.tool_argument_view(None, 'mcp__x__query_metric') == {
        'name': 'query_metric',
        'argument_defaults': {},
    }
    assert sdk.tool_argument_view({}, 'mcp__x__query_metric') == {
        'name': 'query_metric',
        'argument_defaults': {},
    }
    assert sdk.tool_argument_view({'toolArguments': []}, 't') == {
        'name': 't',
        'argument_defaults': {},
    }


def test_argument_view_keeps_task_placeholder_literal():
    plan = {'toolArguments': {'search_kb': {'query': '{task}', 'max_results': 5}}}
    view = sdk.tool_argument_view(plan, 'mcp__metric_platform__search_kb')
    assert view['argument_defaults']['query'] == '{task}'


def test_argument_view_returns_copy_not_the_plan_table():
    plan = {'toolArguments': {'query_ontology': {'domain': 'logistics/sc'}}}
    view = sdk.tool_argument_view(plan, 'query_ontology')
    view['argument_defaults']['domain'] = '被调用方改脏了'
    assert plan['toolArguments']['query_ontology']['domain'] == 'logistics/sc'


def test_argument_view_feeds_merge_tool_arguments_end_to_end():
    """
    视图的用途就是喂给 merge_tool_arguments：写错的表现是「默认参数没生效」，
    而服务端只会回参数不合法，看不出根因，因此这里锁住整条链路。
    """
    plan = {'toolArguments': {'query_ontology': {'domain': 'logistics/sc'}}}
    view = sdk.tool_argument_view(plan, 'mcp__metric_platform__query_ontology')
    merged = sdk.merge_tool_arguments(view, {'query': '转运时效'}, {})
    assert merged == {'domain': 'logistics/sc', 'query': '转运时效'}


# ---- 三、工具结果取文本 ------------------------------------------------


def test_text_of_plain_string_is_returned_verbatim():
    assert sdk.extract_tool_result_text('  前后空白要保留  ') == '  前后空白要保留  '
    assert sdk.extract_tool_result_text('') == ''


def test_text_of_block_array_joins_text_blocks_only():
    value = [
        {'type': 'text', 'text': '证据一'},
        {'type': 'image', 'source': {'type': 'base64', 'data': 'AAAA'}},
        {'type': 'tool_use', 'id': 'toolu_x', 'name': 'query_metric', 'input': {}},
        {'type': 'text', 'text': '证据二'},
    ]
    assert sdk.extract_tool_result_text(value) == '证据一\n证据二'


def test_text_of_block_array_accepts_objects_not_only_dicts():
    value = [Block('text', text='属性形态的块'), Block('image', url='x')]
    assert sdk.extract_tool_result_text(value) == '属性形态的块'


def test_text_of_block_array_skips_empty_text_blocks():
    assert sdk.extract_tool_result_text([{'type': 'text', 'text': ''}]) == ''
    assert sdk.extract_tool_result_text(
        [{'type': 'text', 'text': '甲'}, {'type': 'text', 'text': ''}]
    ) == '甲'


def test_text_of_nested_content_and_output_blocks():
    nested = {'type': 'tool_result', 'content': [{'type': 'text', 'text': '嵌套 content'}]}
    output = {'type': 'tool_result', 'output': [{'type': 'text', 'text': '嵌套 output'}]}
    assert sdk.extract_tool_result_text(nested) == '嵌套 content'
    assert sdk.extract_tool_result_text(output) == '嵌套 output'
    # AgentScope 的 ToolChunk：属性形态的 content 块列表。
    assert sdk.extract_tool_result_text(Chunk([Block('text', text='chunk 文本')])) == 'chunk 文本'


def test_text_of_dsh_text_field():
    assert sdk.extract_tool_result_text({'text': 'DSH 返回值文本'}) == 'DSH 返回值文本'
    # text 字段不是字符串时落到下一个候选字段，而不是把它转换成字符串。
    assert sdk.extract_tool_result_text(
        {'text': 123, 'content': [{'type': 'text', 'text': '用 content'}]}
    ) == '用 content'


def test_text_prefers_content_over_output_when_both_present():
    value = {
        'content': [{'type': 'text', 'text': 'content 优先'}],
        'output': [{'type': 'text', 'text': 'output 不该被取'}],
    }
    assert sdk.extract_tool_result_text(value) == 'content 优先'


def test_text_of_null_empty_and_non_text_returns_empty_string():
    for value in (None, [], [{'type': 'image'}], {}, {'type': 'image'}, object()):
        assert sdk.extract_tool_result_text(value) == ''


def test_text_of_array_with_plain_strings():
    assert sdk.extract_tool_result_text(['裸字符串', {'type': 'text', 'text': '块'}]) == (
        '裸字符串\n块'
    )


def test_text_of_scalars_uses_ecmascript_rendering():
    """标量本身是值：丢掉会让「返回 0」看起来像「没有返回」。"""
    assert sdk.extract_tool_result_text(0) == '0'
    assert sdk.extract_tool_result_text(False) == 'false'
    assert sdk.extract_tool_result_text(True) == 'true'
    assert sdk.extract_tool_result_text(1.5) == '1.5'
    assert sdk.extract_tool_result_text(1e-07) == '1e-7'
    assert sdk.extract_tool_result_text(-0.0) == '0'


def test_text_never_raises_on_hostile_shapes():
    """取不到文本是事实，不是故障：任何形状都不许抛错。"""
    for value in (b'bytes', {'content': None}, {'output': {}}, [None, 3, True]):
        assert isinstance(sdk.extract_tool_result_text(value), str)


def test_text_is_not_serialized_structure():
    """
    反证：把块数组按结构序列化会得到一段看起来很完整、实际上不是证据的文本。

    这里同时钉住正向行为（只取 text 块）与反向事实（块结构本身不出现在结果里）。
    """
    value = [{'type': 'text', 'text': '证据'}]
    text = sdk.extract_tool_result_text(value)
    assert text == '证据'
    assert 'type' not in text
    assert '{' not in text

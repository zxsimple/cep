"""
场景解析测试（test_scene）：锁住契约用例不覆盖的边界。

【为什么单独测这一层】
契约用例（sdk/spec/cases/scene-resolution.json）锁的是对外语义与跨语言可比的那部分。
但有三件事只能在这一层断言：
  ① 纯函数性——同一份输入两次调用得到逐字段相同的结果，实现里不许藏会话记忆；
  ② 入参不被改写——规则是 Profile 下发的配置资产，改一次就会污染后续所有轮次；
  ③ 适配器的记法——把结果里的 scene 存回 last_scene，第三轮零命中时仍能拿到同一场景，
     这正是本次改造要修的实测缺陷。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import copy
import math

import pytest

import cep_sdk_py as sdk
from cep_sdk_py.scene import (
    SceneUnresolvedError,
    intent_rules_of,
    match_intent,
    normalize_intent_rules,
    resolve_scene,
)


def make_rule():
    """一条与线上同形的意图规则（Profile 编译后的原文形态）。"""
    return {
        'rule_id': 'rule_f923da3d3ce51e7f',
        'keywords': ['时效', '转运', '延误', '滞留', '华南'],
        'entities': ['华南区域', '转运中心', '干线'],
        'score': 0.95,
        'profile': 'timeliness-analysis',
    }


def test_facade_exports_scene_api():
    """门面必须导出场景解析的五个名字：适配器只 import 门面。"""
    assert sdk.normalize_intent_rules is normalize_intent_rules
    assert sdk.match_intent is match_intent
    assert sdk.resolve_scene is resolve_scene
    assert sdk.intent_rules_of is intent_rules_of
    assert sdk.SceneUnresolvedError is SceneUnresolvedError
    assert sdk.SCENE_UNRESOLVED_CODE == 'SCENE_UNRESOLVED'


def test_same_input_twice_gives_same_result():
    """同一份输入两次调用得到逐字段相同的结果（实现里没有会话记忆）。"""
    payload = {'task': '华南区域转运时效下降', 'rules': [make_rule()]}
    assert resolve_scene(payload) == resolve_scene(payload)


def test_without_last_scene_always_raises():
    """不带 last_scene 时第二次调用仍然抛错：记忆不在实现里。"""
    rules = [make_rule()]
    for _ in range(2):
        with pytest.raises(SceneUnresolvedError):
            resolve_scene({'task': '那改善建议呢', 'rules': rules})


def test_adapter_memory_keeps_scene_across_rounds():
    """适配器把结果里的 scene 记回 last_scene，第三轮零命中仍是同一场景。"""
    rules = [make_rule()]
    first = resolve_scene({'task': '华南区域转运时效下降', 'rules': rules})
    assert first['reason'] == 'intent_rules'
    memory = first['scene']

    second = resolve_scene({'task': '那改善建议呢，按 SOP 该怎么做', 'rules': rules, 'lastScene': memory})
    assert second['reason'] == 'memory'
    assert second['scene'] == 'timeliness-analysis'
    memory = second['scene']

    third = resolve_scene({'task': '再往下说一层', 'rules': rules, 'lastScene': memory})
    assert third['reason'] == 'memory'
    assert third['scene'] == 'timeliness-analysis'


def test_unresolved_error_shape():
    """零命中且无记忆无默认场景时抛 SceneUnresolvedError，带 code 与可选场景。"""
    rules = [make_rule(), {'rule_id': 'rule_b', 'keywords': ['退款'], 'profile': 'refund-analysis'}]
    with pytest.raises(SceneUnresolvedError) as caught:
        resolve_scene({'task': '无关任务', 'rules': rules})
    error = caught.value
    assert error.name == 'SceneUnresolvedError'
    assert error.code == 'SCENE_UNRESOLVED'
    assert error.allow_continue is False
    assert error.allowContinue is False
    assert error.available_scenes == ['timeliness-analysis', 'refund-analysis']
    assert error.availableScenes == ['timeliness-analysis', 'refund-analysis']
    assert error.task == '无关任务'
    assert '可选场景：timeliness-analysis、refund-analysis。' in str(error)


def test_unresolved_error_truncates_by_code_point():
    """错误信息里的任务按码点截断：emoji 不会被切成半个字符。"""
    rules = [make_rule()]
    task = '🙂' * 41
    with pytest.raises(SceneUnresolvedError) as caught:
        resolve_scene({'task': task, 'rules': rules})
    # 40 个码点加省略号；若按 UTF-16 码元切，40 个码元只够 20 个 emoji。
    assert '任务「' + '🙂' * 40 + '…」' in str(caught.value)


def test_resolve_scene_does_not_mutate_input():
    """resolve_scene 不改写入参：规则数组与其中的词表原样保留。"""
    rules = [make_rule()]
    snapshot = copy.deepcopy(rules)
    resolve_scene({
        'task': '华南区域转运时效下降',
        'rules': rules,
        'lastScene': 'refund-analysis',
        'defaultScene': 'x',
    })
    assert rules == snapshot


def test_normalize_returns_fresh_containers():
    """normalize_intent_rules 返回新数组与新词表：改结果不污染入参。"""
    rules = [make_rule()]
    snapshot = copy.deepcopy(rules)
    normalized = normalize_intent_rules(rules)
    normalized['rules'][0]['keywords'].append('被塞进来的词')
    normalized['rules'].append({'ruleId': 'extra'})
    assert rules == snapshot


def test_intent_rules_of_returns_copy():
    """intent_rules_of 返回拷贝：调用方排序或改写不影响 Profile。"""
    profile = {'intent_rules': [make_rule()]}
    taken = intent_rules_of(profile)
    taken.reverse()
    taken.append({'rule_id': 'extra'})
    assert len(profile['intent_rules']) == 1
    assert profile['intent_rules'][0]['rule_id'] == 'rule_f923da3d3ce51e7f'


def test_match_intent_returns_fresh_hit_lists():
    """match_intent 的 keywords 与 entities 是命中词的新数组。"""
    rules = [make_rule()]
    hit = match_intent('华南区域转运时效下降', rules)
    hit['keywords'].append('污染')
    hit['entities'].append('污染')
    again = match_intent('华南区域转运时效下降', rules)
    assert again['keywords'] == ['时效', '转运', '华南']
    assert again['entities'] == ['华南区域']


def test_score_defaults_to_zero_but_keeps_negative():
    """score 缺失取 0，负数是有限数因此原样保留。"""
    normalized = normalize_intent_rules([
        {'profile': 'a-scene', 'keywords': ['时效']},
        {'profile': 'b-scene', 'keywords': ['时效'], 'score': -2.5},
    ])
    assert normalized['rules'][0]['score'] == 0
    assert normalized['rules'][1]['score'] == -2.5
    assert normalized['skipped'] == 0


def test_score_float_nan_defaults_to_zero():
    """NaN 不是有限数，取 0：JSON 里不出现 NaN，但适配器可能直接构造出这个值。"""
    normalized = normalize_intent_rules([
        {'profile': 'a-scene', 'keywords': ['时效'], 'score': math.nan},
        {'profile': 'b-scene', 'keywords': ['时效'], 'score': math.inf},
    ])
    assert normalized['rules'][0]['score'] == 0
    assert normalized['rules'][1]['score'] == 0


def test_non_string_task_is_empty_task():
    """非字符串任务一律按空任务处理，不抛错。"""
    rules = [make_rule()]
    for task in (None, 42, True, {}, []):
        assert match_intent(task, rules) is None


def test_blank_keywords_never_match_everything():
    """空串关键词不会命中一切：归一化阶段就被丢掉。"""
    normalized = normalize_intent_rules([
        {'profile': 'only-blank', 'keywords': ['', '   '], 'entities': []}
    ])
    assert normalized['rules'] == []
    assert normalized['skipped'] == 1
    assert match_intent('任何任务文本', [{'profile': 'only-blank', 'keywords': ['']}]) is None


def test_available_scenes_deduped_in_declaration_order():
    """可选场景清单去重且保持声明顺序，默认场景排在最后。"""
    rules = [
        {'profile': 'timeliness-analysis', 'keywords': ['时效']},
        {'profile': 'refund-analysis', 'keywords': ['退款']},
        {'profile': 'timeliness-analysis', 'keywords': ['转运']},
    ]
    with pytest.raises(SceneUnresolvedError) as caught:
        resolve_scene({'task': '无关任务', 'rules': rules})
    assert caught.value.available_scenes == ['timeliness-analysis', 'refund-analysis']


def test_optional_scene_names_are_trimmed():
    """last_scene 与 default_scene 两侧空白被裁掉，返回的场景名不留空白。"""
    rules = [make_rule()]
    from_memory = resolve_scene({'task': '无关任务', 'rules': rules, 'lastScene': '  refund-analysis  '})
    assert from_memory['scene'] == 'refund-analysis'
    from_default = resolve_scene({'task': '无关任务', 'rules': rules, 'defaultScene': '\ttimeliness-analysis\n'})
    assert from_default['scene'] == 'timeliness-analysis'


def test_malformed_rules_do_not_take_order_slot():
    """坏规则不占位：order 是归一化后的下标。"""
    rules = [
        None,
        {'profile': '', 'keywords': ['时效']},
        {'rule_id': 'rule_ok', 'keywords': ['时效'], 'profile': 'timeliness-analysis'},
    ]
    hit = match_intent('时效', rules)
    assert hit['order'] == 0
    assert hit['ruleId'] == 'rule_ok'

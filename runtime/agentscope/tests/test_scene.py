"""
场景解析接线的测试（test_scene）。

【要锁住的缺陷】
改造前本宿主从配置里拿固定场景，多轮对话丢场景的缺陷原样存在：第三轮「那改善建议呢，
按 SOP 该怎么做」不含任何关键词，服务端版解析会 Fail Closed。现在每轮执行前用本轮
任务文本解析场景，判据是「命中即采用、零命中沿用上一次」。

【为什么这些用例不联网】
场景解析是纯本地判定：规则随 Profile 下发，记忆在适配器里。用 build_context 编译一份
手写 Profile 就够了；真连 MCP 的部分由 test_host_wiring 负责。切成「编译」与「连接」
两段是为了让这条判据在不稳定的网络也能被每次 CI 跑到。

【覆盖】
  1. 命中规则：resolved_by 是 intent_rules；
  2. 零命中沿用上一次：resolved_by 是 agent_default；
  3. 无记忆且无默认场景：抛 SceneUnresolvedError；
  4. 运行时多轮：第二轮沿用第一轮的口径，账本同样体现；
  5. 命中别的场景但取不到它的 Profile：告警并保持当前场景，账本记沿用；
  6. 命中别的场景且本地有缓存：按缓存切换，账本记命中。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import asyncio

import pytest

import cep_sdk_py as sdk

import runtime_agentscope as rsa
from conftest import make_plan_options

# 时效场景与客诉场景的两条意图规则（形状与真实 Profile 编译产物一致）。
INTENT_RULES = [
    {
        'rule_id': 'rule_timeliness',
        'keywords': ['时效', '转运', '延误', '滞留'],
        'entities': ['华南区域', '干线'],
        'score': 0.95,
        'profile': 'timeliness-analysis',
    },
    {
        'rule_id': 'rule_complaint',
        'keywords': ['客诉', '投诉', '工单'],
        'entities': ['投诉工单'],
        'score': 0.9,
        'profile': 'complaint-analysis',
    },
]


def scene_profile(name, rules=None, prompt=None):
    """造一份只含稳定段与意图规则、不含任何工具的最小 Profile。"""
    return {
        'schema_version': 1,
        'profile_name': name,
        'spec_version': '1.0.0',
        'spec_hash': 'sha256:demo',
        'stable_sections': [
            {
                'section': 'role_and_constraints',
                'content': prompt or ('你是' + name + '助手。回答必须带来源 URI。'),
                'source': 'prompt://demo/role',
            },
        ],
        'tools': [],
        'providers': [],
        'budget': {'max_input': 12000, 'output_reserve': 2000},
        'policy': {},
        'intent_rules': rules if isinstance(rules, list) else [],
        'turn_template': {'content': '本轮问题：{task}'},
        'fail_closed': {'on_critical_missing': 'block'},
    }


def mounted_runtime(tmp_path, profile, scene):
    """装好上下文的运行时：只走编译，不连 MCP。"""
    runtime = rsa.AgentScopeRuntime({'home': str(tmp_path), 'scene': scene})
    context = rsa.build_context(profile, make_plan_options())
    runtime.attach_context(context, scene)
    return runtime


def test_tracker_reports_intent_rules_on_hit():
    """命中规则：解析来源必须是 intent_rules。"""
    tracker = rsa.SceneTracker(rules=INTENT_RULES, default_scene='timeliness-analysis')
    result = tracker.resolve('最近华南区域转运时效为什么下降？')

    assert result['scene'] == 'timeliness-analysis'
    assert result['matched'] is True
    assert result['reason'] == 'intent_rules'
    assert result['resolvedBy'] == 'intent_rules'


def test_tracker_keeps_last_scene_on_zero_hit():
    """零命中沿用上一次：第三句不含关键词，仍然属于同一场景。"""
    tracker = rsa.SceneTracker(rules=INTENT_RULES, default_scene='timeliness-analysis')
    tracker.resolve('最近华南区域转运时效为什么下降？')

    second = tracker.resolve('那改善建议呢，按 SOP 该怎么做')
    assert second['matched'] is False
    assert second['scene'] == 'timeliness-analysis'
    assert second['reason'] == 'memory'
    assert second['resolvedBy'] == 'agent_default'
    assert tracker.last_scene == 'timeliness-analysis'


def test_tracker_raises_without_memory_or_default():
    """无记忆且无默认场景时必须抛错，不许静默用一个空场景跑。"""
    tracker = rsa.SceneTracker(rules=[], default_scene=None)
    with pytest.raises(sdk.SceneUnresolvedError) as captured:
        tracker.resolve('帮我看点东西')
    assert captured.value.code == 'SCENE_UNRESOLVED'
    assert '本地场景解析失败' in str(captured.value)


def test_runtime_multi_turn_keeps_scene_and_ledger(tmp_path):
    """同一运行时连续两轮：第二轮沿用第一轮场景，账本 resolved_by 是沿用。"""
    profile = scene_profile('timeliness-analysis', INTENT_RULES)
    runtime = mounted_runtime(tmp_path, profile, 'timeliness-analysis')

    first = asyncio.run(runtime.scene_for_turn('最近华南区域转运时效为什么下降？'))
    second = asyncio.run(runtime.scene_for_turn('那改善建议呢，按 SOP 该怎么做'))

    assert first['resolvedBy'] == 'intent_rules'
    assert second['reason'] == 'memory'
    assert second['resolvedBy'] == 'agent_default'
    assert second['scene'] == 'timeliness-analysis'
    assert runtime.scene == 'timeliness-analysis'

    written = runtime.record(
        outcome='success',
        turns={'messages': 2, 'toolCalls': 0, 'toolResults': 0},
        decisions={'round': 2},
    )
    record = written['record']
    assert record['profile'] == 'timeliness-analysis', '账本的口径字段就是本轮场景名'
    assert record['resolved_by'] == 'agent_default', '沿用不是命中，账本必须区分'
    assert record['decisions']['resolution']['reason'] == 'memory'
    assert record['decisions']['round'] == 2, '宿主自己的决定不许被解析留痕挤掉'


def test_runtime_warns_and_keeps_scene_without_cached_profile(tmp_path):
    """命中别的场景但取不到它的 Profile：告警并保持当前场景。"""
    rules = INTENT_RULES
    profile = scene_profile('timeliness-analysis', rules)
    warnings = []
    runtime = rsa.AgentScopeRuntime({
        'home': str(tmp_path),
        'scene': 'timeliness-analysis',
        'cacheDir': str(tmp_path / 'profiles'),
        'logger': {'info': lambda text: None, 'warn': warnings.append},
    })

    runtime.attach_context(rsa.build_context(profile, make_plan_options()), 'timeliness-analysis')
    result = asyncio.run(runtime.scene_for_turn('看看投诉工单的客诉根因'))

    # 取不到目标场景的 Profile：不许静默重挂，这一轮仍是旧场景、旧口径。
    assert result['scene'] == 'timeliness-analysis'
    assert result['switched'] is False
    assert result['switchBlocked'] is True
    assert runtime.scene == 'timeliness-analysis'
    assert any('不重挂' in text for text in warnings), '必须留下告警，不能静默按旧场景作答'

    record = runtime.record(turns={'messages': 1, 'toolCalls': 0, 'toolResults': 0})['record']
    assert record['profile'] == 'timeliness-analysis'
    assert record['resolved_by'] == 'agent_default'
    assert record['decisions']['resolution']['requested_scene'] == 'complaint-analysis'
    assert record['decisions']['resolution']['switch_blocked'] is True


def test_runtime_switches_scene_with_cached_profile(tmp_path):
    """命中别的场景且本地有缓存：按缓存切换，账本记命中。"""
    timeliness = scene_profile('timeliness-analysis', INTENT_RULES)
    complaint = scene_profile('complaint-analysis', [], prompt='你是客诉分析助手。')
    cache_dir = str(tmp_path / 'profiles')
    runtime = rsa.AgentScopeRuntime({
        'home': str(tmp_path),
        'scene': 'timeliness-analysis',
        'cacheDir': cache_dir,
    })
    runtime.attach_context(rsa.build_context(timeliness, make_plan_options()), 'timeliness-analysis')
    # 预热目标场景的缓存：模拟「该场景曾在本机取过一次 Profile」这个前置条件。
    sdk.write_cached_profile({
        'cacheDir': cache_dir,
        'scene': 'complaint-analysis',
        'profile': complaint,
        'fetchedAt': '2026-12-14T12:00:00+08:00',
    })

    result = asyncio.run(runtime.scene_for_turn('看看投诉工单的客诉根因'))

    assert result['scene'] == 'complaint-analysis', '有缓存时按解析结果切换'
    assert result['switched'] is True
    assert result['switchBlocked'] is False
    assert result['resolvedBy'] == 'intent_rules'
    assert runtime.scene == 'complaint-analysis'
    assert runtime.context['systemPrompt'].startswith('## role_and_constraints')
    assert '客诉分析助手' in runtime.context['systemPrompt'], 'systemPrompt 必须真的换成目标场景的'

    record = runtime.record(turns={'messages': 1, 'toolCalls': 0, 'toolResults': 0})['record']
    assert record['profile'] == 'complaint-analysis'
    assert record['resolved_by'] == 'intent_rules'
    assert record['decisions']['resolution']['switch_blocked'] is False

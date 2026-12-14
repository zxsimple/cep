"""
账本（test_ledger）：字段、摘要与落盘。

【测什么】
记录字段是否齐全、tools_supplied 是否带上 constraints 与 authz、hash 是否排除了 ts
（同一份内容在不同时刻必须同 hash）、ts 的微秒规则（零毫秒不写小数）、落盘是否一行一条。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import json
import os

import pytest

import runtime_agentscope as rsa
from conftest import make_profile

PLAN = {
    'mcpServers': {'metric_platform': {'transport': 'stdio'}},
    'allowedTools': ['mcp__metric_platform__query_metric'],
    'skills': [{'name': 'demo'}],
    'cliTools': [],
}


def build(now_ms=1766000000000, **overrides):
    options = {
        'profile': make_profile(),
        'scene': 'demo-scene',
        'principal': 'sub:u-demo@sf',
        'plan': PLAN,
        'turns': {'messages': 2, 'toolCalls': 1, 'toolResults': 1},
        'outcome': 'success',
        'latency': {'resolve': 12, 'route': 0, 'build': 3},
        'nowMs': now_ms,
    }
    options.update(overrides)
    return rsa.build_turn_record(options)


def test_record_fields_follow_contract():
    record = build()
    expected = [
        'manifest_id', 'bundle_id', 'spec_version', 'profile', 'principal_ref', 'resolved_by',
        'preloaded', 'tools_supplied', 'decisions', 'conflicts', 'dropped',
        'budget_declared', 'runtime_usage', 'latency_ms', 'outcome', 'error', 'hash', 'ts',
    ]
    assert list(record.keys()) == expected
    assert record['profile'] == 'demo-scene'
    assert record['spec_version'] == '1.0.0'
    assert record['outcome'] == 'success'
    assert record['error'] is None
    assert record['budget_declared']['max_input'] == 8192
    assert record['budget_declared']['degrade_order'] == ['skill']


def test_tools_supplied_carries_constraints_and_authz():
    record = build()
    names = [item['name'] for item in record['tools_supplied']]
    assert names == ['query_metric', 'query_ontology', 'search_kb', 'local_report', 'legacy_proxy', 'cep-demo-skill']
    metric = record['tools_supplied'][0]
    assert metric['constraints']['measure'] == '转运时效'
    assert metric['authz']['scope'] == 'metric:read:sc'


def test_preloaded_only_collects_named_sections():
    record = build()
    assert record['preloaded'] == [{
        'section': 'role_and_constraints',
        'source': 'prompt://demo/role',
        'reason': 'stable',
    }]


def test_hash_ignores_ts_and_is_stable():
    first = build(manifestId='manifest_fixed', bundleId='bundle_fixed', now_ms=1766000000000)
    second = build(manifestId='manifest_fixed', bundleId='bundle_fixed', now_ms=1766000123000)
    assert first['ts'] != second['ts']
    assert first['hash'] == second['hash']
    assert first['hash'].startswith('sha256:')


def test_generated_ids_differ_per_record():
    first = build(now_ms=1766000000000)
    second = build(now_ms=1766000000000)
    assert first['manifest_id'] != second['manifest_id']
    assert first['hash'] != second['hash']


def test_hash_is_reproducible_with_injected_ids():
    first = build(manifestId='manifest_fixed', bundleId='bundle_fixed', now_ms=1766000000000)
    second = build(manifestId='manifest_fixed', bundleId='bundle_fixed', now_ms=1766000000001)
    assert first['hash'] == second['hash']


def test_ts_has_no_fraction_when_millis_are_zero():
    # 1766000000000 毫秒对应整秒，微秒为零时不得写 .000000。
    record = build(now_ms=1766000000000)
    assert record['ts'].endswith('+08:00')
    assert '.' not in record['ts']


def test_ts_has_six_digits_when_millis_are_not_zero():
    record = build(now_ms=1766000000123)
    assert record['ts'].endswith('.123000+08:00')


def test_mount_summary_is_derived_from_plan_only():
    record = build()
    assert record['decisions']['mount'] == {
        'servers': ['metric_platform'],
        'merged_providers': [],
        'channels': ['mcp', 'skill'],
    }
    assert record['decisions']['runtime'] == rsa.RUNTIME_LABEL


def test_non_success_requires_error():
    with pytest.raises(TypeError) as caught:
        build(outcome='degraded')
    assert 'error' in str(caught.value)


def test_missing_budget_is_rejected():
    broken = make_profile()
    del broken['budget']
    with pytest.raises(TypeError):
        build(profile=broken)


def test_write_record_appends_one_line(tmp_path):
    record = build(manifestId='manifest_fixed', bundleId='bundle_fixed')
    path = rsa.write_record(record, str(tmp_path))
    assert os.path.basename(path) == 'manifest_fixed.jsonl'
    assert os.path.basename(os.path.dirname(path)) == record['ts'][:10]
    with open(path, 'r', encoding='utf-8') as handle:
        lines = handle.read().splitlines()
    assert len(lines) == 1
    assert json.loads(lines[0])['manifest_id'] == 'manifest_fixed'

    rsa.write_record(record, str(tmp_path))
    with open(path, 'r', encoding='utf-8') as handle:
        assert len(handle.read().splitlines()) == 2


def test_write_record_requires_root():
    with pytest.raises(TypeError):
        rsa.write_record(build(), '')

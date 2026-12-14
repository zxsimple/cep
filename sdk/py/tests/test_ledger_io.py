"""
账本的 IO 测试：落盘位置、JSONL 追加、批量回传、重试耗尽后的停投。

账本是离线期间的唯一审计凭证，因此「写到哪、写成什么、失败之后怎么办」都必须有用例。
"""

import json
import os

import pytest

from cep_sdk_py.canonical import canonical_json
from cep_sdk_py.ledger import (
    MAX_BATCH_RECORDS,
    build_ledger_record,
    create_ledger,
    post_ledger_batch,
    round3,
    shanghai_iso,
    write_ledger_line,
)

PROFILE = {
    'profile_name': 'timeliness-analysis',
    'spec_version': '1.0.0',
    'spec_hash': 'sha256:' + 'b' * 64,
    'stable_sections': [{'section': 'role', 'content': '你是时效分析助手。', 'source': 'prompt://x'}],
    'tools': [{'name': 'query_metric', 'constraints': {'measure': '转运时效'}}],
    'budget': {'max_input': 12000, 'output_reserve': 3000, 'degrade_order': ['optional_memory']},
}


def _input(**overrides):
    payload = {
        'profile': PROFILE,
        'scene': 'timeliness-analysis',
        'principal': 'sub:u-test@sf',
        'outcome': 'success',
        'manifestId': 'manifest_01JCEPMANIFEST0000000001',
        'bundleId': 'bundle_01JCEPBUNDLE00000000001',
        'nowMs': 1796726580000,
        'latency': {'resolve': 1.23456, 'route': 0.5, 'build': 2},
        'usage': {'input': 100, 'output': 20},
    }
    payload.update(overrides)
    return payload


def test_shanghai_iso_precision():
    """整毫秒不写小数部分；非零毫秒写六位微秒（D6）。"""
    assert shanghai_iso(1796726520000) == '2026-12-08T18:42:00+08:00'
    assert shanghai_iso(1796726520123) == '2026-12-08T18:42:00.123000+08:00'
    assert shanghai_iso(0) == '1970-01-01T08:00:00+08:00'


def test_round3_uses_js_rounding():
    """三位小数按 JS 的 Math.round 口径（四舍五入向正无穷），不是银行家舍入。"""
    assert round3(1.23456) == 1.235
    assert round3(2.5) == 2.5
    assert round3(0.0005) == 0.001
    assert round3(-0.0005) == 0
    assert round3(None) == 0


def test_write_ledger_line_appends_canonical_jsonl(tmp_path):
    """按 ts 的日期分目录落 JSONL，每行是整条记录的规范化 JSON。"""
    record = build_ledger_record(_input())
    target = write_ledger_line(record, {'root': str(tmp_path)})
    assert target == os.path.join(str(tmp_path), '2026-12-08', record['manifest_id'] + '.jsonl')

    write_ledger_line(record, {'root': str(tmp_path)})
    with open(target, 'r', encoding='utf-8') as handle:
        lines = handle.read().splitlines()
    assert len(lines) == 2
    assert lines[0] == canonical_json(record)
    assert json.loads(lines[0])['manifest_id'] == record['manifest_id']


def test_write_ledger_line_requires_root():
    """SDK 不猜落盘位置：没有 root 就是编程错误。"""
    record = build_ledger_record(_input())
    with pytest.raises(TypeError) as captured:
        write_ledger_line(record, {})
    assert 'root' in str(captured.value)


def test_create_ledger_records_flushes_and_closes(tmp_path):
    """落盘与回传是两件事：先落盘，再批量回传，回传成功后队列清空。"""
    uploaded = []

    def upload(records, principal):
        uploaded.append((len(records), principal))
        return {'appended': len(records), 'skipped': 0}

    ledger = create_ledger({
        'root': str(tmp_path),
        'upload': upload,
        'principal': 'sub:u-test@sf',
        'autoFlush': False,
        'now': lambda: 1796726580000,
    })
    first = ledger['record'](_input())
    ledger['record'](_input(manifestId='manifest_01JCEPMANIFEST0000000002'))
    assert os.path.isfile(first['path'])
    assert ledger['pending_count']() == 2

    result = ledger['flush']()
    assert result['appended'] == 2
    assert result['pending'] == 0
    assert ledger['pending_count']() == 0
    assert uploaded[0] == (2, 'sub:u-test@sf')
    assert ledger['close']()['appended'] == 0


def test_create_ledger_stops_after_max_retry(tmp_path):
    """回传连续失败：达到上限后停投并告警，本地文件仍在（数据不丢）。"""

    def broken_upload(records, principal):
        raise RuntimeError('CEP 不可达')

    warnings = []
    ledger = create_ledger({
        'root': str(tmp_path),
        'upload': broken_upload,
        'autoFlush': False,
        'maxRetry': 1,
        'now': lambda: 1796726580000,
        'logger': {'warn': warnings.append},
    })
    ledger['record'](_input())
    first = ledger['flush']()
    assert first['dropped'] == 0
    second = ledger['flush']()
    assert second['dropped'] == 1
    assert ledger['pending_count']() == 0
    assert any('已停止重试' in text for text in warnings)
    assert len(os.listdir(os.path.join(str(tmp_path), '2026-12-08'))) == 1


def test_create_ledger_requires_root():
    """账本根目录必须显式给：写错位置等于审计事实丢失且没人发现。"""
    with pytest.raises(TypeError) as captured:
        create_ledger({})
    assert 'root' in str(captured.value)


def test_post_ledger_batch_validates_and_normalizes():
    """批量上报校验条数与函数形态，并把缺失的统计按 0 补齐。"""
    assert post_ledger_batch(lambda records, principal: {'appended': 2}, 'sub:u', [{}]) == {
        'appended': 2,
        'skipped': 0,
    }
    with pytest.raises(TypeError):
        post_ledger_batch(lambda records, principal: {}, 'sub:u', [])
    with pytest.raises(TypeError):
        post_ledger_batch(lambda records, principal: {}, 'sub:u', [{}] * (MAX_BATCH_RECORDS + 1))
    with pytest.raises(TypeError):
        post_ledger_batch('not-a-function', 'sub:u', [{}])


def test_build_ledger_record_rejects_bad_inputs():
    """三类编程错误必须上抛：缺 budget、非 success 缺 error、缺 nowMs。"""
    with pytest.raises(TypeError) as captured:
        build_ledger_record(_input(profile={'profile_name': 'x'}))
    assert 'budget' in str(captured.value)

    with pytest.raises(TypeError) as captured:
        build_ledger_record(_input(outcome='degraded', error=None))
    assert '必须给出 error' in str(captured.value)

    bad = _input()
    bad.pop('nowMs')
    with pytest.raises(TypeError) as captured:
        build_ledger_record(bad)
    assert 'nowMs' in str(captured.value)


def test_hash_ignores_ts_and_hash_itself():
    """hash 排除 ts 与 hash：同一份内容在不同落盘时刻必须得到同一个摘要。"""
    first = build_ledger_record(_input(nowMs=1796726580000))
    second = build_ledger_record(_input(nowMs=1796726580999))
    assert first['ts'] != second['ts']
    assert first['hash'] == second['hash']

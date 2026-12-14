"""
契约 harness 的自我保护测试：空 expect 必须被拒绝（退出码 2），不能静默通过。

子集比对让空 expect 恒真。一条写错键名、或复制粘贴漏改期望的用例会落到空 expect 上，
harness 若放行，跑出来是全绿，实际什么都没验证。这是最廉价也最隐蔽的假绿，
因此必须有测试直接断言 harness 会拒绝，而不是只靠人记得别写空 expect。
"""

import json
import os

import pytest

import run_cases


def _write_group(directory, name, payload):
    path = os.path.join(directory, name)
    with open(path, 'w', encoding='utf-8') as handle:
        json.dump(payload, handle, ensure_ascii=False)
    return path


def test_empty_expect_is_rejected(tmp_path, monkeypatch, capsys):
    """空 expect 直接退出码 2，并指出是哪条用例。"""
    _write_group(str(tmp_path), 'bad.json', {
        'group': 'bad',
        'target': 'buildAllowlist',
        'cases': [{'id': 'empty-expect', 'input': {'plan': {'allowedTools': []}}, 'expect': {}}],
    })
    monkeypatch.setattr(run_cases, 'CASES_DIR', str(tmp_path))
    with pytest.raises(SystemExit) as captured:
        run_cases.load_groups()
    assert captured.value.code == 2
    assert 'empty-expect' in capsys.readouterr().err


def test_missing_expect_is_rejected(tmp_path, monkeypatch):
    """缺少 expect 对象同样退出码 2。"""
    _write_group(str(tmp_path), 'bad.json', {
        'group': 'bad',
        'target': 'buildAllowlist',
        'cases': [{'id': 'no-expect', 'input': {}}],
    })
    monkeypatch.setattr(run_cases, 'CASES_DIR', str(tmp_path))
    with pytest.raises(SystemExit) as captured:
        run_cases.load_groups()
    assert captured.value.code == 2


def test_unknown_target_is_rejected(tmp_path, monkeypatch):
    """组级 target 不认识时必须报错，不能退回按 group 名猜函数。"""
    _write_group(str(tmp_path), 'bad.json', {
        'group': 'bad',
        'target': 'guessByGroupName',
        'cases': [{'id': 'x', 'input': {}, 'expect': {'ok': True}}],
    })
    monkeypatch.setattr(run_cases, 'CASES_DIR', str(tmp_path))
    with pytest.raises(SystemExit) as captured:
        run_cases.load_groups()
    assert captured.value.code == 2


def test_ledger_error_field_is_not_treated_as_thrown():
    """账本记录顶层的 error 是业务字段，不是期望抛错：两种形态必须分开。"""
    assert run_cases.expects_thrown_error({'error': None, 'outcome': 'success'}) is False
    assert run_cases.expects_thrown_error({'error': {'code': 'x', 'message': 'y'}}) is False
    assert run_cases.expects_thrown_error({'error': {'type': 'TypeError', 'messageIncludes': ['budget']}}) is True
    assert run_cases.expects_thrown_error({'error': {'type': 'TypeError'}}) is True
    assert run_cases.expects_thrown_error({'error': {'type': 'TypeError'}, 'outcome': 'x'}) is False


def test_profile_delta_and_profile_are_both_accepted():
    """input.profile 与 input.profileDelta 等价：两种写法都要认。"""
    base = {'schema_version': 1, 'profile_name': 'a'}
    assert run_cases.merge_profile(base, {'profile': {'profile_name': 'b'}})['profile_name'] == 'b'
    assert run_cases.merge_profile(base, {'profileDelta': {'profile_name': 'c'}})['profile_name'] == 'c'
    assert run_cases.merge_profile(base, {}) == base
    merged = run_cases.merge_profile(base, {'profile': {'tools': []}})
    assert merged['schema_version'] == 1
    assert merged['tools'] == []


def test_all_contract_groups_run(capsys):
    """在真实用例目录上跑一遍：160 条必须全过（含用例数守卫）。"""
    code = run_cases.main([])
    assert code == 0
    output = capsys.readouterr().out
    assert '总计：通过 160，失败 0' in output
    # 适配器助手那一组必须真的被跑过：组级 target 是 isToolAllowed，用例级 target 分三路，
    # 分派没接上时这组会整体消失，而不是变红。
    assert 'shared-helpers（target isToolAllowed）：通过 26，失败 0' in output
    # 场景解析同理：组级 target 是 matchIntent，用例级 target 分四路。
    assert 'scene-resolution（target matchIntent）：通过 40，失败 0' in output

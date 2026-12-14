"""
解耦自检的测试：四项断言在什么情况下成立、什么情况下必须红。

自检是这一轮改造唯一可张贴的证据，因此它自己的「红」也必须被测到：只会绿的
自检等于没有自检。
"""

from cep_sdk_py.decoupled import DECOUPLED_CHECK_NAMES, check_decoupled

PROFILE = {
    'schema_version': 1,
    'profile_name': 'timeliness-analysis',
    'spec_hash': 'sha256:' + 'c' * 64,
    'tools': [
        {'name': 'query_metric', 'constraints': {'measure': '转运时效'}},
        {'name': 'search_kb', 'constraints': {'domain': 'kb'}},
    ],
}


def test_not_mounted_reports_all_false():
    """未挂载时四项全假、detail 统一为尚未挂载，且不抛错。"""
    report = check_decoupled(None)
    assert report['decoupled'] is False
    assert [item['name'] for item in report['checks']] == list(DECOUPLED_CHECK_NAMES)
    assert [item['ok'] for item in report['checks']] == [False, False, False, False]
    assert all(item['detail'] == '尚未挂载' for item in report['checks'])
    assert report['requestCount'] == 0


def test_mounted_and_decoupled():
    """已挂载、口径摘要非空、挂载后零回源、约束全部落地：四项全真。"""
    report = check_decoupled({
        'mountState': {'profile': PROFILE, 'mountCompletedAt': 1796726520000},
        'profileClient': {'requestLog': [{'at': 1796726400000}]},
    })
    assert report['decoupled'] is True
    assert report['requestCount'] == 1
    assert report['checks'][0]['detail'] == '挂载于 2026-12-08T10:42:00.000Z'
    assert report['checks'][2]['detail'] == '挂载后新增上下文请求 0 次（允许 0 次）'


def test_refetch_after_mount_breaks_decoupling():
    """挂载后再回源一次，第三条断言必须红：这是零回源的核心判据。"""
    report = check_decoupled({
        'mount': {'profile': PROFILE, 'mountedAt': 1000},
        'requestLog': [{'at': 999}, {'at': 1001}],
    })
    assert report['decoupled'] is False
    assert report['checks'][2]['ok'] is False
    assert '挂载后新增上下文请求 1 次' in report['checks'][2]['detail']


def test_iso_time_strings_are_accepted():
    """留痕的时间既可能是毫秒数也可能是 ISO 字符串：两种都要认。"""
    report = check_decoupled({
        'mount': {'profile': PROFILE, 'mountedAt': '2026-12-08T10:42:00.000Z'},
        'requestLog': [{'at': '2026-12-08T10:00:00.000Z'}],
    })
    assert report['decoupled'] is True


def test_empty_constraints_break_localization():
    """有工具约束为空：第四条断言必须红，并点名是哪些工具。"""
    profile = dict(PROFILE)
    profile['tools'] = [
        {'name': 'query_metric', 'constraints': {'measure': '转运时效'}},
        {'name': 'search_kb', 'constraints': {}},
        {'name': 'query_ontology'},
    ]
    report = check_decoupled({'mount': {'profile': profile, 'mountedAt': 0}})
    assert report['decoupled'] is False
    assert report['checks'][3]['ok'] is False
    assert 'search_kb' in report['checks'][3]['detail']
    assert 'query_ontology' in report['checks'][3]['detail']


def test_missing_spec_hash_is_flagged():
    """口径摘要为空：第二条断言必须红，否则「同一份配置」无从判断。"""
    profile = dict(PROFILE)
    profile.pop('spec_hash')
    report = check_decoupled({'mount': {'profile': profile, 'mountedAt': 0}})
    assert report['checks'][1]['ok'] is False
    assert report['decoupled'] is False

"""
Profile 客户端的 IO 测试：缓存、条件请求、离线回落、拒绝不降级。

这四件事都不进契约用例（需要网络与磁盘），但它们是「CEP 挂了运行时仍能启动」这条
收益的全部实现，因此必须有用例盯着。
"""

import json
import os

import pytest

from cep_sdk_py.errors import CepApiError, ProfileSchemaError, ProfileUnavailableError
from cep_sdk_py.profile_client import (
    PROFILE_CACHE_SCHEMA,
    HttpResponse,
    fetch_profile,
    read_cached_profile,
    validate_profile,
    write_cached_profile,
)

PROFILE = {
    'schema_version': 1,
    'profile_name': 'timeliness-analysis',
    'spec_version': '1.0.0',
    'spec_hash': 'sha256:' + 'a' * 64,
    'stable_sections': [{'section': 'role', 'content': '你是时效分析助手。'}],
    'tools': [{'name': 'query_metric'}],
}


class Recorder:
    """记录告警的日志门面。"""

    def __init__(self):
        self.warnings = []
        self.infos = []

    def warn(self, text):
        self.warnings.append(text)

    def info(self, text):
        self.infos.append(text)


def _fake_fetch(responses):
    """构造一个按顺序返回响应的 fetch 实现。"""

    def fetch(url, headers):
        fetch.calls.append({'url': url, 'headers': dict(headers)})
        item = responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    fetch.calls = []
    return fetch


def test_network_fetch_writes_cache_and_hides_metadata(tmp_path):
    """拿到 200 时落缓存，元信息挂在属性上、不进入序列化结果。"""
    cache_dir = str(tmp_path / 'cache')
    logger = Recorder()
    fetch = _fake_fetch([HttpResponse(200, {'ETag': 'W/"v1"'}, json.dumps(PROFILE, ensure_ascii=False))])

    profile = fetch_profile({
        'cepBaseUrl': 'http://127.0.0.1:8010/',
        'scene': 'timeliness-analysis',
        'cacheDir': cache_dir,
        'principal': 'sub:u-test@sf',
        'scopes': ['profile:read'],
        'fetchImpl': fetch,
        'logger': logger,
        'now': lambda: 1796726580000,
    })

    assert profile['profile_name'] == 'timeliness-analysis'
    assert profile.source == 'network'
    assert profile.etag == 'W/"v1"'
    assert profile.stale is False
    assert profile.fetched_at.startswith('2026-12-08T')
    assert fetch.calls[0]['url'] == 'http://127.0.0.1:8010/v1/profiles/timeliness-analysis'
    assert fetch.calls[0]['headers']['X-CEP-Principal'] == 'sub:u-test@sf'
    assert fetch.calls[0]['headers']['X-CEP-Scopes'] == 'profile:read'
    assert 'If-None-Match' not in fetch.calls[0]['headers']

    # 元信息不能进 Profile 本体，否则两种语言算出的摘要就不同了。
    assert 'source' not in json.loads(json.dumps(profile))

    cache_path = os.path.join(cache_dir, 'timeliness-analysis.json')
    assert os.path.isfile(cache_path)
    with open(cache_path, 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
    assert payload['schema'] == PROFILE_CACHE_SCHEMA
    assert payload['etag'] == 'W/"v1"'
    assert payload['profile']['profile_name'] == 'timeliness-analysis'


def test_304_reuses_cache_without_downgrade(tmp_path):
    """304 表示内容未变更：复用缓存且标记为 revalidated，不是「用了旧配置」。"""
    cache_dir = str(tmp_path / 'cache')
    write_cached_profile({
        'cacheDir': cache_dir,
        'scene': 'timeliness-analysis',
        'profile': PROFILE,
        'etag': 'W/"v1"',
        'fetchedAt': '2026-12-08T18:00:00.000Z',
    })
    fetch = _fake_fetch([HttpResponse(304, {}, '')])
    profile = fetch_profile({
        'cepBaseUrl': 'http://127.0.0.1:8010',
        'scene': 'timeliness-analysis',
        'cacheDir': cache_dir,
        'fetchImpl': fetch,
        'now': lambda: 1796726580000,
    })
    assert profile.source == 'revalidated'
    assert profile.stale is False
    assert profile.fetched_at == '2026-12-08T18:00:00.000Z'
    assert fetch.calls[0]['headers']['If-None-Match'] == 'W/"v1"'


def test_offline_falls_back_to_cache_with_warning(tmp_path):
    """CEP 不可达且有缓存：用缓存启动，但必须告警并标 stale。"""
    cache_dir = str(tmp_path / 'cache')
    write_cached_profile({
        'cacheDir': cache_dir,
        'scene': 'timeliness-analysis',
        'profile': PROFILE,
        'etag': 'W/"v1"',
        'fetchedAt': '2026-12-08T18:00:00.000Z',
    })
    logger = Recorder()
    fetch = _fake_fetch([URLError()])
    profile = fetch_profile({
        'cepBaseUrl': 'http://127.0.0.1:8010',
        'scene': 'timeliness-analysis',
        'cacheDir': cache_dir,
        'fetchImpl': fetch,
        'logger': logger,
    })
    assert profile.source == 'offline_cache'
    assert profile.stale is True
    assert len(logger.warnings) == 1
    assert '已回落本地缓存' in logger.warnings[0]
    assert '缓存时刻=2026-12-08T18:00:00.000Z' in logger.warnings[0]


class URLError(Exception):
    """模拟传输层失败（连不上、超时）。"""


def test_offline_without_cache_raises_unavailable(tmp_path):
    """CEP 不可达且无缓存：抛可降级的不可达错误，绝不凭默认值凑一份配置。"""
    fetch = _fake_fetch([URLError()])
    with pytest.raises(ProfileUnavailableError) as captured:
        fetch_profile({
            'cepBaseUrl': 'http://127.0.0.1:8010',
            'scene': 'timeliness-analysis',
            'cacheDir': str(tmp_path / 'empty'),
            'fetchImpl': fetch,
        })
    assert captured.value.allow_continue is True
    assert '没有' in str(captured.value)


def test_rejection_is_not_downgraded_to_cache(tmp_path):
    """CEP 明确拒绝时原样上抛：拿旧缓存继续跑等于用过期口径冒充当前口径。"""
    cache_dir = str(tmp_path / 'cache')
    write_cached_profile({
        'cacheDir': cache_dir,
        'scene': 'timeliness-analysis',
        'profile': PROFILE,
        'etag': 'W/"v1"',
        'fetchedAt': '2026-12-08T18:00:00.000Z',
    })
    fetch = _fake_fetch([HttpResponse(403, {}, '{"error":"missing scope"}')])
    with pytest.raises(CepApiError) as captured:
        fetch_profile({
            'cepBaseUrl': 'http://127.0.0.1:8010',
            'scene': 'timeliness-analysis',
            'cacheDir': cache_dir,
            'fetchImpl': fetch,
        })
    assert captured.value.status == 403
    assert captured.value.allow_continue is False
    assert 'missing scope' in str(captured.value)


def test_5xx_is_treated_as_unreachable(tmp_path):
    """5xx 是「这次没拿到」：有缓存就用缓存，不走拒绝路径。"""
    cache_dir = str(tmp_path / 'cache')
    write_cached_profile({
        'cacheDir': cache_dir,
        'scene': 'timeliness-analysis',
        'profile': PROFILE,
        'etag': 'W/"v1"',
        'fetchedAt': '2026-12-08T18:00:00.000Z',
    })
    fetch = _fake_fetch([HttpResponse(503, {}, 'busy')])
    logger = Recorder()
    profile = fetch_profile({
        'cepBaseUrl': 'http://127.0.0.1:8010',
        'scene': 'timeliness-analysis',
        'cacheDir': cache_dir,
        'fetchImpl': fetch,
        'logger': logger,
    })
    assert profile.source == 'offline_cache'
    assert '服务端返回 503' in logger.warnings[0]


def test_unknown_schema_version_rejected(tmp_path):
    """版本不认识就拒绝启动：字段都还在、含义已经变了。"""
    bad = dict(PROFILE)
    bad['schema_version'] = 2
    fetch = _fake_fetch([HttpResponse(200, {}, json.dumps(bad))])
    with pytest.raises(ProfileSchemaError) as captured:
        fetch_profile({
            'cepBaseUrl': 'http://127.0.0.1:8010',
            'scene': 'timeliness-analysis',
            'cacheDir': str(tmp_path / 'cache'),
            'fetchImpl': fetch,
        })
    assert 'schema_version' in str(captured.value)


def test_broken_cache_is_ignored_not_fatal(tmp_path):
    """缓存文件解不开时按无缓存处理，并告警：一份坏缓存不能变成启动失败。"""
    cache_dir = str(tmp_path / 'cache')
    os.makedirs(cache_dir, exist_ok=True)
    with open(os.path.join(cache_dir, 'timeliness-analysis.json'), 'w', encoding='utf-8') as handle:
        handle.write('{ not json')
    logger = Recorder()
    assert read_cached_profile({'cacheDir': cache_dir, 'scene': 'timeliness-analysis', 'logger': logger}) is None
    assert len(logger.warnings) == 1
    assert '不是合法 JSON' in logger.warnings[0]


def test_validate_profile_rejects_non_array_fields():
    """遍历类字段不是数组时必须拒绝：否则挂载期会静默跳过整段配置。"""
    validate_profile(PROFILE, 'timeliness-analysis')
    bad = dict(PROFILE)
    bad['tools'] = {'name': 'x'}
    with pytest.raises(ProfileSchemaError) as captured:
        validate_profile(bad, 'timeliness-analysis')
    assert 'tools' in str(captured.value)
    assert '数组' in str(captured.value)
    without_tools = dict(PROFILE)
    without_tools.pop('tools')
    validate_profile(without_tools, 'timeliness-analysis')

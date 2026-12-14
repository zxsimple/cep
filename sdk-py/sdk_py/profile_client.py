"""
Profile 客户端（profile-client）：从 CEP 拉一份场景 Profile，并落一份本地缓存。

【这个模块解决什么问题】
场景配置由 CEP 编译成 Profile 下发（GET /v1/profiles/场景名），运行时在挂载期
取一次，之后就自持执行。Profile 是可缓存的静态配置，因此 ETag 条件请求与本地
落盘是这项改造的核心收益：CEP 挂了，只要本地还有一份缓存 Profile，运行时照样
能按同一套口径启动并工作。

【两条不能混为一谈的失败】
  1. CEP 不可达：这次没拿到新配置，不是「配置错了」。回落本地缓存是正确处置，
     且必须告警并带上缓存时刻，否则运维会以为正在用最新配置。
  2. CEP 给出结论但拒绝（403 无 scope、404 无此场景、422 场景不可装载）：
     这是配置或授权问题，用旧缓存继续跑等于拿过期口径冒充当前口径，必须原样上抛。

【ETag 只能来自服务端响应头】
用 spec_hash 之类的本地摘要自己算 ETag，看似等价，实际上服务端在「内容没变但
元数据变了」时会回 200 而不是 304，而自算的 ETag 又永远不会与服务端对齐。
条件请求的前提是两边用同一个值，这个值只可能来自服务端。

【本文件为什么允许 IO】
它是七个核心函数里唯二的非纯函数（另一个是 check_decoupled）。网络、时钟、磁盘
都是它的职责范围；但它仍然不读环境变量、不读解释器路径：CEP 地址、缓存目录
全部由调用方显式传入。

【为什么用 urllib 而不是 requests 或 httpx】
SDK 的设计前提是「一个目录就能挂」：多一个依赖就多一份装不上的风险，而装不上时的
失败形态是整个场景起不来。标准库的 urllib 足够覆盖条件请求与状态码分派。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import datetime
import json
import os
import urllib.error
import urllib.parse
import urllib.request

from .errors import (
    CepApiError,
    ProfileSchemaError,
    ProfileUnavailableError,
    is_plain_object,
)

# 本运行时认识的 Profile schema 版本。不认识就拒绝启动，不猜字段含义。
SUPPORTED_PROFILE_SCHEMA_VERSIONS = (1,)

# 磁盘缓存的外层结构标识，用于识别旧格式（旧格式按无缓存处理）。
PROFILE_CACHE_SCHEMA = 'cep-profile-cache/v1'

# 请求路径前缀。
PROFILE_PATH_PREFIX = '/v1/profiles/'

# 默认网络超时（秒）。适配器若需要更短或更长，注入自己的 fetch 实现即可。
DEFAULT_TIMEOUT_SECONDS = 10.0

# 按数组遍历的 Profile 字段。
# 只列「不是数组就会静默出错」的那些：遍历对象会抛错、遍历 None 什么都不做，
# 两种表现都是「配置看着在、实际没生效」，而调用方只会看到「工具一个都没有」。
PROFILE_ARRAY_FIELDS = ('stable_sections', 'tools', 'providers', 'intent_rules')

# 进程内缓存：键是 缓存目录加两个冒号加场景名，值是缓存条目。
_MEMORY_CACHE = {}


class CepProfile(dict):
    """
    Profile 对象本身，附带获取来源与缓存时刻。

    元信息挂在属性上而不是字典键上：宿主会把 Profile 整份传给别人、也会整份序列化，
    写成字典键会把 source 之类的本地事实带进 Profile 本体，两种语言算出的摘要就不同了。
    属性访问与 TS 侧的 profile.source 等价，两边调用方是同一种取法。
    """

    def __init__(self, payload=None):
        super().__init__(payload or {})
        self.source = None
        self.fetched_at = None
        self.etag = None
        self.stale = False
        self.cache_path = ''

    @property
    def fetchedAt(self):
        """驼峰别名：与 TS 侧字段名对齐，便于两边共用同一段取值代码。"""
        return self.fetched_at

    @property
    def cachePath(self):
        """驼峰别名：与 TS 侧字段名对齐。"""
        return self.cache_path


class HttpResponse:
    """最小响应对象：状态码、响应头、正文。"""

    def __init__(self, status, headers=None, text=''):
        self.status = status
        self.headers = dict(headers or {})
        self.text = text if isinstance(text, str) else ''

    def json(self):
        """把正文解析成 JSON。"""
        return json.loads(self.text)


def normalize_scene_name(scene):
    """归一化场景名：去首尾空白，空名直接拒绝。"""
    name = scene.strip() if isinstance(scene, str) else ''
    if name == '':
        raise TypeError('fetch_profile 需要 scene（场景名）：空场景名无法定位要拉哪份 Profile。')
    return name


def profile_cache_path(cache_dir, scene):
    """计算场景缓存文件路径。"""
    return os.path.join(cache_dir, normalize_scene_name(scene) + '.json')


def _warn(logger, text):
    """统一的告警出口：没有 logger 时保持静默，不擅自写标准输出。"""
    if is_plain_object(logger) and callable(logger.get('warn')):
        logger['warn'](text)
    elif logger is not None and callable(getattr(logger, 'warn', None)):
        logger.warn(text)


def _iso_utc(epoch_ms):
    """把毫秒时间戳渲染成 ISO 8601（UTC，毫秒三位）。"""
    moment = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(
        milliseconds=int(epoch_ms)
    )
    return moment.strftime('%Y-%m-%dT%H:%M:%S.') + ('%03d' % (int(epoch_ms) % 1000)) + 'Z'


def read_cached_profile(options):
    """
    读本地缓存（进程内优先，其次磁盘）。

    读到坏文件时告警并按无缓存处理：一份解不开的缓存不能变成启动失败，
    也不能被当成有效配置继续跑。
    """
    settings = options if is_plain_object(options) else {}
    cache_dir = settings.get('cacheDir').strip() if isinstance(settings.get('cacheDir'), str) else ''
    scene = normalize_scene_name(settings.get('scene'))
    if cache_dir == '':
        return None
    cache_path = profile_cache_path(cache_dir, scene)
    memory_key = cache_dir + '::' + scene
    cached = _MEMORY_CACHE.get(memory_key)
    if cached is not None:
        entry = dict(cached)
        entry['cachePath'] = cache_path
        return entry

    try:
        with open(cache_path, 'r', encoding='utf-8') as handle:
            raw = handle.read()
    except OSError:
        return None
    try:
        parsed = json.loads(raw)
    except ValueError:
        _warn(settings.get('logger'), '本地 Profile 缓存不是合法 JSON，按无缓存处理：' + cache_path)
        return None
    if (
        is_plain_object(parsed) is False
        or parsed.get('schema') != PROFILE_CACHE_SCHEMA
        or is_plain_object(parsed.get('profile')) is False
    ):
        _warn(settings.get('logger'), '本地 Profile 缓存格式不认识，按无缓存处理：' + cache_path)
        return None

    etag = parsed.get('etag')
    fetched_at = parsed.get('fetchedAt')
    entry = {
        'profile': parsed['profile'],
        'etag': etag if isinstance(etag, str) and etag != '' else None,
        'fetchedAt': fetched_at if isinstance(fetched_at, str) and fetched_at != '' else None,
        'cachePath': cache_path,
    }
    _MEMORY_CACHE[memory_key] = entry
    return entry


def write_cached_profile(options):
    """写本地缓存（内存与磁盘各一份），返回缓存文件路径。"""
    settings = options if is_plain_object(options) else {}
    cache_dir = settings.get('cacheDir').strip() if isinstance(settings.get('cacheDir'), str) else ''
    scene = normalize_scene_name(settings.get('scene'))
    if cache_dir == '':
        return ''
    cache_path = profile_cache_path(cache_dir, scene)
    etag = settings.get('etag')
    fetched_at = settings.get('fetchedAt')
    entry = {
        'profile': settings.get('profile'),
        'etag': etag if isinstance(etag, str) and etag != '' else None,
        'fetchedAt': fetched_at if isinstance(fetched_at, str) else None,
        'cachePath': cache_path,
    }
    _MEMORY_CACHE[cache_dir + '::' + scene] = entry
    payload = {
        'schema': PROFILE_CACHE_SCHEMA,
        'etag': entry['etag'],
        'fetchedAt': entry['fetchedAt'],
        'profile': entry['profile'],
    }
    try:
        os.makedirs(cache_dir, exist_ok=True)
        with open(cache_path, 'w', encoding='utf-8') as handle:
            handle.write(json.dumps(payload, ensure_ascii=False, indent=2))
    except OSError as cause:
        _warn(
            settings.get('logger'),
            '本地 Profile 缓存写入失败（本次仍可继续，下次需要重新拉取）：' + cache_path + '，' + str(cause),
        )
    return cache_path


def _status_of(response):
    """读响应状态码，缺失按 0。"""
    if is_plain_object(response):
        status = response.get('status')
    else:
        status = getattr(response, 'status', None)
    if isinstance(status, bool) or not isinstance(status, (int, float)):
        return 0
    return int(status)


def _header_of(response, name):
    """读响应头（大小写不敏感）。"""
    headers = response.get('headers') if is_plain_object(response) else getattr(response, 'headers', None)
    if headers is None:
        return None
    getter = getattr(headers, 'get', None)
    if callable(getter):
        value = getter(name)
        if isinstance(value, str) and value != '':
            return value
    if is_plain_object(headers):
        for key in headers:
            if str(key).lower() == name and isinstance(headers[key], str):
                return headers[key]
    return None


def _read_text(response):
    """读响应正文文本。"""
    text = getattr(response, 'text', None)
    if isinstance(text, str):
        return text
    reader = getattr(response, 'read', None)
    if callable(reader):
        raw = reader()
        return raw.decode('utf-8', 'replace') if isinstance(raw, bytes) else str(raw)
    if is_plain_object(response):
        value = response.get('text')
        if isinstance(value, str):
            return value
    return ''


def _read_json_body(response):
    """读 JSON 响应体。"""
    parser = getattr(response, 'json', None)
    if callable(parser):
        return parser()
    return json.loads(_read_text(response))


def _read_error_body(response):
    """读错误响应体（最多 300 字，避免把整页 HTML 塞进错误信息）。"""
    text = _read_text(response)
    if text.strip() == '':
        return '（无正文）'
    return text[:300]


def _default_fetch(url, headers):
    """默认的 HTTP 实现：urllib，只做一次 GET，把非 2xx 也当响应而不是异常。"""
    request = urllib.request.Request(url, headers=headers, method='GET')
    try:
        with urllib.request.urlopen(request, timeout=DEFAULT_TIMEOUT_SECONDS) as response:
            body = response.read().decode('utf-8', 'replace')
            return HttpResponse(getattr(response, 'status', 200), dict(response.headers), body)
    except urllib.error.HTTPError as error:
        body = error.read().decode('utf-8', 'replace') if error.fp is not None else ''
        return HttpResponse(error.code, dict(error.headers or {}), body)


def _decorate(profile, meta):
    """把获取来源与缓存时刻挂到 Profile 上（属性，不进入序列化）。"""
    decorated = CepProfile(profile)
    decorated.source = meta.get('source')
    decorated.fetched_at = meta.get('fetchedAt')
    decorated.etag = meta.get('etag')
    decorated.stale = meta.get('stale') is True
    decorated.cache_path = meta.get('cachePath') or ''
    return decorated


def fetch_profile(options):
    """
    拉取场景 Profile（带 ETag 条件请求与离线回落）。

    返回 Profile 对象本身；获取来源与缓存时刻挂在属性上（source、fetched_at、etag、
    stale、cache_path），不会被序列化进 Profile 本体。
    """
    settings = options if is_plain_object(options) else {}
    scene = normalize_scene_name(settings.get('scene'))
    cache_dir = settings.get('cacheDir').strip() if isinstance(settings.get('cacheDir'), str) else ''
    raw_base = settings.get('cepBaseUrl') if isinstance(settings.get('cepBaseUrl'), str) else ''
    cep_base_url = raw_base.strip().rstrip('/')
    fetch_impl = settings.get('fetchImpl') if callable(settings.get('fetchImpl')) else _default_fetch
    now = settings.get('now') if callable(settings.get('now')) else (lambda: datetime.datetime.now().timestamp() * 1000)
    logger = settings.get('logger')

    if cep_base_url == '':
        raise TypeError('fetch_profile 需要 cepBaseUrl（CEP 服务地址，不含路径）。')

    cached = read_cached_profile({'cacheDir': cache_dir, 'scene': scene, 'logger': logger})
    supplied_etag = settings.get('etag')
    if not (isinstance(supplied_etag, str) and supplied_etag != ''):
        supplied_etag = None
    if supplied_etag is not None:
        conditional_etag = supplied_etag
    else:
        conditional_etag = None if cached is None else cached.get('etag')

    headers = {'accept': 'application/json'}
    principal = settings.get('principal')
    if isinstance(principal, str) and principal.strip() != '':
        headers['X-CEP-Principal'] = principal.strip()
    scopes = settings.get('scopes')
    if isinstance(scopes, list) and len(scopes) > 0:
        headers['X-CEP-Scopes'] = ','.join([item for item in scopes if isinstance(item, str)])
    if conditional_etag is not None:
        headers['If-None-Match'] = conditional_etag

    # 与浏览器 encodeURIComponent 的口径一致：保留 ! ' ( ) * 这几个不编码的字符。
    url = cep_base_url + PROFILE_PATH_PREFIX + urllib.parse.quote(scene, safe="!*'()")

    try:
        response = fetch_impl(url, headers)
    except Exception as cause:  # noqa: BLE001 - 传输层失败一律走离线回落
        return _offline_fallback({
            'scene': scene,
            'cached': cached,
            'logger': logger,
            'cause': cause,
            'now': now,
        })

    status = _status_of(response)
    fetched_at = _iso_utc(now())

    if status == 304:
        if cached is None:
            raise ProfileUnavailableError(
                'CEP 对场景 ' + json.dumps(scene, ensure_ascii=False) + ' 返回 304（未变更），但本地没有可用缓存：'
                '条件请求的前提是本地有一份与服务端 ETag 对应的缓存，缺失时无法继续。'
                '请清理本地缓存目录后重试，或检查 cacheDir 是否被误删。'
            )
        return _decorate(cached['profile'], {
            'source': 'revalidated',
            'fetchedAt': fetched_at if cached.get('fetchedAt') is None else cached['fetchedAt'],
            'etag': cached.get('etag'),
            'stale': False,
            'cachePath': cached.get('cachePath'),
        })

    if status >= 500:
        return _offline_fallback({
            'scene': scene,
            'cached': cached,
            'logger': logger,
            'cause': RuntimeError('服务端返回 ' + str(status)),
            'now': now,
        })

    if status != 200:
        detail = _read_error_body(response)
        raise CepApiError({
            'status': status,
            'message': (
                'CEP 拒绝为场景 ' + json.dumps(scene, ensure_ascii=False) + ' 下发 Profile（HTTP ' + str(status) + '）：' +
                detail + '。' +
                '这是配置或授权问题，不是「连不上」——用旧缓存继续跑等于拿过期口径冒充当前口径。'
            ),
            'allowContinue': False,
            'details': {'scene': scene, 'detail': detail},
        })

    try:
        body = _read_json_body(response)
    except Exception as cause:  # noqa: BLE001 - 正文不是 JSON 属于明确的拒绝形态
        raise CepApiError({
            'status': status,
            'message': 'CEP 返回的 Profile 不是合法 JSON（场景 ' + json.dumps(scene, ensure_ascii=False) + '）：' +
                       str(cause) + '。',
            'allowContinue': False,
            'details': {'scene': scene},
        })

    profile = body['profile'] if is_plain_object(body) and is_plain_object(body.get('profile')) else body
    validate_profile(profile, scene)

    etag = _header_of(response, 'etag')
    cache_path = write_cached_profile({
        'cacheDir': cache_dir,
        'scene': scene,
        'profile': profile,
        'etag': etag,
        'fetchedAt': fetched_at,
        'logger': logger,
    })
    return _decorate(profile, {
        'source': 'network',
        'fetchedAt': fetched_at,
        'etag': etag,
        'stale': False,
        'cachePath': cache_path,
    })


def _offline_fallback(payload):
    """离线回落：有缓存就带告警用缓存，没缓存就抛 ProfileUnavailableError。"""
    cause = payload.get('cause')
    reason = '未知原因' if cause is None else str(cause)
    cached = payload.get('cached')
    if cached is None:
        raise ProfileUnavailableError(
            'CEP 不可达且本地没有场景 ' + json.dumps(payload['scene'], ensure_ascii=False) + ' 的 Profile 缓存（原因：' +
            reason + '）：' +
            '没有配置就无法启动，这里不能凭默认值凑一份。' +
            '请先恢复 CEP 连接完成一次挂载，把 Profile 落到缓存目录，之后再断网也能用缓存启动。',
            cause,
        )
    cached_at = '未知' if cached.get('fetchedAt') is None else cached['fetchedAt']
    _warn(
        payload.get('logger'),
        'CEP 不可达（原因：' + reason + '），已回落本地缓存：场景=' + payload['scene'] +
        '，缓存时刻=' + cached_at + '。这份配置不是最新口径，恢复连接后需要重新挂载。',
    )
    return _decorate(cached['profile'], {
        'source': 'offline_cache',
        'fetchedAt': cached.get('fetchedAt'),
        'etag': cached.get('etag'),
        'stale': True,
        'cachePath': cached.get('cachePath'),
    })


def validate_profile(profile, scene):
    """
    校验 Profile 的基本形态与版本。

    成功时返回 None；形态或版本不认识时抛 ProfileSchemaError（拒绝启动，不猜字段含义）。
    """
    if is_plain_object(profile) is False:
        kind = 'None' if profile is None else type(profile).__name__
        raise ProfileSchemaError(
            'CEP 下发的场景 ' + json.dumps(scene, ensure_ascii=False) + ' Profile 不是对象：' +
            '收到 ' + kind + '，字段语义无从解释。'
        )
    version = profile.get('schema_version')
    supported = isinstance(version, bool) is False and version in SUPPORTED_PROFILE_SCHEMA_VERSIONS
    if supported is False:
        raise ProfileSchemaError(
            '场景 ' + json.dumps(scene, ensure_ascii=False) + ' 的 Profile schema_version 不认识：收到 ' +
            json.dumps(version, ensure_ascii=False) + '，本运行时支持 ' +
            '、'.join(str(item) for item in SUPPORTED_PROFILE_SCHEMA_VERSIONS) + '。' +
            '版本不认识就拒绝启动：字段都还在、含义已经变了，照旧解释会得到一份读得通但算错的配置。',
            {'scene': scene, 'schemaVersion': version},
        )

    # 三个「必须是数组」的字段。改造前这段校验分散在各宿主里，下沉到 SDK 后
    # 由这里统一把关——理由：它们是遍历类字段，不是数组就会在挂载期静默跳过，
    # 表现为「工具一个都没有」而没有任何报错。宁可启动时拒绝，也不要带着空工具集跑起来。
    for key in PROFILE_ARRAY_FIELDS:
        value = profile.get(key)
        if value is None:
            continue
        if not isinstance(value, list):
            raise ProfileSchemaError(
                '场景 ' + json.dumps(scene, ensure_ascii=False) + ' 的 Profile 字段 ' + key + ' 必须是数组：' +
                '收到 ' + type(value).__name__ + '。该字段按数组遍历，类型不对会让整段配置被静默跳过。',
                {'scene': scene, 'field': key},
            )

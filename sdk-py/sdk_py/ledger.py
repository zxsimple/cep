"""
本地台账（ledger）：把一轮的事实写成 CEP 能直接认的账本记录，先落盘再批量回传。

【为什么账本必须留在本地】
运行时自持执行之后，CEP 不再参与每一轮。如果账本仍然只在 CEP 侧，那么
「CEP 不可达时运行时继续工作」这条核心收益就同时丢掉了审计——离线期间发生过的
每一次组装都会凭空消失。因此顺序反过来：先在本地落一行不可变事实，再择机回传。
断网只会让回传延后，不会让事实丢失。

【字段名为什么必须与线上 Manifest 逐字段一致】
否则服务端要为本地账本再写一套解析，那份解析迟早与线上漂移；两端写出的账本
要能被同一个 reader 读。

【hash 为什么排除 ts 与 hash 自身】
前者是落盘时刻，后者是摘要本身。把它们算进摘要会让同一份内容在不同时刻得到
不同 hash，比对失去意义。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import datetime
import inspect
import math
import os
import secrets
import threading

from .canonical import canonical_json, content_digest
from .errors import is_plain_object

# outcome 的固定词表，与服务端 Manifest 一致。
OUTCOMES = ('success', 'degraded', 'blocked')

# 单批最多回传的条数，与服务端批接口的上限一致。
MAX_BATCH_RECORDS = 100

# 单条记录最多重试次数，超出后停投并告警。
MAX_RETRY_ATTEMPTS = 3

# 摘要计算时排除的字段。
DIGEST_EXCLUDED_KEYS = ('hash', 'ts')

# 账本时区固定偏移（Asia/Shanghai 自 1991 年起不用夏令时，固定偏移与真实时区等价）。
SHANGHAI_OFFSET_MS = 8 * 3600 * 1000

# ULID 的 Crockford Base32 字母表。
CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'


def _is_finite_number(value):
    """判断是不是有限数字（布尔不算数字，与 JS 的 Number.isFinite 口径一致）。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(value)


def _is_whole_number(value):
    """判断是不是整数（供 Number.isInteger 语义使用）。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if isinstance(value, float):
        return math.isfinite(value) and float(value).is_integer()
    return True


def shanghai_iso(epoch_ms):
    """
    把毫秒时间戳渲染成账本用的 ISO 8601（固定加 8 时区偏移）。

    精度取到微秒（D6）：账本是审计凭证，同一秒内两次组装如果时间戳相同，
    按时间排序就失去确定性。毫秒为零时不输出小数部分，避免把整秒写成带六个零的
    形式——两种写法的字符串比较结果不同，按 ts 排序会不稳定。
    """
    value = epoch_ms if _is_finite_number(epoch_ms) else 0
    total_ms = int(math.trunc(value + SHANGHAI_OFFSET_MS))
    moment = datetime.datetime(1970, 1, 1) + datetime.timedelta(milliseconds=total_ms)
    base = moment.strftime('%Y-%m-%dT%H:%M:%S')
    millis = total_ms % 1000
    fraction = '' if millis == 0 else '.' + ('%03d' % millis) + '000'
    return base + fraction + '+08:00'


def js_round(value):
    """复现 JS 的 Math.round：整数部分按「四舍五入向正无穷」取整。"""
    if not _is_finite_number(value):
        return 0
    return math.floor(value + 0.5)


def round3(value):
    """保留三位小数（与服务端 LatencyMs 的精度一致）。"""
    number = value if _is_finite_number(value) else 0
    return js_round(number * 1000) / 1000


def _constraints_object(constraints):
    """归一化工具约束：账本里的 constraints 必须是对象。"""
    return constraints if is_plain_object(constraints) else {}


def _pick_number(value):
    """取一个有限的数字，缺失按 0。"""
    return value if _is_finite_number(value) else 0


def _normalize_turns(turns):
    """轮次统计归一化：线上字段是 messages、tool_calls、tool_results。"""
    messages = _pick_number(turns.get('messages'))
    calls = turns['tool_calls'] if 'tool_calls' in turns else turns.get('toolCalls')
    results = turns['tool_results'] if 'tool_results' in turns else turns.get('toolResults')
    return {
        'messages': messages,
        'tool_calls': _pick_number(calls),
        'tool_results': _pick_number(results),
    }


def _strip_digest_keys(record):
    """去掉摘要计算时排除的键。"""
    return {key: value for key, value in record.items() if key not in DIGEST_EXCLUDED_KEYS}


def build_ledger_record(options):
    """构造一条与线上 schema 对齐的账本记录（字段与顺序见契约 3.6）。"""
    source = options if is_plain_object(options) else {}
    profile = source.get('profile')
    if is_plain_object(profile) is False:
        raise TypeError(
            '构造账本记录需要 Profile：spec_version 与 budget 都取自它，凭空造一条记录等于伪造证据。'
        )

    outcome = source.get('outcome')
    if outcome not in OUTCOMES:
        raise TypeError(
            '账本记录的 outcome 只能是 success、degraded、blocked 三者之一，收到 ' +
            canonical_json(source.get('outcome')) + '。' +
            '账本词表与服务端 Manifest 必须逐字段一致，多一个取值服务端就解析不了。'
        )

    error = source.get('error')
    if outcome != 'success' and is_plain_object(error) is False:
        raise TypeError('非 success 的账本记录必须给出 error：否则事后无法回答「为什么被拦截」。')

    budget = profile.get('budget') if is_plain_object(profile.get('budget')) else None
    max_input = budget.get('max_input') if budget is not None and _is_finite_number(budget.get('max_input')) else None
    output_reserve = (
        budget.get('output_reserve')
        if budget is not None and _is_finite_number(budget.get('output_reserve'))
        else None
    )
    if max_input is None or output_reserve is None:
        raise TypeError(
            'Profile 缺少 budget.max_input 或 budget.output_reserve：预算字段是账本必填项，'
            '宁可不写也不要写一条自相矛盾的记录。'
        )

    if _is_finite_number(source.get('nowMs')) is False:
        raise TypeError(
            '构造账本记录需要 nowMs（毫秒时间戳）：时间必须由调用方注入，'
            '核心不读机器时钟，否则同一份输入会算出不同的 ts。'
        )
    now_ms = source.get('nowMs')

    latency = source.get('latency') if is_plain_object(source.get('latency')) else {}
    resolve_ms = round3(latency.get('resolve'))
    route_ms = round3(latency.get('route'))
    build_ms = round3(latency.get('build'))
    total_ms = round3(resolve_ms + route_ms + build_ms)

    preloaded = []
    sections = profile.get('stable_sections') if isinstance(profile.get('stable_sections'), list) else []
    for section in sections:
        if is_plain_object(section) is False:
            continue
        name = section.get('section') if isinstance(section.get('section'), str) else ''
        if name == '':
            continue
        source_name = section.get('source')
        preloaded.append({
            'section': name,
            'source': source_name if isinstance(source_name, str) and source_name != '' else None,
            'reason': 'stable',
        })

    tools_supplied = []
    tools = source.get('tools') if isinstance(source.get('tools'), list) else []
    for tool in tools:
        if is_plain_object(tool) is False:
            continue
        name = tool.get('name') if isinstance(tool.get('name'), str) else ''
        if name == '':
            continue
        tools_supplied.append({
            'name': name,
            'constraints': _constraints_object(tool.get('constraints')),
            'authz': _constraints_object(tool.get('authz')),
        })

    decisions = dict(source.get('decisions')) if is_plain_object(source.get('decisions')) else {}
    if is_plain_object(source.get('turns')):
        decisions['turns'] = _normalize_turns(source['turns'])
    runtime_label = source.get('runtimeLabel')
    if isinstance(runtime_label, str) and runtime_label.strip() != '':
        decisions['runtime'] = runtime_label.strip()

    manifest_id = source.get('manifestId')
    if not (isinstance(manifest_id, str) and manifest_id != ''):
        manifest_id = 'manifest_' + new_ulid(now_ms)
    bundle_id = source.get('bundleId')
    if not (isinstance(bundle_id, str) and bundle_id != ''):
        bundle_id = 'bundle_' + new_ulid(now_ms)

    scene = source.get('scene')
    if isinstance(scene, str) and scene != '':
        profile_name = scene
    elif isinstance(profile.get('profile_name'), str):
        profile_name = profile['profile_name']
    else:
        profile_name = ''

    principal = source.get('principal')
    if not (isinstance(principal, str) and principal != ''):
        principal = 'unknown'

    resolved_by = source.get('resolvedBy')
    if resolved_by != 'user_explicit' and resolved_by != 'intent_rules':
        resolved_by = 'agent_default'

    degrade_order = budget.get('degrade_order')
    if isinstance(degrade_order, list):
        degrade_order = [item for item in degrade_order if isinstance(item, str)]
    else:
        degrade_order = []

    record = {
        'manifest_id': manifest_id,
        'bundle_id': bundle_id,
        'spec_version': profile.get('spec_version') if isinstance(profile.get('spec_version'), str) else 'unknown',
        'profile': profile_name,
        'principal_ref': principal,
        'resolved_by': resolved_by,
        'preloaded': preloaded,
        'tools_supplied': tools_supplied,
        'decisions': decisions,
        'conflicts': source.get('conflicts') if isinstance(source.get('conflicts'), list) else [],
        'dropped': source.get('dropped') if isinstance(source.get('dropped'), list) else [],
        'budget_declared': {
            'max_input': max_input,
            'output_reserve': output_reserve,
            'degrade_order': degrade_order,
        },
        'runtime_usage': source.get('usage'),
        'latency_ms': {
            'resolve': resolve_ms,
            'route': route_ms,
            'build': build_ms,
            'total': total_ms,
        },
        'outcome': outcome,
        'error': error,
        'hash': '',
        'ts': shanghai_iso(now_ms),
    }

    record['hash'] = content_digest(_strip_digest_keys(record))
    return record


# 同一毫秒内生成多条标识时，随机段自增以保证严格递增。
_ulid_state = {'last_ms': -1, 'last_random': 0}
_ulid_lock = threading.Lock()


def _encode_base32(value, length):
    """把整数编码成定长 Crockford Base32（高位在左）。"""
    remaining = value
    text = ''
    for _ in range(length):
        text = CROCKFORD_BASE32[remaining & 31] + text
        remaining >>= 5
    return text


def new_ulid(now_ms):
    """
    一个极简 ULID（26 字符，字典序即时间序）。

    不引依赖是硬约束；标识只用于本地账本与回传，不属于契约用例范围（用例一律注入
    manifest_id 与 bundle_id）。单调性靠同毫秒内随机段自增，保证同一毫秒内生成的
    多条记录仍严格递增。
    """
    random_bits = 1 << 80
    with _ulid_lock:
        time_part = int(math.trunc(now_ms if _is_finite_number(now_ms) else 0))
        if time_part > _ulid_state['last_ms']:
            _ulid_state['last_ms'] = time_part
            random_part = secrets.randbits(80)
            _ulid_state['last_random'] = random_part
        else:
            time_part = _ulid_state['last_ms']
            random_part = _ulid_state['last_random'] + 1
            if random_part >= random_bits:
                _ulid_state['last_ms'] += 1
                time_part = _ulid_state['last_ms']
                random_part = 0
            _ulid_state['last_random'] = random_part
        return _encode_base32(time_part, 10) + _encode_base32(random_part, 16)


def write_ledger_line(record, options=None):
    """
    把一条记录追加到本地 JSONL（按 ts 的日期分目录）。

    落盘位置与服务端同构：根目录下的日期目录加 manifest_id 点 jsonl。
    日期取记录自身 ts 的日期而不是写盘当天——补录历史时「文件在哪个目录」与
    「记录发生在哪一天」必须一致，否则按日检索会漏。
    """
    if is_plain_object(record) is False:
        kind = 'None' if record is None else type(record).__name__
        raise TypeError('写账本需要记录对象：收到的是 ' + kind + '。')
    settings = options if is_plain_object(options) else {}
    root = settings.get('root').strip() if isinstance(settings.get('root'), str) else ''
    if root == '':
        raise TypeError(
            '写账本需要 options.root（本地账本根目录）：SDK 不猜落盘位置，'
            '写错位置等于审计事实丢失且没人发现。'
        )
    day = record['ts'][:10] if isinstance(record.get('ts'), str) else ''
    manifest_id = record.get('manifest_id') if isinstance(record.get('manifest_id'), str) else ''
    if day == '' or manifest_id == '':
        raise TypeError('写账本需要记录里的 ts 与 manifest_id：缺任一项都无法定位落盘文件。')
    directory = os.path.join(root, day)
    os.makedirs(directory, exist_ok=True)
    target = os.path.join(directory, manifest_id + '.jsonl')
    with open(target, 'a', encoding='utf-8') as handle:
        handle.write(canonical_json(record) + '\n')
    return target


def post_ledger_batch(upload, principal, records):
    """
    把一批记录回传（按 manifest_id 幂等）。

    upload 由适配器提供，签名是记录数组与主体，返回带 appended 与 skipped 的字典。
    Python 侧的上传函数应当是同步的：异步传输由适配器自己包一层，SDK 不替它猜事件循环。
    """
    if not callable(upload):
        raise TypeError('批量上报需要一个上传函数（适配器提供），当前不是函数。')
    if not isinstance(records, list) or len(records) == 0:
        raise TypeError('批量上报至少需要一条记录：空批会让服务端返回 422，白跑一次往返。')
    if len(records) > MAX_BATCH_RECORDS:
        raise TypeError(
            '批量上报最多 ' + str(MAX_BATCH_RECORDS) + ' 条，当前 ' + str(len(records)) + ' 条：请分批。'
        )
    result = upload(records, principal)
    if inspect.isawaitable(result):
        if inspect.iscoroutine(result):
            result.close()
        raise TypeError('批量上报的上传函数必须是同步的：异步回传请在适配器里自行调度。')
    payload = result if is_plain_object(result) else {}
    return {
        'appended': payload.get('appended') if _is_finite_number(payload.get('appended')) else 0,
        'skipped': payload.get('skipped') if _is_finite_number(payload.get('skipped')) else 0,
    }


class _Inflight:
    """一次进行中的回传：让并发调用共用同一轮结果，而不是各发一批。"""

    def __init__(self):
        self.done = threading.Event()
        self.result = None


def create_ledger(options):
    """
    创建本地账本。

    options 读 root、upload、principal、logger、now、autoFlush、batchIntervalMs、
    retryDelayMs、maxRetry。返回的对象带 record、flush、pending_count、root、close。
    """
    settings = options if is_plain_object(options) else {}
    root = settings.get('root') if isinstance(settings.get('root'), str) else ''
    if root.strip() == '':
        raise TypeError('创建本地账本需要 root（账本根目录）：SDK 不猜落盘位置。')
    upload = settings.get('upload') if callable(settings.get('upload')) else None
    principal = settings.get('principal')
    if not (isinstance(principal, str) and principal.strip() != ''):
        principal = 'unknown'
    else:
        principal = principal.strip()
    now = settings.get('now') if callable(settings.get('now')) else (lambda: datetime.datetime.now().timestamp() * 1000)
    auto_flush = settings.get('autoFlush') is not False
    retry_delay_ms = settings.get('retryDelayMs')
    if not (_is_finite_number(retry_delay_ms) and retry_delay_ms >= 0):
        retry_delay_ms = 2000
    batch_interval_ms = settings.get('batchIntervalMs')
    if not (_is_finite_number(batch_interval_ms) and batch_interval_ms > 0):
        batch_interval_ms = 15000
    max_retry = settings.get('maxRetry')
    if _is_finite_number(max_retry) and max_retry > 0:
        max_retry = int(math.floor(max_retry))
    else:
        max_retry = MAX_RETRY_ATTEMPTS
    logger = settings.get('logger') if is_plain_object(settings.get('logger')) else None

    def warn(text):
        if logger is not None and callable(logger.get('warn')):
            logger['warn'](text)

    def info(text):
        if logger is not None and callable(logger.get('info')):
            logger['info'](text)

    queue = []
    lock = threading.RLock()
    state = {'closed': False, 'retry_timer': None, 'interval_timer': None, 'inflight': None}

    def flush_once():
        with lock:
            if len(queue) == 0:
                return {'appended': 0, 'skipped': 0, 'pending': 0, 'attempted': 0, 'dropped': 0}
            if upload is None:
                return {'appended': 0, 'skipped': 0, 'pending': len(queue), 'attempted': 0, 'dropped': 0}
            batch = list(queue[:MAX_BATCH_RECORDS])
        try:
            result = post_ledger_batch(upload, principal, [item['record'] for item in batch])
            with lock:
                for item in batch:
                    if item in queue:
                        queue.remove(item)
                remaining = len(queue)
            info(
                '账本回传完成：新追加 ' + str(result['appended']) +
                ' 条，幂等跳过 ' + str(result['skipped']) + ' 条，队列剩余 ' + str(remaining) + ' 条'
            )
            if remaining > 0:
                schedule_retry()
            return {
                'appended': result['appended'],
                'skipped': result['skipped'],
                'pending': remaining,
                'attempted': len(batch),
                'dropped': 0,
            }
        except Exception as cause:  # noqa: BLE001 - 回传失败必须降级为告警，不能中断分析
            dropped = 0
            with lock:
                for item in batch:
                    item['attempts'] += 1
                    if item['attempts'] > max_retry:
                        if item in queue:
                            queue.remove(item)
                        dropped += 1
                        warn(
                            '账本记录上报重试 ' + str(max_retry) + ' 次仍失败，已停止重试：' +
                            str(item['record'].get('manifest_id')) +
                            '（本地文件已落盘：' + str(item['path']) + '）。数据未丢失，CEP 恢复后可重新入队。'
                        )
                remaining = len(queue)
            if dropped == 0:
                warn(
                    '账本批量上报失败（本批 ' + str(len(batch)) + ' 条，队列剩 ' + str(remaining) +
                    ' 条，稍后重试）：' + str(cause)
                )
            if auto_flush:
                schedule_retry()
            return {
                'appended': 0,
                'skipped': 0,
                'pending': remaining,
                'attempted': len(batch),
                'dropped': dropped,
            }

    def schedule_retry():
        with lock:
            if state['closed'] or state['retry_timer'] is not None or len(queue) == 0:
                return
            timer = threading.Timer(retry_delay_ms / 1000.0, _retry_tick)
            timer.daemon = True
            state['retry_timer'] = timer
            timer.start()

    def _retry_tick():
        with lock:
            state['retry_timer'] = None
        try:
            flush()
        except Exception as cause:  # noqa: BLE001 - 定时重试异常只告警
            warn('账本重试回传异常：' + str(cause))

    def flush():
        with lock:
            current = state['inflight']
            owner = current is None
            if owner:
                current = _Inflight()
                state['inflight'] = current
        if owner is False:
            current.done.wait()
            return current.result
        try:
            result = flush_once()
            current.result = result
            return result
        finally:
            with lock:
                state['inflight'] = None
            current.done.set()

    def record(input_value):
        source = input_value if is_plain_object(input_value) else {}
        now_ms = source.get('nowMs') if _is_finite_number(source.get('nowMs')) else now()
        payload = dict(source)
        payload['nowMs'] = now_ms
        built = build_ledger_record(payload)
        target = ''
        try:
            target = write_ledger_line(built, {'root': root})
        except Exception as cause:  # noqa: BLE001 - 落盘失败不阻断分析
            warn('本地账本落盘失败（分析继续，审计缺口需人工补齐）：' + root + '，' + str(cause))
        with lock:
            queue.append({'record': built, 'attempts': 0, 'path': target})
        if upload is not None and auto_flush:
            schedule_retry()
        return {'record': built, 'path': target}

    if auto_flush and upload is not None:
        def _interval_tick():
            with lock:
                if state['closed']:
                    return
            try:
                flush()
            except Exception as cause:  # noqa: BLE001 - 定时回传异常只告警
                warn('账本定时回传异常：' + str(cause))
            with lock:
                if state['closed']:
                    return
                timer = threading.Timer(batch_interval_ms / 1000.0, _interval_tick)
                timer.daemon = True
                state['interval_timer'] = timer
                timer.start()

        timer = threading.Timer(batch_interval_ms / 1000.0, _interval_tick)
        timer.daemon = True
        state['interval_timer'] = timer
        timer.start()

    def close():
        with lock:
            state['closed'] = True
            for key in ('retry_timer', 'interval_timer'):
                timer = state[key]
                if timer is not None:
                    timer.cancel()
                    state[key] = None
        return flush()

    return {
        'record': record,
        'flush': flush,
        'pending_count': lambda: len(queue),
        'root': root,
        'close': close,
    }

"""
解耦自检（decoupled）：用证据断言「挂载之后不再回源问上下文」。

【为什么不能靠自我声明】
代码里没有第二次调用，并不能证明运行时不会在某条分支上偷偷回源。因此四条断言
全部指向可核对的事实：挂载状态、Profile 的口径摘要、Profile 客户端的请求留痕、
已挂载工具的约束。第三条最关键——它读的是请求日志，不是「当前代码里有没有调用」。

【为什么自检本身不抛错】
自检的职责是「报告」，不是「阻止」。它一旦成为故障源，最需要证据的时候恰恰拿不到
证据。因此未挂载时四项均 ok 为 false、detail 统一为「尚未挂载」，而不是抛错。

【为什么读取形状要宽容】
不同宿主的运行时对象结构不同（有的叫 mountState、有的叫 mount；请求留痕可能挂在
profile_client 上，也可能直接挂在运行时上）。自检读的是它们的共同语义，因此这里
接受几种等价形状，而不是要求适配器改自己的数据结构。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import datetime

from .errors import is_plain_object

# 尚未挂载时的统一 detail。
NOT_MOUNTED = '尚未挂载'

# 四项检查的名字，顺序是契约的一部分。
DECOUPLED_CHECK_NAMES = (
    'mounted',
    'spec_hash_present',
    'no_context_refetch_after_mount',
    'constraints_localized',
)


def _time_of(entry):
    """取一条留痕的时间：毫秒数或 ISO 字符串，无法解析按 0。"""
    if is_plain_object(entry) is False:
        return 0
    raw = entry['at'] if 'at' in entry else entry.get('time')
    if isinstance(raw, bool):
        return 0
    if isinstance(raw, (int, float)):
        return raw
    if isinstance(raw, str):
        parsed = _parse_iso(raw)
        if parsed is not None:
            return parsed
    return 0


def _parse_iso(text):
    """解析 ISO 8601 文本为毫秒时间戳；解析不了返回 None。"""
    candidate = text.strip()
    if candidate == '':
        return None
    if candidate.endswith('Z'):
        candidate = candidate[:-1] + '+00:00'
    try:
        moment = datetime.datetime.fromisoformat(candidate)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    return moment.timestamp() * 1000


def _resolve_mount(runtime):
    """从运行时对象里解析挂载状态，返回 {profile, completedAt} 或 None。"""
    for key in ('mountState', 'mount', 'activeMount'):
        candidate = runtime.get(key)
        if is_plain_object(candidate) and is_plain_object(candidate.get('profile')):
            raw = candidate['mountCompletedAt'] if 'mountCompletedAt' in candidate else candidate.get('mountedAt')
            return {'profile': candidate['profile'], 'completedAt': _time_of({'at': raw})}
    if is_plain_object(runtime.get('profile')) and runtime.get('mounted') is not False:
        raw = runtime['mountCompletedAt'] if 'mountCompletedAt' in runtime else runtime.get('mountedAt')
        declared = _time_of({'at': raw})
        if declared is not None:
            return {'profile': runtime['profile'], 'completedAt': declared}
    return None


def _resolve_request_log(runtime):
    """从运行时对象里解析 Profile 请求留痕。"""
    for key in ('requestLog', 'requests'):
        if isinstance(runtime.get(key), list):
            return [item for item in runtime[key] if is_plain_object(item)]
    client = runtime.get('profileClient')
    if is_plain_object(client) and isinstance(client.get('requestLog'), list):
        return [item for item in client['requestLog'] if is_plain_object(item)]
    return []


def _iso_text(epoch_ms):
    """把毫秒时间戳渲染成可张贴的 ISO 文本。"""
    if isinstance(epoch_ms, bool) or not isinstance(epoch_ms, (int, float)):
        return '未知时刻'
    moment = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(
        milliseconds=int(epoch_ms)
    )
    return moment.strftime('%Y-%m-%dT%H:%M:%S.') + ('%03d' % (int(epoch_ms) % 1000)) + 'Z'


def check_decoupled(runtime):
    """
    运行解耦自检。

    接受的形状（任一即可）：
      - mountState 带 profile 与 mountCompletedAt，profileClient 带 requestLog；
      - mount 带 profile 与 mountedAt，运行时带 requestLog；
      - 运行时直接带 mounted、profile、mountCompletedAt、requests。
    """
    source = runtime if is_plain_object(runtime) else {}
    mount = _resolve_mount(source)
    request_log = _resolve_request_log(source)
    checks = []

    completed_at = None if mount is None else mount['completedAt']
    checks.append({
        'name': 'mounted',
        'ok': mount is not None,
        'detail': NOT_MOUNTED if mount is None else '挂载于 ' + _iso_text(completed_at),
    })

    profile = {} if mount is None else mount['profile']
    spec_hash = profile.get('spec_hash') if isinstance(profile.get('spec_hash'), str) else ''
    checks.append({
        'name': 'spec_hash_present',
        'ok': mount is not None and spec_hash.strip() != '',
        'detail': NOT_MOUNTED if mount is None else spec_hash,
    })

    if mount is None:
        after_mount = request_log
    else:
        after_mount = [entry for entry in request_log if _time_of(entry) > completed_at]
    checks.append({
        'name': 'no_context_refetch_after_mount',
        'ok': mount is not None and len(after_mount) == 0,
        'detail': NOT_MOUNTED if mount is None else '挂载后新增上下文请求 ' + str(len(after_mount)) + ' 次（允许 0 次）',
    })

    empty_constraint_tools = []
    if mount is not None:
        tools = profile.get('tools') if isinstance(profile.get('tools'), list) else []
        for tool in tools:
            if is_plain_object(tool) is False:
                continue
            constraints = tool.get('constraints')
            localized = is_plain_object(constraints) and len(constraints) > 0
            if localized is False:
                raw_name = tool.get('name')
                empty_constraint_tools.append('' if raw_name is None else str(raw_name))
    if mount is None:
        detail = NOT_MOUNTED
    elif len(empty_constraint_tools) == 0:
        detail = '全部工具的约束已随 Profile 下发'
    else:
        detail = '约束为空的工具：' + '、'.join(empty_constraint_tools)
    checks.append({
        'name': 'constraints_localized',
        'ok': mount is not None and len(empty_constraint_tools) == 0,
        'detail': detail,
    })

    return {
        'decoupled': all(check['ok'] for check in checks),
        'checks': checks,
        'requestCount': len(request_log),
    }

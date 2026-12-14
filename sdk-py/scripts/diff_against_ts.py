#!/usr/bin/env python3
"""
差分测试（diff_against_ts.py）：把同一批输入分别喂给 sdk-ts 与 sdk-py，逐字节比对输出。

【为什么必须有这一步】
两侧都跑同一批契约用例只是必要条件，不是充分条件：用例覆盖的是「已知的坑」，
而数字渲染、键排序、转义这些跨语言差异恰恰出现在用例没写到的输入上。唯一能证明
「两个实现等价」的办法是拿大批输入同时喂给两侧，比对摘要是否逐字节相同。

【四段语料】
  A 边界语料：API.md 1.2.1 列出的全部边界值（1e-7、1e-6、100.0、-0.0、1e21、
    2 的 53 次方加一），加上中文、emoji、U+FFFD、嵌套结构、空对象、空数组、null。
  B 随机语料：默认 240 组嵌套 JSON，覆盖字符串、数字、布尔、null、深层对象与数组。
  C 真实 Profile：从 CEP 拉一份线上 Profile，按若干组 options 各算一次接入计划，
    比对规范化 JSON 的摘要与全文。
  D 适配器助手语料：三个宿主共用的白名单闸门、默认参数视图、工具结果取文本。
    这三件事只消费接入计划与服务端形状，两侧必须逐字段一致；文案（拒绝原因）也是
    契约的一部分，因此连字符串一起逐字节比。

【怎么比对】
两侧都从同一个文件读输入：Python 用 json.load，Node 用 JSON.parse。这样比对的
不只是规范化算法，还包括「同一个 JSON 文本被两种语言的解析器读成什么」——超过
2 的 53 次方的整数精度丢失正是这一步发生的。

用法：
  python sdk-py/scripts/diff_against_ts.py
  python sdk-py/scripts/diff_against_ts.py --random-count 500 --seed 7
  python sdk-py/scripts/diff_against_ts.py --cep-base-url http://127.0.0.1:8010 --skip-profile

退出码：全部相等 0；有任何差异 1；环境或输入有问题 2。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import argparse
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PACKAGE_ROOT = os.path.dirname(SCRIPT_DIR)
REPO_ROOT = os.path.dirname(PACKAGE_ROOT)

if PACKAGE_ROOT not in sys.path:
    sys.path.insert(0, PACKAGE_ROOT)

from sdk_py.adapter_helpers import extract_tool_result_text, is_tool_allowed, tool_argument_view  # noqa: E402
from sdk_py.canonical import canonical_json, sha256_hex  # noqa: E402
from sdk_py.mount_planner import build_mount_plan  # noqa: E402

TS_DRIVER = os.path.join(SCRIPT_DIR, 'ts_driver.mjs')

# 边界语料的固定取值：API.md 1.2.1 的每个数字加一组结构与字符。
BOUNDARY_VALUES = [
    1e-07,
    1e-06,
    100.0,
    -0.0,
    1e21,
    2 ** 53 + 1,
    2 ** 63 + 1,
    10 ** 20,
    10 ** 40,
    1e16,
    1e-21,
    0.1,
    0.30000000000000004,
    123.456,
    1.5e-08,
    -1.25,
    0,
    -0,
    1,
    -1,
    9007199254740991,
    True,
    False,
    None,
    '',
    '中文',
    '转运时效：华东片区',
    '😀',
    '\ufffd',
    '\ue000',
    'quote"back\\slash',
    'tab\tnl\ncr\r',
    '\u0001\u001f',
    [],
    {},
    [[], {}],
    {'中文': '值', '\ufffd': 1, '\U0001F600': 2, '\ue000': 3},
    {'z': 1, 'a': 2, 'M': 3, '0': 4, '_': 5},
    {'nested': {'deeper': [1, [2, [3, {'x': None}]]]}},
    [1e-07, 1e-06, 100.0, -0.0, 1e21],
    {'numbers': [1e-07, 1e-06, 100.0, -0.0, 1e21, 2 ** 53 + 1]},
    {'emoji_keys': {'\U0001F600': '\U0001F600', '\ue000': '\ue000', '\ufffd': '\ufffd'}},
]

# 随机语料里的特殊数字：跨语言差异几乎全在这一组上。
SPECIAL_NUMBERS = [
    0,
    0.0,
    -0.0,
    1,
    -1,
    1e-07,
    1e-06,
    100.0,
    1e16,
    1e21,
    2 ** 53,
    2 ** 53 + 1,
    2 ** 63,
    10 ** 20,
    10 ** 40,
    5e-324,
    1.7976931348623157e308,
    0.1,
    0.5,
    1234.5678,
    -987.654321,
]

# 随机语料里的特殊字符串：中文、emoji、孤立代理项、控制字符、转义字符。
SPECIAL_STRINGS = [
    '',
    '中文',
    '时效分析',
    '😀',
    '\ufffd',
    '\ue000',
    'a"b',
    'a\\b',
    'line\nbreak',
    'tab\there',
    '\u0001',
    'value with spaces',
    'mcp__metric_platform__query_metric',
    'https://example.com/x?y=1',
]

# 随机语料里的键：包含 BMP 之外的键，用来锁 UTF 16 码元排序。
SPECIAL_KEYS = [
    'a',
    'z',
    'A',
    '0',
    '_',
    '-',
    '中文键',
    '😀',
    '\ufffd',
    '\ue000',
    'mcp__x__y',
    'k' * 3,
]

# 适配器助手语料的接入计划：空计划、null、非法字段、撞名服务名、默认参数表。
HELPER_PLANS = [
    None,
    {},
    {'allowedTools': [], 'deniedTools': []},
    {
        'allowedTools': [
            'mcp__metric_platform__query_metric',
            'mcp__metric_platform__search_kb',
            'mcp__a_b__cafa3589__tool_b',
            '',
            '  ',
            7,
        ],
        'deniedTools': ['Read', 'mcp__metric_platform__drop_table', ' drop_table '],
    },
    {
        'allowedTools': ['mcp__metric_platform__query_metric'],
        'deniedTools': ['query_metric'],
    },
    {'allowedTools': '不是数组', 'deniedTools': {'t': True}},
    {
        'toolArguments': {
            'query_ontology': {'domain': 'logistics/sc'},
            'search_kb': {'query': '{task}', 'max_results': 5},
            'empty_tool': {},
        }
    },
    {'toolArguments': {'mcp__a__t': {'only_full': 1}, 't': {'only_bare': 2}}},
    {'toolArguments': {'mcp__a__t': {}, 't': {'domain': 'd'}, 'x': '不是对象'}},
]

# 适配器助手语料的工具名：全名、裸名、错 server、撞名、空白、非字符串。
HELPER_TOOL_NAMES = [
    'mcp__metric_platform__query_metric',
    'query_metric',
    'mcp__metric_platform__search_kb',
    'search_kb',
    'mcp__other__query_metric',
    'mcp__metric_platform__drop_table',
    'drop_table',
    'mcp__a_b__cafa3589__tool_b',
    'tool_b',
    'mcp__a__t',
    't',
    'empty_tool',
    '',
    '   ',
    None,
    0,
    ['mcp__a__t'],
]

# 适配器助手语料的返回值：三种宿主的形态加边界值。
# 边界值同时覆盖标量渲染：数字走 ECMAScript 的 Number::toString，布尔是 true / false。
HELPER_TEXT_VALUES = [
    '取数结果：provider=metric_platform',
    '',
    '  前后空白要保留  ',
    '多行\n文本',
    [{'type': 'text', 'text': '证据一'}, {'type': 'text', 'text': '证据二'}],
    [
        {'type': 'text', 'text': '证据 A'},
        {'type': 'image', 'source': {'type': 'base64', 'data': 'AAAA'}},
        {'type': 'tool_use', 'id': 'toolu_x', 'name': 'query_metric', 'input': {}},
        {'type': 'text', 'text': '证据 B'},
    ],
    [{'type': 'text', 'text': ''}],
    [{'type': 'image'}],
    [],
    ['裸字符串', {'type': 'text', 'text': '块'}],
    [1, True, None],
    {'text': 'DSH 返回值文本'},
    {'text': 123},
    {'content': [{'type': 'text', 'text': '嵌套 content'}]},
    {'output': [{'type': 'text', 'text': '嵌套 output'}]},
    {'content': 'content 是字符串'},
    {'output': {'content': [{'type': 'text', 'text': '三层'}]}},
    {'content': None},
    {'content': None, 'output': [{'type': 'text', 'text': 'content 为 null 时的口径'}]},
    {
        'content': [{'type': 'text', 'text': '优先 content'}],
        'output': [{'type': 'text', 'text': '不该取 output'}],
    },
    {'type': 'tool_result', 'output': 'output 是字符串'},
    {'type': 'image'},
    {},
    [[{'type': 'text', 'text': '嵌套数组'}], '外层字符串'],
] + BOUNDARY_VALUES

# 三个助手的调用方式：与 ts_driver.mjs 的 HELPER_CALLS 一一对应。
# 取文本包成 {text}，这样两侧比较的是同一形状，失败信息也能一眼看出取到了哪段文本。
HELPER_CALLS = {
    'isToolAllowed': lambda item: is_tool_allowed(item.get('plan'), item.get('toolName')),
    'toolArgumentView': lambda item: tool_argument_view(item.get('plan'), item.get('toolName')),
    'extractToolResultText': lambda item: {'text': extract_tool_result_text(item.get('value'))},
}


def _render(value):
    """按 Python 侧口径渲染：规范化文本加摘要。"""
    canonical = canonical_json(value)
    return {'canonical': canonical, 'digest': 'sha256:' + sha256_hex(canonical)}


def _random_value(rng, depth=0):
    """生成一个随机 JSON 值，最深 5 层。"""
    if depth >= 5:
        return _random_scalar(rng)
    kind = rng.choice(['scalar', 'scalar', 'scalar', 'list', 'dict', 'dict'])
    if kind == 'scalar':
        return _random_scalar(rng)
    if kind == 'list':
        return [_random_value(rng, depth + 1) for _ in range(rng.randint(0, 4))]
    return {_random_key(rng): _random_value(rng, depth + 1) for _ in range(rng.randint(0, 4))}


def _random_key(rng):
    """生成随机对象键：一半来自特殊键表，一半是随机 ASCII 串。"""
    if rng.random() < 0.5:
        return rng.choice(SPECIAL_KEYS)
    length = rng.randint(1, 6)
    return ''.join(rng.choice('abcdefghijklmnopqrstuvwxyz0123456789_-') for _ in range(length))


def _random_scalar(rng):
    """生成随机标量。"""
    kind = rng.choice(['number', 'number', 'special_number', 'string', 'special_string', 'bool', 'null'])
    if kind == 'number':
        return rng.randint(-100000, 100000)
    if kind == 'special_number':
        return rng.choice(SPECIAL_NUMBERS)
    if kind == 'string':
        return 'str-' + str(rng.randint(0, 9999))
    if kind == 'special_string':
        return rng.choice(SPECIAL_STRINGS)
    if kind == 'bool':
        return rng.choice([True, False])
    return None


def _write_json(path, value):
    """把值写成 UTF 8 的 JSON 文件（非 ASCII 原样），保证两侧读的是同一段文本。"""
    with open(path, 'w', encoding='utf-8') as handle:
        json.dump(value, handle, ensure_ascii=False)
    return path


def _run_ts_driver(request, work_dir):
    """调 Node 侧驱动器，返回结果数组。"""
    request_path = os.path.join(work_dir, 'request.json')
    _write_json(request_path, request)
    node = os.environ.get('CEP_NODE') or shutil.which('node')
    if node is None:
        sys.stderr.write(
            '[环境问题] 找不到 node 可执行文件：差分测试需要 Node 20 以上来跑 sdk-ts。'
            '请把 node 放进 PATH，或用 CEP_NODE 指定绝对路径。\n'
        )
        sys.exit(2)
    completed = subprocess.run(
        [node, TS_DRIVER, request_path],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if completed.returncode != 0:
        sys.stderr.write(
            '[环境问题] Node 驱动器退出码 ' + str(completed.returncode) + '：\n' +
            completed.stderr.decode('utf-8', 'replace') + '\n'
        )
        sys.exit(2)
    try:
        return json.loads(completed.stdout.decode('utf-8'))
    except ValueError:
        sys.stderr.write('[环境问题] Node 驱动器输出不是 JSON：' + completed.stdout.decode('utf-8', 'replace')[:500] + '\n')
        sys.exit(2)


def compare_corpus(label, values, work_dir, show_canonical=False):
    """
    比对一批值的规范化文本与摘要。

    返回 (通过数, 失败明细列表)。规范化文本也参与比对：只比摘要时无法看出差在哪一位。
    """
    values_path = os.path.join(work_dir, 'values.json')
    _write_json(values_path, values)
    payload = _run_ts_driver({'mode': 'canonical', 'valuesPath': values_path}, work_dir)
    ts_results = payload.get('results') if isinstance(payload.get('results'), list) else []
    if len(ts_results) != len(values):
        sys.stderr.write(
            '[环境问题] TS 侧返回 ' + str(len(ts_results)) + ' 条结果，应为 ' + str(len(values)) + ' 条。\n'
        )
        sys.exit(2)

    passed = 0
    failures = []
    for index, value in enumerate(values):
        ours = _render(value)
        theirs = ts_results[index]
        if ours['canonical'] == theirs.get('canonical') and ours['digest'] == theirs.get('digest'):
            passed += 1
            if show_canonical:
                sys.stdout.write('      输入 #' + str(index) + ' 一致：' + _clip(ours['canonical']) + '\n')
            continue
        failures.append({
            'label': label,
            'index': index,
            'canonical_py': ours['canonical'],
            'canonical_ts': theirs.get('canonical'),
            'digest_py': ours['digest'],
            'digest_ts': theirs.get('digest'),
        })
    return passed, failures


def _clip(text, limit=160):
    """截断展示文本。"""
    if len(text) <= limit:
        return text
    return text[:limit] + '…'


def corpus_stats(values):
    """
    统计随机语料覆盖了哪些跨语言敏感点。

    【为什么要打印这组数字】
    「240 组全过」这句话只有在语料真的踩到坑时才有意义。若随机语料里没有 BMP 之外的键、
    也没有特殊数字，那 240 组全过只能证明「普通数据上一致」，不能证明这四处对齐了。
    """
    stats = {
        'groups': len(values),
        'with_astral_key': 0,
        'with_special_number': 0,
        'with_non_ascii_string': 0,
        'max_depth': 0,
    }
    special = set()
    for value in SPECIAL_NUMBERS:
        special.add(repr(value))

    def walk(node, depth):
        stats['max_depth'] = max(stats['max_depth'], depth)
        if isinstance(node, list):
            for item in node:
                walk(item, depth + 1)
            return
        if isinstance(node, dict):
            for key, item in node.items():
                if any(ord(char) > 0xFFFF for char in str(key)):
                    stats['with_astral_key'] += 1
                walk(item, depth + 1)
            return
        if isinstance(node, bool) or node is None:
            return
        if isinstance(node, (int, float)):
            if repr(node) in special:
                stats['with_special_number'] += 1
            return
        if isinstance(node, str):
            if any(ord(char) > 0x7F for char in node):
                stats['with_non_ascii_string'] += 1

    for value in values:
        walk(value, 0)
    return stats


def fetch_real_profile(base_url, principal, scopes):
    """从 CEP 拉一份真实 Profile。"""
    url = base_url.rstrip('/') + '/v1/profiles/timeliness-analysis'
    request = urllib.request.Request(url, headers={
        'accept': 'application/json',
        'X-CEP-Principal': principal,
        'X-CEP-Scopes': scopes,
    }, method='GET')
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            body = json.loads(response.read().decode('utf-8'))
    except (urllib.error.URLError, ValueError, OSError) as cause:
        sys.stderr.write(
            '[环境问题] 从 ' + url + ' 拉取真实 Profile 失败：' + str(cause) + '\n'
            '可以先启动 CEP 服务，或用 --profile-file 指定一份离线 Profile。\n'
        )
        return None
    profile = body.get('profile') if isinstance(body, dict) and isinstance(body.get('profile'), dict) else body
    return profile if isinstance(profile, dict) else None


def plan_options_variants():
    """真实 Profile 使用的 options 组合，覆盖纯函数里所有环境事实分支。"""
    node = os.environ.get('CEP_NODE') or shutil.which('node') or 'node'
    return [
        ('无 options（不做路径锚定）', {}),
        ('pathRoots 加可执行文件替换', {'pathRoots': {'cep': REPO_ROOT}, 'nodeExecutable': node}),
        ('hostSupportsCli 为假加来源标注', {
            'pathRoots': {'cep': REPO_ROOT},
            'hostSupportsCli': False,
            'includeSectionSource': True,
            'providerEnv': {'CEP_TEST_FLAG': '1', 'CEP_EMPTY': ''},
        }),
        ('覆盖 deniedTools 加环境变量', {
            'pathRoots': {'cep': REPO_ROOT},
            'deniedTools': ['Bash', 'Read', 'Task'],
            'providerEnv': {'CEP_TEST_FLAG': '1'},
            'nodeExecutable': 'node',
        }),
        ('root_hint 无对应根（两侧都应抛 MountConfigError）', {
            'pathRoots': {'wrong_root': '/nowhere'},
        }),
    ]


def compare_plans(profile, work_dir):
    """比对真实 Profile 在若干 options 下的接入计划（规范化全文与摘要）。"""
    items = []
    labels = []
    for label, options in plan_options_variants():
        items.append({'profile': profile, 'options': options})
        labels.append(label)

    cases_path = os.path.join(work_dir, 'plans.json')
    _write_json(cases_path, items)
    payload = _run_ts_driver({'mode': 'plan', 'casesPath': cases_path}, work_dir)
    ts_results = payload.get('results') if isinstance(payload.get('results'), list) else []
    if len(ts_results) != len(items):
        sys.stderr.write('[环境问题] TS 侧计划结果数不符。\n')
        sys.exit(2)

    passed = 0
    failures = []
    for index, item in enumerate(items):
        label = labels[index]
        try:
            ours = _render(build_mount_plan(item['profile'], item['options']))
            ours_error = None
        except Exception as error:  # noqa: BLE001 - 这个分支本身就是「两侧都应抛错」的断言
            ours = None
            ours_error = type(error).__name__
        theirs = ts_results[index]

        if ours_error is not None or isinstance(theirs.get('error'), dict):
            ts_error = theirs.get('error', {}).get('name') if isinstance(theirs.get('error'), dict) else None
            if ours_error is not None and ts_error is not None and ours_error == ts_error:
                passed += 1
                sys.stdout.write('      ' + label + '：两侧都抛 ' + ours_error + '，一致\n')
            else:
                failures.append({
                    'label': label,
                    'reason': '错误形态不一致：Python 抛 ' + str(ours_error) + '，TS 抛 ' + str(ts_error),
                })
            continue

        if ours['canonical'] == theirs.get('canonical') and ours['digest'] == theirs.get('digest'):
            passed += 1
            sys.stdout.write('      ' + label + '：' + str(len(ours['canonical'])) + ' 字节，摘要 ' + ours['digest'] + '\n')
            continue
        failures.append({
            'label': label,
            'reason': '规范化文本不一致',
            'canonical_py': ours['canonical'],
            'canonical_ts': theirs.get('canonical'),
        })
    return passed, failures


def helper_corpus(real_plan=None):
    """
    组装适配器助手的差分语料。

    静态部分是「每个计划与每个工具名交叉」加一组返回值形态；若拿到真实接入计划，再把它
    的白名单、拒绝清单、默认参数表展开成同样的交叉，让线上名字也参与比对。真实计划里
    可能有静态语料想不到的名字形态（端点撞名的指纹、Provider 自带的命名），那正是要防的。
    """
    items = []
    for plan in HELPER_PLANS:
        for name in HELPER_TOOL_NAMES:
            items.append({'fn': 'isToolAllowed', 'plan': plan, 'toolName': name})
            items.append({'fn': 'toolArgumentView', 'plan': plan, 'toolName': name})
    for value in HELPER_TEXT_VALUES:
        items.append({'fn': 'extractToolResultText', 'value': value})
    if isinstance(real_plan, dict):
        items.extend(real_helper_items(real_plan))
    return items


def real_helper_items(real_plan):
    """把真实接入计划展开成助手语料：白名单、拒绝清单与默认参数表里的名字各跑一遍。"""
    names = []
    for key in ('allowedTools', 'deniedTools'):
        values = real_plan.get(key)
        if isinstance(values, list):
            names.extend([item for item in values if isinstance(item, str)])
    table = real_plan.get('toolArguments')
    if isinstance(table, dict):
        names.extend([key for key in table.keys()])
    names.extend(['mcp__not_declared__query_metric', 'not_declared', ''])
    items = []
    for plan_view in (real_plan, None):
        for name in names:
            items.append({'fn': 'isToolAllowed', 'plan': plan_view, 'toolName': name})
            items.append({'fn': 'toolArgumentView', 'plan': plan_view, 'toolName': name})
    return items


def compare_helpers(items, work_dir):
    """
    比对三个适配器助手在一整批语料上的输出（规范化文本与摘要）。

    这三件事只消费接入计划与服务端形状，两侧必须逐字段一致，拒绝原因也逐字一致：
    文案不同会让「同一件事」在两个宿主里报出两种说法，接第四个宿主时没人知道该信哪个。
    """
    cases_path = os.path.join(work_dir, 'helpers.json')
    _write_json(cases_path, items)
    payload = _run_ts_driver({'mode': 'helpers', 'casesPath': cases_path}, work_dir)
    ts_results = payload.get('results') if isinstance(payload.get('results'), list) else []
    if len(ts_results) != len(items):
        sys.stderr.write('[环境问题] TS 侧助手结果数不符。\n')
        sys.exit(2)

    passed = 0
    failures = []
    for index, item in enumerate(items):
        call = HELPER_CALLS.get(item.get('fn'))
        try:
            ours = _render(call(item))
            ours_error = None
        except Exception as error:  # noqa: BLE001 - 这个分支本身就是「两侧都不该抛」的断言
            ours = None
            ours_error = type(error).__name__
        theirs = ts_results[index]
        ts_error = theirs.get('error').get('name') if isinstance(theirs.get('error'), dict) else None

        if ours_error is not None or ts_error is not None:
            if ours_error is not None and ts_error is not None and ours_error == ts_error:
                passed += 1
                continue
            failures.append({
                'label': '适配器助手 ' + str(item.get('fn')),
                'reason': '错误形态不一致：Python 抛 ' + str(ours_error) + '，TS 抛 ' + str(ts_error),
            })
            continue

        if ours['canonical'] == theirs.get('canonical') and ours['digest'] == theirs.get('digest'):
            passed += 1
            continue
        failures.append({
            'label': '适配器助手 ' + str(item.get('fn')),
            'index': index,
            'input': item,
            'canonical_py': ours['canonical'],
            'canonical_ts': theirs.get('canonical'),
        })
    return passed, failures


def helper_counts(items):
    """按助手名统计语料条数，用来证明三条路径都真的被覆盖到。"""
    counts = {}
    for item in items:
        name = str(item.get('fn'))
        counts[name] = counts.get(name, 0) + 1
    return counts


def main(argv):
    """主流程。"""
    parser = argparse.ArgumentParser(add_help=True, description='sdk-ts 与 sdk-py 的差分测试')
    parser.add_argument('--random-count', type=int, default=240, help='随机语料组数（默认 240，下限 200）')
    parser.add_argument('--seed', type=int, default=20261214, help='随机语料种子（默认 20261214）')
    parser.add_argument('--cep-base-url', default='http://127.0.0.1:8010', help='CEP 服务地址')
    parser.add_argument('--principal', default='sub:u-sdk-diff@sf', help='拉取 Profile 用的主体')
    parser.add_argument('--scopes', default='profile:read', help='拉取 Profile 用的授权范围')
    parser.add_argument('--profile-file', default='', help='离线 Profile 文件路径（替代联网拉取）')
    parser.add_argument('--skip-profile', action='store_true', help='跳过真实 Profile 那一段')
    parser.add_argument('--show-canonical', action='store_true', help='打印边界语料每一条的规范化文本')
    options = parser.parse_args(argv)

    if options.random_count < 200:
        sys.stderr.write('[用法错误] 随机语料至少 200 组，当前 ' + str(options.random_count) + ' 组。\n')
        return 2

    work_dir = tempfile.mkdtemp(prefix='.diff-', dir=PACKAGE_ROOT)
    total_failures = []
    try:
        sys.stdout.write('== 差分测试：sdk-ts 对比 sdk-py ==\n')
        sys.stdout.write('仓库根：' + REPO_ROOT + '\n')
        sys.stdout.write('Node：' + str(os.environ.get('CEP_NODE') or shutil.which('node')) + '\n\n')

        sys.stdout.write('[A] 边界语料（API.md 1.2.1 的全部数字与字符边界）\n')
        passed_a, failures_a = compare_corpus('边界语料', BOUNDARY_VALUES, work_dir, options.show_canonical)
        sys.stdout.write(
            '      共 ' + str(len(BOUNDARY_VALUES)) + ' 条，一致 ' + str(passed_a) +
            ' 条，不一致 ' + str(len(failures_a)) + ' 条\n'
        )
        total_failures.extend(failures_a)

        rng = random.Random(options.seed)
        random_values = [_random_value(rng) for _ in range(options.random_count)]
        stats = corpus_stats(random_values)
        sys.stdout.write('\n[B] 随机语料（种子 ' + str(options.seed) + '）\n')
        sys.stdout.write(
            '      语料覆盖：' + str(stats['groups']) + ' 组，最大嵌套 ' + str(stats['max_depth']) + ' 层，' +
            'BMP 之外的键 ' + str(stats['with_astral_key']) + ' 处，特殊数字 ' +
            str(stats['with_special_number']) + ' 处，非 ASCII 字符串 ' +
            str(stats['with_non_ascii_string']) + ' 处\n'
        )
        passed_b, failures_b = compare_corpus('随机语料', random_values, work_dir)
        sys.stdout.write(
            '      共 ' + str(len(random_values)) + ' 组，摘要一致 ' + str(passed_b) +
            ' 组，不一致 ' + str(len(failures_b)) + ' 组\n'
        )
        total_failures.extend(failures_b)

        passed_c = 0
        real_plan = None
        if options.skip_profile:
            sys.stdout.write('\n[C] 真实 Profile 的接入计划：已按 --skip-profile 跳过\n')
        else:
            profile = None
            if options.profile_file != '':
                with open(options.profile_file, 'r', encoding='utf-8') as handle:
                    profile = json.load(handle)
                sys.stdout.write('\n[C] 真实 Profile 的接入计划（来自 ' + options.profile_file + '）\n')
            else:
                profile = fetch_real_profile(options.cep_base_url, options.principal, options.scopes)
                sys.stdout.write('\n[C] 真实 Profile 的接入计划（来自 ' + options.cep_base_url + '）\n')
            if profile is None:
                sys.stderr.write('[环境问题] 真实 Profile 不可用，这一段无法执行。\n')
                return 2
            sys.stdout.write(
                '      profile_name=' + str(profile.get('profile_name')) +
                '，spec_hash=' + str(profile.get('spec_hash'))[:24] + '…\n'
            )
            passed_c, failures_c = compare_plans(profile, work_dir)
            sys.stdout.write(
                '      共 ' + str(len(plan_options_variants())) + ' 组 options，逐字节相同 ' + str(passed_c) +
                ' 组，不同 ' + str(len(failures_c)) + ' 组\n'
            )
            total_failures.extend(failures_c)
            try:
                real_plan = build_mount_plan(profile, {})
            except Exception:  # noqa: BLE001 - 计划不可用时退回静态语料，[C] 已经报过真实原因
                real_plan = None

        items_d = helper_corpus(real_plan)
        counts_d = helper_counts(items_d)
        sys.stdout.write('\n[D] 适配器助手语料（白名单闸门、默认参数视图、结果取文本）\n')
        sys.stdout.write(
            '      语料组成：' +
            '、'.join(name + ' ' + str(count) + ' 条' for name, count in sorted(counts_d.items())) +
            ('，含真实接入计划展开' if real_plan is not None else '，仅静态语料') + '\n'
        )
        passed_d, failures_d = compare_helpers(items_d, work_dir)
        sys.stdout.write(
            '      共 ' + str(len(items_d)) + ' 条，逐字节相同 ' + str(passed_d) +
            ' 条，不同 ' + str(len(failures_d)) + ' 条\n'
        )
        total_failures.extend(failures_d)

        if len(total_failures) > 0:
            sys.stdout.write('\n差异明细：\n')
            for failure in total_failures:
                if 'reason' in failure:
                    sys.stdout.write('  ✗ ' + failure['label'] + '：' + failure['reason'] + '\n')
                    if 'canonical_py' in failure:
                        sys.stdout.write('      Python：' + _clip(failure['canonical_py'], 400) + '\n')
                        sys.stdout.write('      TS    ：' + _clip(failure['canonical_ts'], 400) + '\n')
                    continue
                sys.stdout.write(
                    '  ✗ ' + failure['label'] + ' 第 ' + str(failure['index']) + ' 条不一致\n'
                )
                if 'input' in failure:
                    sys.stdout.write('      输入：' + _clip(_short_json(failure['input']), 300) + '\n')
                sys.stdout.write(
                    '      Python：' + _clip(failure['canonical_py'], 300) + '\n' +
                    '      TS    ：' + _clip(failure['canonical_ts'], 300) + '\n'
                )
            sys.stdout.write('\n结论：两侧不等价，差分 ' + str(len(total_failures)) + ' 处。\n')
            return 1

        sys.stdout.write('\n结论：两侧等价。\n')
        sys.stdout.write(
            '  边界语料 ' + str(len(BOUNDARY_VALUES)) + ' 条、随机语料 ' + str(options.random_count) +
            ' 组、真实 Profile 的计划 ' + str(passed_c) + ' 组 options、适配器助手 ' +
            str(len(items_d)) + ' 条，规范化 JSON 逐字节相同。\n'
        )
        return 0
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))

#!/usr/bin/env python3
"""
差分测试（diff_against_ts.py）：把同一批输入分别喂给 sdk-ts 与 sdk-py，逐字节比对输出。

【为什么必须有这一步】
两侧都跑同一批契约用例只是必要条件，不是充分条件：用例覆盖的是「已知的坑」，
而数字渲染、键排序、转义这些跨语言差异恰恰出现在用例没写到的输入上。唯一能证明
「两个实现等价」的办法是拿大批输入同时喂给两侧，比对摘要是否逐字节相同。

【五段语料】
  A 边界语料：API.md 1.2.1 列出的全部边界值（1e-7、1e-6、100.0、-0.0、1e21、
    2 的 53 次方加一），加上中文、emoji、U+FFFD、嵌套结构、空对象、空数组、null。
  B 随机语料：默认 240 组嵌套 JSON，覆盖字符串、数字、布尔、null、深层对象与数组。
  C 真实 Profile：从 CEP 拉一份线上 Profile，按若干组 options 各算一次接入计划，
    比对规范化 JSON 的摘要与全文。
  D 适配器助手语料：三个宿主共用的白名单闸门、默认参数视图、工具结果取文本。
    这三件事只消费接入计划与服务端形状，两侧必须逐字段一致；文案（拒绝原因）也是
    契约的一部分，因此连字符串一起逐字节比。
  E 场景解析语料：同一批任务与规则集，两侧算 normalizeIntentRules / matchIntent /
    resolveScene / intentRulesOf。语料含中文、空任务、空白任务、超长任务（截断）、
    emoji（按码点截断）、同分竞争、无 rule_id 的规则、非有限 score 与坏规则。
    抛错也参与比对：错误类型、错误码与错误文案一字不差才算等价——只比「都抛错了」
    会漏掉「两种语言各自编一句提示」这种漂移。

【怎么比对】
两侧都从同一个文件读输入：Python 用 json.load，Node 用 JSON.parse。这样比对的
不只是规范化算法，还包括「同一个 JSON 文本被两种语言的解析器读成什么」——超过
2 的 53 次方的整数精度丢失正是这一步发生的。

用法：
  python sdk/cep-sdk-py/scripts/diff_against_ts.py
  python sdk/cep-sdk-py/scripts/diff_against_ts.py --random-count 500 --seed 7
  python sdk/cep-sdk-py/scripts/diff_against_ts.py --cep-base-url http://127.0.0.1:8010 --skip-profile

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
# 目录收进 sdk/py 之后多了一层：脚本在 sdk/cep-sdk-py/scripts，仓库根要退三级。
REPO_ROOT = os.path.dirname(os.path.dirname(PACKAGE_ROOT))

if PACKAGE_ROOT not in sys.path:
    sys.path.insert(0, PACKAGE_ROOT)

from cep_sdk_py.adapter_helpers import extract_tool_result_text, is_tool_allowed, tool_argument_view  # noqa: E402
from cep_sdk_py.canonical import canonical_json, sha256_hex  # noqa: E402
from cep_sdk_py.mount_planner import build_mount_plan  # noqa: E402
from cep_sdk_py.scene import (  # noqa: E402
    intent_rules_of,
    match_intent,
    normalize_intent_rules,
    resolve_scene,
)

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


def _short_json(value):
    """
    把值渲染成一行短文本，用于差异明细。

    【为什么需要它】差异明细里要展示的是「哪条输入不一致」。直接 str 一个字典会得到
    Python 的 repr（单引号、True/None），与用例文件里的 JSON 对不上，看的人得在脑子里
    再翻译一遍；而这条路径只在差分失败时走到，缺了它就会在真出问题时抛 NameError，
    把「哪里不一致」这条唯一的线索换成一条栈。
    """
    try:
        return json.dumps(value, ensure_ascii=False, separators=(',', ':'))
    except (TypeError, ValueError):
        return str(value)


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


# ---- [E] 场景解析语料 ----------------------------------------------------
# 规则集覆盖：真实规则、多条竞争、空数组、非数组、null、同分、坏条目、非有限 score。
# 每一条都是「归一化 + 匹配 + 解析」三件事的分叉点，任何一处口径不同都会让两侧摘要分叉。
SCENE_RULE_SETS = [
    [
        {
            'rule_id': 'rule_f923da3d3ce51e7f',
            'keywords': ['时效', '转运', '延误', '滞留', '华南'],
            'entities': ['华南区域', '转运中心', '干线'],
            'score': 0.95,
            'profile': 'timeliness-analysis',
        },
    ],
    [
        {
            'rule_id': 'rule_f923da3d3ce51e7f',
            'keywords': ['时效', '转运', '延误', '滞留', '华南'],
            'entities': ['华南区域', '转运中心', '干线'],
            'score': 0.95,
            'profile': 'timeliness-analysis',
        },
        {
            'rule_id': 'rule_refund',
            'keywords': ['退款', '审核'],
            'entities': ['财务', '对公账户'],
            'score': 0.8,
            'profile': 'refund-analysis',
        },
    ],
    # 同分竞争：hits、关键词数、score 全相同，只能靠声明顺序定胜负。
    [
        {'rule_id': 'rule_first', 'keywords': ['时效'], 'score': 0.5, 'profile': 'first-scene'},
        {'rule_id': 'rule_second', 'keywords': ['时效'], 'score': 0.5, 'profile': 'second-scene'},
    ],
    # 关键词数与 score 分别做次级键：hits 相同、其余不同。
    [
        {'rule_id': 'rule_entity_heavy', 'keywords': ['时效'], 'entities': ['干线'], 'score': 0.5, 'profile': 'entity-heavy'},
        {'rule_id': 'rule_keyword_heavy', 'keywords': ['时效', '转运'], 'score': 0.9, 'profile': 'keyword-heavy'},
    ],
    [],
    None,
    '不是数组',
    # 坏条目与好条目混排：skipped 计数与归一化后的 order 都要一致。
    [
        None,
        '不是对象',
        42,
        [],
        ['profile', 'timeliness-analysis'],
        {'profile': '   ', 'keywords': ['时效']},
        {'profile': 'empty-words', 'keywords': ['  ', 123], 'entities': []},
        {'rule_id': 'rule_ok', 'keywords': ['时效'], 'profile': 'timeliness-analysis'},
    ],
    # 非有限 score（null、字符串、布尔）与缺失 rule_id：两侧都必须落到 0 与 profile 名。
    [
        {'profile': 'null-score', 'keywords': ['时效'], 'score': None},
        {'profile': 'string-score', 'keywords': ['时效'], 'score': '0.9'},
        {'profile': 'bool-score', 'keywords': ['时效'], 'score': True},
        {'rule_id': '', 'profile': 'blank-rule-id', 'entities': ['干线']},
    ],
]

# 任务语料：中文真实场景、空任务、纯空白、超长（触发 40 码点截断）、emoji（按码点切）。
SCENE_TASKS = [
    '华南区域转运时效下降',
    '那改善建议呢，按 SOP 该怎么做',
    '华东片区中转场积压导致干线延误加剧，请给出处置建议并说明责任划分与时效口径边界以及升级路径',
    '华南区域干线异常',
    '转运时效延误',
    '退款流程卡在财务审核',
    '',
    '   ',
    '完全无关的一句话',
    '时效',
    '华南区域转运中心时效延误',
    '🙂' * 41,
]

# 记忆与配置场景的取值：None、空串、空白、正常场景名（带两侧空白）。
SCENE_LAST_SCENES = [None, '', 'timeliness-analysis', '  refund-analysis  ']
SCENE_DEFAULT_SCENES = [None, 'timeliness-analysis', '\tother-scene\n']

# Profile 语料：正常、缺字段、非对象、字段非数组、null。
SCENE_PROFILES = [
    {'profile_name': 'timeliness-analysis', 'intent_rules': SCENE_RULE_SETS[0]},
    {'profile_name': 'timeliness-analysis'},
    {'intent_rules': {'rule_id': 'rule_a'}},
    {'intent_rules': []},
    'timeliness-analysis',
    None,
    42,
    [],
]

# 四个场景解析函数的调用方式：与 ts_driver.mjs 的 SCENE_CALLS 一一对应。
SCENE_CALLS = {
    'normalizeIntentRules': lambda item: normalize_intent_rules(item.get('rules')),
    'matchIntent': lambda item: {'candidate': match_intent(item.get('task'), item.get('rules'))},
    'resolveScene': lambda item: resolve_scene({
        'task': item.get('task'),
        'rules': item.get('rules'),
        'lastScene': item.get('lastScene'),
        'defaultScene': item.get('defaultScene'),
    }),
    'intentRulesOf': lambda item: {'rules': intent_rules_of(item.get('profile'))},
}


def scene_corpus():
    """
    组装场景解析的差分语料。

    【为什么按规则集展开】
    规则集是「归一化」的唯一输入，也是「匹配」与「解析」的共同输入。按规则集做外层循环，
    任何一条规则集上的口径分叉都会在三个函数上同时暴露出来，而不是只红一条。
    """
    items = []
    for rules in SCENE_RULE_SETS:
        items.append({'fn': 'normalizeIntentRules', 'rules': rules})
        for task in SCENE_TASKS:
            items.append({'fn': 'matchIntent', 'task': task, 'rules': rules})
            for last_scene in SCENE_LAST_SCENES:
                for default_scene in SCENE_DEFAULT_SCENES:
                    items.append({
                        'fn': 'resolveScene',
                        'task': task,
                        'rules': rules,
                        'lastScene': last_scene,
                        'defaultScene': default_scene,
                    })
    for profile in SCENE_PROFILES:
        items.append({'fn': 'intentRulesOf', 'profile': profile})
    return items


def scene_counts(items):
    """按函数名统计语料条数，用来证明四条路径都真的被覆盖到。"""
    counts = {}
    for item in items:
        name = str(item.get('fn'))
        counts[name] = counts.get(name, 0) + 1
    return counts


def render_scene_error(error):
    """
    把一次抛错渲染成两侧可比对的形状。

    错误文案也是契约：只比「都抛错了」会漏掉「两种语言各自编一句提示」这种漂移，
    而调用方恰恰要拿这句话去回问用户。
    """
    scenes = getattr(error, 'availableScenes', None)
    return {
        'error': {
            'name': getattr(error, 'name', type(error).__name__),
            'message': str(error),
            'code': getattr(error, 'code', None),
            'availableScenes': list(scenes) if isinstance(scenes, list) else [],
        },
    }


def compare_scenes(items, work_dir):
    """
    比对场景解析四个函数在一整批语料上的输出（规范化文本与摘要）。

    成功与抛错都参与比对：抛错时比 name、message、code 与 availableScenes。
    返回 (通过数, 失败明细, 统计)——统计里的 thrown 用来证明错误文案确实被比过，
    而不是整批语料都没走到抛错分支。
    """
    cases_path = os.path.join(work_dir, 'scenes.json')
    _write_json(cases_path, items)
    payload = _run_ts_driver({'mode': 'scene', 'casesPath': cases_path}, work_dir)
    ts_results = payload.get('results') if isinstance(payload.get('results'), list) else []
    if len(ts_results) != len(items):
        sys.stderr.write('[环境问题] TS 侧场景解析结果数不符。\n')
        sys.exit(2)

    passed = 0
    thrown = 0
    failures = []
    for index, item in enumerate(items):
        call = SCENE_CALLS.get(item.get('fn'))
        try:
            ours = _render(call(item))
        except Exception as error:  # noqa: BLE001 - 抛错本身就是被比对的输出
            thrown += 1
            ours = _render(render_scene_error(error))
        theirs = ts_results[index]
        if ours['canonical'] == theirs.get('canonical') and ours['digest'] == theirs.get('digest'):
            passed += 1
            continue
        failures.append({
            'label': '场景解析 ' + str(item.get('fn')),
            'index': index,
            'input': item,
            'canonical_py': ours['canonical'],
            'canonical_ts': theirs.get('canonical'),
        })
    return passed, failures, {'total': len(items), 'thrown': thrown}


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

        items_e = scene_corpus()
        counts_e = scene_counts(items_e)
        sys.stdout.write('\n[E] 场景解析语料（归一化、纯匹配、带记忆解析、Profile 取规则）\n')
        sys.stdout.write(
            '      语料组成：' +
            '、'.join(name + ' ' + str(count) for name, count in sorted(counts_e.items())) +
            '（' + str(len(SCENE_RULE_SETS)) + ' 组规则集 × ' + str(len(SCENE_TASKS)) +
            ' 条任务 × ' + str(len(SCENE_LAST_SCENES)) + ' 种记忆 × ' +
            str(len(SCENE_DEFAULT_SCENES)) + ' 种默认场景）\n'
        )
        passed_e, failures_e, stats_e = compare_scenes(items_e, work_dir)
        sys.stdout.write(
            '      共 ' + str(stats_e['total']) + ' 条，逐字节相同 ' + str(passed_e) +
            ' 条，不同 ' + str(len(failures_e)) + ' 条；其中走到抛错分支 ' +
            str(stats_e['thrown']) + ' 条（错误类型、错误码与错误文案同样逐字节比对）\n'
        )
        total_failures.extend(failures_e)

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
            str(len(items_d)) + ' 条、场景解析 ' + str(len(items_e)) +
            ' 条，规范化 JSON 逐字节相同。\n'
        )
        return 0
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))

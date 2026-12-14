#!/usr/bin/env python3
"""
契约用例 harness（Python 侧）：把 sdk/spec/cases 下的用例真正跑起来。

【为什么必须按 target 分派，而不是按 group 名】
group 是「用例主题」，target 是「被测函数」。两者将来会分叉：例如新增一组测
load_skill_bodies 的用例，主题可能仍归在 prompt-assembly 下。靠 group 名推断的
harness 会在那天静默跑错函数，而错跑出来的结果往往还是「通过」的——比直接报错
难查得多。因此本脚本只认每组顶层的 target 字段，组级 target 可被用例级覆盖。

【expect 是子集断言】
expect 里出现的每个字段都必须与实现输出深度相等；未出现的字段不参与比较。
数组按长度与顺序逐项比较；对象逐键比较，实现多出来的键不参与判定。

【空 expect 必须被拒绝】
子集语义下空 expect 永远匹配，一条空 expect 的用例会恒 PASS，看起来是绿的，
实际什么都没验证。因此这里硬性拒绝（退出码 2），与 TS 侧同构。

【expect.error 有两种含义】
账本记录本身就有顶层 error 字段，因此「含 error 即抛错」只对两种形态成立：
error 带 messageIncludes，或 expect 只有 error 一个键且 error.type 是错误类型名。
其余情况（error 为 null、或带 code、kind、message 的业务对象）按普通字段比对。
期望抛错时 error.code 写了就逐字相等（错误码是跨包识别依据，不靠 isinstance）。

【两处 harness 专有断言】
  - systemPromptContainsInOrder：若干子串按给定顺序出现在 systemPrompt 里。
  - mergeToolArguments 的 warnings：函数本身只返回 args，告警写进调用方给的
    ctx 的 warnings 数组。harness 负责准备数组并把它读出来参与比对。

用法：
  python sdk/cep-sdk-py/scripts/run_cases.py                跑全部用例
  python sdk/cep-sdk-py/scripts/run_cases.py --group allowlist   只跑某组

退出码：全过 0；有失败 1；用法或契约文件本身有问题 2。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import json
import os
import sys
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PACKAGE_ROOT = os.path.dirname(SCRIPT_DIR)
# 目录收进 sdk/py 之后多了一层：脚本在 sdk/cep-sdk-py/scripts，仓库根要退三级。
REPO_ROOT = os.path.dirname(os.path.dirname(PACKAGE_ROOT))
CASES_DIR = os.path.join(REPO_ROOT, 'sdk', 'spec', 'cases')

# 允许以源码目录直接运行（不要求先 pip install）。
if PACKAGE_ROOT not in sys.path:
    sys.path.insert(0, PACKAGE_ROOT)

from cep_sdk_py.adapter_helpers import extract_tool_result_text, is_tool_allowed, tool_argument_view  # noqa: E402
from cep_sdk_py.arguments import filter_arguments, merge_tool_arguments, strip_declarative_keys  # noqa: E402
from cep_sdk_py.errors import is_plain_object  # noqa: E402
from cep_sdk_py.ledger import build_ledger_record  # noqa: E402
from cep_sdk_py.mount_planner import build_allowlist, build_mount_plan  # noqa: E402
from cep_sdk_py.profile_client import validate_profile  # noqa: E402
from cep_sdk_py.scene import (  # noqa: E402
    intent_rules_of,
    match_intent,
    normalize_intent_rules,
    resolve_scene,
)


def _dispatch_build_mount_plan(payload, base_profile):
    profile = merge_profile(base_profile, payload)
    options = payload.get('options')
    return build_mount_plan(profile, options if options is not None else {})


def _dispatch_merge_tool_arguments(payload, base_profile):
    del base_profile
    context = dict(payload['ctx']) if is_plain_object(payload.get('ctx')) else {}
    context['warnings'] = []
    args = merge_tool_arguments(payload.get('tool'), payload.get('callArgs'), context)
    return {'args': args, 'warnings': context['warnings']}


def _dispatch_filter_arguments(payload, base_profile):
    del base_profile
    return filter_arguments(payload.get('inputSchema'), payload.get('constraints'))


def _dispatch_strip_declarative_keys(payload, base_profile):
    del base_profile
    return strip_declarative_keys(payload.get('constraints'))


def _dispatch_build_allowlist(payload, base_profile):
    del base_profile
    return {'allowedTools': build_allowlist(payload.get('plan'))}


def _dispatch_build_ledger_record(payload, base_profile):
    del base_profile
    return build_ledger_record(payload)


def _dispatch_validate_profile(payload, base_profile):
    del base_profile
    scene = payload.get('scene')
    validate_profile(payload.get('profile'), 'timeliness-analysis' if scene is None else scene)
    return {'ok': True}


def _dispatch_is_tool_allowed(payload, base_profile):
    del base_profile
    return is_tool_allowed(payload.get('plan'), payload.get('toolName'))


def _dispatch_tool_argument_view(payload, base_profile):
    del base_profile
    return tool_argument_view(payload.get('plan'), payload.get('toolName'))


def _dispatch_extract_tool_result_text(payload, base_profile):
    """取文本的分派包成 {text}：这样 expect 能直接写「取到的是哪段文本」。"""
    del base_profile
    return {'text': extract_tool_result_text(payload.get('value'))}


def _dispatch_normalize_intent_rules(payload, base_profile):
    del base_profile
    return normalize_intent_rules(payload.get('rules'))


def _dispatch_match_intent(payload, base_profile):
    """零命中时 match_intent 返回 None，包成 {candidate: None} 才能用子集断言表达空。"""
    del base_profile
    return {'candidate': match_intent(payload.get('task'), payload.get('rules'))}


def _dispatch_resolve_scene(payload, base_profile):
    del base_profile
    return resolve_scene({
        'task': payload.get('task'),
        'rules': payload.get('rules'),
        'lastScene': payload.get('lastScene'),
        'defaultScene': payload.get('defaultScene'),
    })


def _dispatch_intent_rules_of(payload, base_profile):
    del base_profile
    return {'rules': intent_rules_of(payload.get('profile'))}


# target 到调用方式的映射。每个分派器接收 (input, baseProfile) 并返回实现输出。
TARGETS = {
    'buildMountPlan': _dispatch_build_mount_plan,
    'mergeToolArguments': _dispatch_merge_tool_arguments,
    'filterArguments': _dispatch_filter_arguments,
    'stripDeclarativeKeys': _dispatch_strip_declarative_keys,
    'buildAllowlist': _dispatch_build_allowlist,
    'buildLedgerRecord': _dispatch_build_ledger_record,
    'validateProfile': _dispatch_validate_profile,
    'isToolAllowed': _dispatch_is_tool_allowed,
    'toolArgumentView': _dispatch_tool_argument_view,
    'extractToolResultText': _dispatch_extract_tool_result_text,
    # 场景解析：四个函数共用一个用例文件，同样靠用例级 target 分派。
    'normalizeIntentRules': _dispatch_normalize_intent_rules,
    'matchIntent': _dispatch_match_intent,
    'resolveScene': _dispatch_resolve_scene,
    'intentRulesOf': _dispatch_intent_rules_of,
}


def print_usage():
    """打印用法。"""
    sys.stdout.write(
        '用法：python sdk/cep-sdk-py/scripts/run_cases.py [--group <组名>]\n'
        '  --group <组名>  只跑某一组（组名取用例文件顶层的 group 字段，或文件名不带扩展名）\n'
    )


def parse_args(argv):
    """解析命令行参数，返回 {group, help}。"""
    options = {'group': None, 'help': False}
    index = 0
    while index < len(argv):
        item = argv[index]
        if item in ('--help', '-h'):
            options['help'] = True
            index += 1
            continue
        if item == '--group':
            value = argv[index + 1] if index + 1 < len(argv) else None
            if value is None or value.startswith('--'):
                sys.stderr.write('[用法错误] --group 后面必须跟一个组名。\n')
                sys.exit(2)
            options['group'] = value
            index += 2
            continue
        sys.stderr.write('[用法错误] 不认识的参数：' + item + '\n')
        sys.exit(2)
    return options


def merge_profile(base_profile, payload):
    """
    顶层浅合并：baseProfile 与 input.profile（或 input.profileDelta）按顶层键合并。

    同名字段整体替换，数组不递归合并。两种写法都要认：历史原因导致用例文件里
    两种键并存。
    """
    base = base_profile if is_plain_object(base_profile) else {}
    delta = None
    if is_plain_object(payload.get('profile')):
        delta = payload['profile']
    elif is_plain_object(payload.get('profileDelta')):
        delta = payload['profileDelta']
    if delta is None:
        return base
    merged = dict(base)
    merged.update(delta)
    return merged


def describe_type(value):
    """渲染一个值的类型说明。"""
    if value is None:
        return 'null'
    if isinstance(value, list):
        return '数组'
    if isinstance(value, dict):
        return '对象'
    if isinstance(value, bool):
        return 'boolean'
    if isinstance(value, str):
        return 'string'
    if isinstance(value, (int, float)):
        return 'number'
    return type(value).__name__


def compare_subset(expected, actual, path, diffs):
    """逐字段比较 expect（子集语义），把差异收集成可读列表。"""
    if isinstance(expected, list):
        if not isinstance(actual, list):
            diffs.append(path + '：期望数组，实际是 ' + describe_type(actual))
            return
        if len(expected) != len(actual):
            diffs.append(
                path + '：期望数组长度 ' + str(len(expected)) + '，实际 ' + str(len(actual)) +
                '（实际值：' + _short_json(actual) + '）'
            )
            return
        for index, item in enumerate(expected):
            compare_subset(item, actual[index], path + '[' + str(index) + ']', diffs)
        return

    if is_plain_object(expected):
        if not is_plain_object(actual):
            diffs.append(path + '：期望对象，实际是 ' + describe_type(actual))
            return
        for key in expected:
            if key not in actual:
                diffs.append(path + '.' + key + '：缺少该字段（期望 ' + _short_json(expected[key]) + '）')
                continue
            compare_subset(expected[key], actual[key], path + '.' + key, diffs)
        return

    if expected == actual and type(expected) is type(actual):
        return
    if expected == actual and not isinstance(expected, bool) and not isinstance(actual, bool):
        # 数字的 1 与 1.0 在 JSON 语义里等价，子集比对按值相等即可。
        return
    if isinstance(expected, float) and isinstance(actual, float):
        if expected != expected and actual != actual:
            return
    diffs.append(path + '：期望 ' + _short_json(expected) + '，实际 ' + _short_json(actual))


def _short_json(value):
    """把值渲染成一行短文本，用于差异信息。"""
    try:
        return json.dumps(value, ensure_ascii=False, separators=(',', ':'))
    except (TypeError, ValueError):
        return str(value)


def compare_error(expected_error, error, diffs):
    """按 expect.error 的语义比对一次抛错。"""
    name = type(error).__name__
    declared = getattr(error, 'name', None)
    if isinstance(declared, str) and declared != '':
        name = declared
    expected_type = expected_error.get('type')
    if isinstance(expected_type, str) and name != expected_type:
        diffs.append('error.type：期望 ' + expected_type + '，实际 ' + name + '（' + str(error) + '）')
    # 错误码是跨包识别的依据（不靠 isinstance）：expect 写了 code 就必须逐字相等。
    # 只有写了才比，既有用例不受影响。
    expected_code = expected_error.get('code')
    if isinstance(expected_code, str):
        code = getattr(error, 'code', None)
        if code != expected_code:
            diffs.append('error.code：期望 ' + _short_json(expected_code) + '，实际 ' + _short_json(code))
    message = str(error)
    includes = expected_error.get('messageIncludes')
    if isinstance(includes, list):
        for fragment in includes:
            if not isinstance(fragment, str):
                continue
            if fragment not in message:
                diffs.append('error.message：缺少片段 ' + _short_json(fragment) + '（实际信息：' + message + '）')


def expects_thrown_error(expect_value):
    """
    判定一次 expect 是「期望抛错」还是「记录里的 error 字段」。

    契约原文是「expect 若含 error 键，表示期望抛错」。这句话与账本用例直接冲突：
    账本记录的顶层就有一个 error 字段（success 时为 null，degraded 时为对象）。
    只按「有没有 error 键」判定，会把每一条成功的账本用例都判成「期望抛错」。

    因此这里用两个可观察特征区分，两者都不改用例语义：
      1. 期望抛错一定带 messageIncludes；
      2. 或者 expect 只有 error 一个键、且 error.type 是错误类型名。
    """
    if 'error' not in expect_value:
        return False
    expected = expect_value['error']
    if is_plain_object(expected) is False:
        return False
    if isinstance(expected.get('messageIncludes'), list):
        return True
    return len(expect_value) == 1 and isinstance(expected.get('type'), str)


def resolve_target(group, test_case):
    """解析一条用例实际要测的函数：用例级 target 优先，其次组级 target。"""
    declared = test_case.get('target')
    if not isinstance(declared, str) or declared == '':
        return group['target']
    if declared not in TARGETS:
        sys.stderr.write(
            '[契约文件错误] ' + group['file'] + ' 的用例 ' + str(test_case.get('id')) +
            ' 指定了未知 target ' + _short_json(declared) + '。已支持：' + '、'.join(TARGETS.keys()) + '\n'
        )
        sys.exit(2)
    return declared


def run_case(target, test_case, base_profile):
    """执行一条用例并返回差异列表（空列表表示通过）。"""
    dispatcher = TARGETS[target]
    payload = test_case.get('input') if is_plain_object(test_case.get('input')) else {}
    expect_value = test_case.get('expect') if is_plain_object(test_case.get('expect')) else {}

    output = None
    thrown = None
    try:
        output = dispatcher(payload, base_profile)
    except Exception as error:  # noqa: BLE001 - 用例本身就包含期望抛错的情形
        thrown = error

    diffs = []
    if expects_thrown_error(expect_value):
        if thrown is None:
            diffs.append('error：期望抛错，但实现正常返回（实际输出：' + _short_json(output) + '）')
        else:
            compare_error(expect_value['error'], thrown, diffs)
        return {'diffs': diffs, 'output': output}

    if thrown is not None:
        diffs.append('未期望抛错，但实现抛出了 ' + type(thrown).__name__ + '：' + str(thrown))
        return {'diffs': diffs, 'output': None}

    if is_plain_object(output) is False:
        diffs.append('实现输出不是对象（实际是 ' + describe_type(output) + '），无法按字段比对')
        return {'diffs': diffs, 'output': output}

    for key in expect_value:
        if key == 'systemPromptContainsInOrder':
            continue
        if key not in output:
            diffs.append(key + '：实现输出里没有这个字段（实际输出字段：' + '、'.join(output.keys()) + '）')
            continue
        compare_subset(expect_value[key], output[key], key, diffs)

    ordered = expect_value.get('systemPromptContainsInOrder')
    if isinstance(ordered, list):
        prompt = output.get('systemPrompt') if isinstance(output.get('systemPrompt'), str) else ''
        cursor = 0
        for fragment in ordered:
            if not isinstance(fragment, str):
                continue
            found = prompt.find(fragment, cursor)
            if found < 0:
                diffs.append(
                    'systemPromptContainsInOrder：子串 ' + _short_json(fragment) + ' 没有按顺序出现在 systemPrompt 里'
                )
                break
            cursor = found + len(fragment)

    return {'diffs': diffs, 'output': output}


def load_groups():
    """读全部用例文件，返回用例组列表。"""
    names = sorted(name for name in os.listdir(CASES_DIR) if name.endswith('.json'))
    groups = []
    for file_name in names:
        path = os.path.join(CASES_DIR, file_name)
        with open(path, 'r', encoding='utf-8') as handle:
            raw = handle.read()
        try:
            parsed = json.loads(raw)
        except ValueError as cause:
            sys.stderr.write('[契约文件错误] ' + file_name + ' 不是合法 JSON：' + str(cause) + '\n')
            sys.exit(2)
        if is_plain_object(parsed) is False or not isinstance(parsed.get('cases'), list):
            sys.stderr.write('[契约文件错误] ' + file_name + ' 缺少 cases 数组。\n')
            sys.exit(2)
        target = parsed.get('target') if isinstance(parsed.get('target'), str) else ''
        if target not in TARGETS:
            sys.stderr.write(
                '[契约文件错误] ' + file_name + ' 的 target 是 ' + _short_json(parsed.get('target')) +
                '，本 harness 不认识。已支持：' + '、'.join(TARGETS.keys()) +
                '。请按靶函数补齐分派，不要退回按 group 名推断。\n'
            )
            sys.exit(2)
        for item in parsed['cases']:
            if is_plain_object(item) is False:
                sys.stderr.write('[契约文件错误] ' + file_name + ' 里有非对象的用例条目。\n')
                sys.exit(2)
            case_id = item.get('id') if isinstance(item.get('id'), str) else '(缺 id)'
            if is_plain_object(item.get('expect')) is False:
                sys.stderr.write('[契约文件错误] ' + file_name + ' 的用例 ' + case_id + ' 缺少 expect 对象。\n')
                sys.exit(2)
            if len(item['expect']) == 0:
                sys.stderr.write(
                    '[契约文件错误] ' + file_name + ' 的用例 ' + case_id +
                    ' 的 expect 是空对象。空 expect 在子集比对下永远通过，' +
                    '等于一条什么都没验证的用例。请写出至少一个待断言的键，或删掉这条用例。\n'
                )
                sys.exit(2)

        groups.append({
            'file': file_name,
            'group': parsed.get('group') if isinstance(parsed.get('group'), str) else file_name[:-5],
            'target': target,
            'baseProfile': parsed.get('baseProfile') if is_plain_object(parsed.get('baseProfile')) else {},
            'cases': parsed['cases'],
        })
    return groups


def main(argv):
    """主流程。"""
    options = parse_args(argv)
    if options['help']:
        print_usage()
        return 0

    all_groups = load_groups()
    known = set()
    for group in all_groups:
        known.add(group['group'])
        known.add(group['file'][:-5])
    if options['group'] is not None and options['group'] not in known:
        sys.stderr.write(
            '[用法错误] 没有名为 ' + _short_json(options['group']) + ' 的用例组。可用的组：' +
            '、'.join(group['group'] for group in all_groups) + '\n'
        )
        return 2

    selected = [
        group for group in all_groups
        if options['group'] is None or group['group'] == options['group'] or group['file'][:-5] == options['group']
    ]
    started_at = time.time()
    passed = 0
    failed = 0
    failures = []
    group_stats = []

    total_cases = sum(len(group['cases']) for group in selected)
    sys.stdout.write('契约用例：' + str(len(selected)) + ' 组，共 ' + str(total_cases) + ' 条\n')

    for group in selected:
        group_passed = 0
        group_failed = 0
        for test_case in group['cases']:
            case_id = test_case.get('id') if isinstance(test_case.get('id'), str) else '(缺少 id)'
            result = run_case(resolve_target(group, test_case), test_case, group['baseProfile'])
            if len(result['diffs']) == 0:
                passed += 1
                group_passed += 1
                sys.stdout.write('PASS  ' + group['group'] + '/' + case_id + '\n')
            else:
                failed += 1
                group_failed += 1
                failures.append({'group': group['group'], 'id': case_id, 'diffs': result['diffs']})
                sys.stdout.write('FAIL  ' + group['group'] + '/' + case_id + '\n')
        group_stats.append({
            'group': group['group'],
            'target': group['target'],
            'passed': group_passed,
            'failed': group_failed,
        })

    if len(failures) > 0:
        sys.stdout.write('\n失败明细：\n')
        for failure in failures:
            sys.stdout.write('  ✗ ' + failure['group'] + '/' + failure['id'] + '\n')
            for diff in failure['diffs']:
                sys.stdout.write('      - ' + diff + '\n')

    elapsed = int((time.time() - started_at) * 1000)
    sys.stdout.write('\n分组汇总：\n')
    for stat in group_stats:
        sys.stdout.write(
            '  ' + stat['group'] + '（target ' + stat['target'] + '）：通过 ' + str(stat['passed']) +
            '，失败 ' + str(stat['failed']) + '\n'
        )
    sys.stdout.write(
        '\n总计：通过 ' + str(passed) + '，失败 ' + str(failed) + '，耗时 ' + str(elapsed) + ' ms\n'
    )

    return 1 if failed > 0 else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))

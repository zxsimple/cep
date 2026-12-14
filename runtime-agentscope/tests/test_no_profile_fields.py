"""
中立性守卫（test_no_profile_fields）：适配器里不许出现 Profile 的字段名。

【为什么把 grep 写成测试】
这个断言就是 S2 的验收点：如果第三个宿主的适配器里出现 stable_sections、channel_config
这类名字，说明中间表示没中立——宿主还在读 Profile 的结构，换语言、换宿主就要重写一遍。
人工 grep 会漏、会忘记跑，写成测试才会在 CI 里红。

【两类分开数】
  结构字段：Profile 文档形状的字段名，一律 0。它们应当在编译期就被消费掉。
  实体读取：profile 文档上的具体读取，只允许账本那一处（中间表示没有携带每个工具的
  constraints 与 authz，已在 README 与 ledger.py 里说明）。
"""

import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
PACKAGE_DIR = os.path.join(os.path.dirname(HERE), 'runtime_agentscope')

# Profile 文档形状的字段名：适配器里一个都不许出现。
STRUCTURAL_FIELDS = (
    'stable_sections',
    'channel_config',
    'spec_hash',
    'profile_name',
    'intent_rules',
    'schema_version',
    'providers',
    'turn_template',
    'fail_closed',
    'root_hint',
)

# 允许出现的实体读取（文件名 → 读取的键）。
ALLOWED_DOCUMENT_READS = {'ledger.py': ('tools',)}


def source_files():
    """包内全部 Python 源文件。"""
    found = []
    for name in sorted(os.listdir(PACKAGE_DIR)):
        if name.endswith('.py'):
            found.append(os.path.join(PACKAGE_DIR, name))
    return found


def read(path):
    """读一份源文件。"""
    with open(path, 'r', encoding='utf-8') as handle:
        return handle.read()


def test_no_structural_profile_field_anywhere():
    """结构字段一律不出现：出现即说明宿主还在解释 Profile 的形状。"""
    offenders = []
    for path in source_files():
        text = read(path)
        for field in STRUCTURAL_FIELDS:
            # 词边界：decisions.mount 里的 merged_providers 是账本字段，不是 Profile 字段，
            # 不能被下划线连读误判。
            for match in re.finditer(r'\b' + field + r'\b', text):
                line = text[:match.start()].count('\n') + 1
                offenders.append(os.path.basename(path) + ':' + str(line) + ' ' + field)
    assert offenders == [], '适配器里出现了 Profile 结构字段名：' + '；'.join(offenders)


def test_profile_document_reads_are_limited_to_the_ledger_gap():
    """profile 文档上的具体读取只允许账本那一处，且键名必须与登记一致。"""
    pattern = re.compile(r'profile\.get\(\s*[\'"]([A-Za-z_]+)[\'"]')
    actual = {}
    for path in source_files():
        found = pattern.findall(read(path))
        if found:
            actual[os.path.basename(path)] = tuple(sorted(found))
    assert actual == ALLOWED_DOCUMENT_READS, (
        'profile 文档读取与登记不符：' + str(actual) + '。新增读取前请先判断它是否应当进中间表示。'
    )


def test_adapter_does_not_reach_into_mcp_server_scripts():
    """路径必须从自身位置推导，不许写死本机绝对路径。"""
    offenders = []
    for path in source_files():
        text = read(path)
        if '/Users/' in text:
            offenders.append(os.path.basename(path))
    assert offenders == [], '适配器里出现了写死的用户目录：' + '；'.join(offenders)


def test_code_files_carry_no_backticks():
    """代码文件禁止反引号（全角标点与中文注释的约定里，反引号只是 Markdown 标记）。"""
    offenders = []
    for path in source_files():
        if '\u0060' in read(path):
            offenders.append(os.path.basename(path))
    assert offenders == []

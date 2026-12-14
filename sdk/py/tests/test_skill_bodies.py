"""
Skill 正文装载的 IO 测试：frontmatter 剥离、缺失文件不抛错但必须告警。

缺一份 Skill 只该少一段行为指引，不该让整个场景起不来；但静默跳过的表现是
「配置里明明写了，模型却不知道」，人只会去怀疑模型。
"""

from cep_sdk_py.skill_bodies import load_skill_bodies, parse_frontmatter, strip_frontmatter


def test_strip_frontmatter_variants(tmp_path):
    """三种形态：正常闭合、CRLF、没有闭合分隔线（整份按正文处理）。"""
    assert strip_frontmatter('---\nname: demo\n---\n正文第一行\n') == '正文第一行'
    assert strip_frontmatter('---\r\nname: demo\r\n---\r\n正文\r\n') == '正文'
    assert strip_frontmatter('---\nname: demo\n正文') == '---\nname: demo\n正文'
    assert strip_frontmatter('\ufeff无 frontmatter') == '无 frontmatter'
    assert strip_frontmatter('') == ''
    assert strip_frontmatter(None) == ''


def test_parse_frontmatter_uses_yaml():
    """元数据解析供适配器做索引：读得懂就给字典，读不懂给空字典。"""
    assert parse_frontmatter('---\nname: demo\nversion: 2\n---\n正文') == {'name': 'demo', 'version': 2}
    assert parse_frontmatter('没有 frontmatter') == {}
    assert parse_frontmatter('---\nname: [未闭合\n---\n正文') == {}


def test_load_skill_bodies_reads_and_reports(tmp_path):
    """正文按路径读出来并去掉 frontmatter；缺失文件记 missing 并告警。"""
    good = tmp_path / 'SKILL.md'
    good.write_text('---\nname: demo\n---\n方法论正文\n', encoding='utf-8')
    missing = tmp_path / 'not-exist.md'

    logger_warnings = []
    result = load_skill_bodies({
        'skills': [
            {'name': 'demo', 'path': str(good), 'providerKey': 'openviking'},
            {'name': 'gone', 'path': str(missing), 'providerKey': 'openviking'},
            {'name': 'no-path', 'path': '', 'providerKey': ''},
        ],
    }, {'logger': {'warn': logger_warnings.append}})

    bodies = result['bodies']
    assert bodies[0]['content'] == '方法论正文'
    assert bodies[0]['missing'] is False
    assert bodies[1]['missing'] is True
    assert bodies[1]['content'] == ''
    assert bodies[2]['missing'] is True
    assert len(result['warnings']) == 2
    assert '没有声明文件路径' in result['warnings'][1]
    assert len(logger_warnings) == 1


def test_load_skill_bodies_reports_empty_body(tmp_path):
    """只写了 frontmatter 的文件正文为空：注入空内容不会改变模型行为，必须告警。"""
    only_frontmatter = tmp_path / 'SKILL.md'
    only_frontmatter.write_text('---\nname: demo\n---\n', encoding='utf-8')
    result = load_skill_bodies({'skills': [{'name': 'demo', 'path': str(only_frontmatter), 'providerKey': 'x'}]})
    assert result['bodies'][0]['content'] == ''
    assert result['bodies'][0]['missing'] is False
    assert any('正文为空' in text for text in result['warnings'])


def test_load_skill_bodies_tolerates_non_list_plan():
    """计划形态不对时返回空结果，而不是抛错：自检与装载都不能成为故障源。"""
    assert load_skill_bodies(None) == {'bodies': [], 'warnings': []}
    assert load_skill_bodies({'skills': 'nope'}) == {'bodies': [], 'warnings': []}

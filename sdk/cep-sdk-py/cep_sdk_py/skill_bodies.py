"""
Skill 正文装载（skill-bodies）：把 MountPlan.skills 指向的文件读成可注入的正文。

【为什么这一步不进 build_mount_plan】
DECISIONS D1 裁决 Skill 正文必须注入 systemPrompt，但 build_mount_plan 是纯函数，
不能读盘。因此接入计划只带 name、path、providerKey，读正文由本函数完成，
两个宿主适配器都调它。这样注入行为由 SDK 统一，而不是各写一遍。

【为什么去 frontmatter】
SKILL.md 的 YAML frontmatter 是给宿主做元数据索引的，不是给模型看的正文。
原样注入会让模型把 name、description 当方法论的一部分读，浪费上下文且容易误读。

【为什么文件缺失不抛错】
缺一份 Skill 只是少一段行为指引，不应该让整个场景起不来；但必须报告出来，
由适配器播报——静默跳过的表现是「配置里明明写了，模型却不知道」，人只会去怀疑模型。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

from .errors import is_plain_object

# 字节顺序标记：有些编辑器会在文件头写进去，原样读取会让首行判定失败。
_BOM = '\ufeff'


def strip_frontmatter(text):
    """去掉 Markdown 文件开头的 YAML frontmatter，返回去首尾空白的正文。"""
    source = text.replace(_BOM, '', 1) if isinstance(text, str) else ''
    if not source.startswith('---\n') and not source.startswith('---\r\n'):
        return source.strip()
    lines = source.split('\n')
    for index in range(1, len(lines)):
        if lines[index].strip() == '---':
            return '\n'.join(lines[index + 1:]).strip()
    # 没有闭合分隔线：整份内容按正文处理，不吞掉文件。
    return source.strip()


def parse_frontmatter(text):
    """
    解析 frontmatter 成字典（供适配器做元数据索引，不参与正文注入）。

    依赖 pyyaml。解析失败时返回空字典：元数据读不懂不该让整份 Skill 不可用，
    正文那一部分仍然可以注入。
    """
    source = text.replace(_BOM, '', 1) if isinstance(text, str) else ''
    if not source.startswith('---'):
        return {}
    lines = source.split('\n')
    for index in range(1, len(lines)):
        if lines[index].strip() == '---':
            block = '\n'.join(lines[1:index])
            try:
                import yaml
            except ImportError:
                return {}
            try:
                parsed = yaml.safe_load(block)
            except yaml.YAMLError:
                return {}
            return parsed if is_plain_object(parsed) else {}
    return {}


def load_skill_bodies(plan, options=None):
    """
    装载接入计划里全部 Skill 的正文。

    返回 {bodies, warnings}：bodies 每项含 name、path、providerKey、content、missing。
    """
    settings = options if is_plain_object(options) else {}
    logger = settings.get('logger')
    skills = plan.get('skills') if is_plain_object(plan) else None
    if not isinstance(skills, list):
        skills = []
    bodies = []
    warnings = []

    for skill in skills:
        if is_plain_object(skill) is False:
            continue
        name = skill.get('name') if isinstance(skill.get('name'), str) else ''
        path = skill.get('path') if isinstance(skill.get('path'), str) else ''
        provider_key = skill.get('providerKey') if isinstance(skill.get('providerKey'), str) else ''
        if path == '':
            warnings.append('Skill ' + name + ' 没有声明文件路径，正文无法注入：这条能力在模型侧等于不存在。')
            bodies.append({'name': name, 'path': path, 'providerKey': provider_key, 'content': '', 'missing': True})
            continue
        content = ''
        missing = False
        try:
            with open(path, 'r', encoding='utf-8') as handle:
                content = strip_frontmatter(handle.read())
        except OSError as cause:
            missing = True
            warnings.append(
                'Skill ' + name + ' 的正文读取失败（' + path + '）：' + str(cause) + '。' +
                '宿主侧将缺少这段行为指引，请检查路径是否随代码一起发布。'
            )
            if is_plain_object(logger) and callable(logger.get('warn')):
                logger['warn']('Skill 正文读取失败：' + name + '（' + path + '）')
        if missing is False and content == '':
            warnings.append(
                'Skill ' + name + ' 的正文为空（' + path + '）：注入空内容不会改变模型行为，'
                '请检查文件是否只写了 frontmatter。'
            )
        bodies.append({
            'name': name,
            'path': path,
            'providerKey': provider_key,
            'content': content,
            'missing': missing,
        })

    return {'bodies': bodies, 'warnings': warnings}

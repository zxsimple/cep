"""
提示词组装（prompt-builder）：稳定段与工具段的唯一渲染口径。

【为什么单独成文件】
DECISIONS D7 判定 MountPlan 必须同时给出 systemPrompt（整段）与 stableSections
（分段）。两者如果由两处代码各拼一遍，迟早漂移，而漂移的表现是「同一份 Profile
在支持分段的宿主与只收整段的宿主上行为不同」——这种差异不会报错，只会让结论不同。
因此本文件是唯一渲染点：分段与整段由同一份数据、同一段代码产出。

【空内容段为什么整段跳过】
留一个空标题会让模型以为「这一段本来该有内容但丢了」，而实际是配置里就没写。
两种情况的处置完全不同，因此宁可让这段彻底不出现。

【无工具时为什么也必须出段】
空串会让模型以为工具说明丢了，从而用通用能力替代取数，产出一份看起来正常、
实际不可审计的结论。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

from .errors import is_plain_object

# 工具段标题：固定文本，契约的一部分。
TOOL_SECTION_TITLE = '## 可用工具与口径'

# 有工具时的引导语。
TOOL_LIST_INTRO = '只可使用下列工具；未列出的工具（含宿主自带的 Bash、Read、Write 等）对本场景一律不可用。'

# 没有任何工具时的回落说明：必须明确到「没有取数能力」，不能留空。
NO_TOOLS_TEXT = (
    '本场景未声明任何工具：没有任何取数能力可用。不得假设存在工具，'
    '也不得以通用能力替代取数；缺少数据时必须说明缺少取数通道。'
)

# 多口径清单的引导语。
MEASURE_LIST_INTRO = '本场景还固化了这些口径版本，按问题涉及的指标取用：'

# 取证要求：只由 require_source_uri 为 true 触发。
SOURCE_URI_REQUIREMENT = '回答用到的每个事实都必须带 source_uri，否则视为未取证。'

# 稳定段缺名时的回落名。
UNNAMED_SECTION = 'unnamed'

# 逐行渲染的单个口径常量键，顺序即契约顺序。
CONSTRAINT_LINE_KEYS = ('measure', 'definition_version', 'valid_from')

# 多口径清单里每项参与拼行的键，顺序即契约顺序。
MEASURE_ITEM_KEYS = ('measure', 'definition_version', 'valid_from')


def _text(value):
    """取字符串值，非字符串一律按空串（与 TS 侧的类型宽容口径一致）。"""
    return value if isinstance(value, str) else ''


def normalize_stable_sections(profile):
    """
    把 Profile.stable_sections 归一化成保留分段结构的数组。

    规则：非对象项跳过；正文去首尾空白后为空则整段跳过；段名为空回落 unnamed；
    source 为空串或缺失时不输出该键（schema 允许省略）。
    """
    sections = profile.get('stable_sections') if is_plain_object(profile) else None
    if not isinstance(sections, list):
        sections = []
    result = []
    for item in sections:
        if is_plain_object(item) is False:
            continue
        content = _text(item.get('content')).strip()
        if content == '':
            continue
        raw_name = _text(item.get('section')).strip()
        entry = {
            'section': raw_name if raw_name != '' else UNNAMED_SECTION,
            'content': content,
        }
        source = _text(item.get('source')).strip()
        if source != '':
            entry['source'] = source
        result.append(entry)
    return result


def render_stable_sections(sections, options=None):
    """
    渲染稳定段（段间空行，标题为两个井号加段名）。

    include_section_source 为 True 且该段有来源时，标题追加来源标注。
    缺省关闭：来源标注会污染提示词前缀，破坏宿主的前缀缓存命中。
    """
    items = sections if isinstance(sections, list) else []
    settings = options if is_plain_object(options) else {}
    include_source = settings.get('include_section_source') is True
    blocks = []
    for section in items:
        if is_plain_object(section) is False:
            continue
        name = _text(section.get('section')).strip()
        if name == '':
            name = UNNAMED_SECTION
        content = _text(section.get('content')).strip()
        if content == '':
            continue
        source = _text(section.get('source')).strip()
        if include_source and source != '':
            title = '## ' + name + '（来源 ' + source + '）'
        else:
            title = '## ' + name
        blocks.append(title + '\n' + content)
    return '\n\n'.join(blocks)


def render_measure_list(measures):
    """
    渲染多口径清单，只在多于一条时展开。

    单条时不展开，因为它已经由 measure 与 definition_version 行承载，
    展开会让同一口径在提示词里出现两遍。
    """
    items = measures if isinstance(measures, list) else []
    if len(items) <= 1:
        return []
    lines = []
    for measure in items:
        if is_plain_object(measure) is False:
            continue
        parts = []
        for key in MEASURE_ITEM_KEYS:
            value = _text(measure.get(key)).strip()
            if value != '':
                parts.append(value)
        if len(parts) > 0:
            lines.append('  - ' + ' / '.join(parts))
    return lines


def render_tool_block(tool):
    """
    渲染单个工具块。

    行序是契约的一部分：名称与说明、口径常量、多口径清单、取证要求、接入点。
    """
    item = tool if is_plain_object(tool) else {}
    name = _text(item.get('name')).strip()
    channel = _text(item.get('channel')).strip()
    description = _text(item.get('description')).strip()
    constraints = item.get('constraints')
    if is_plain_object(constraints) is False:
        constraints = {}

    lines = ['- ' + name + '（通道 ' + channel + '）：' + ('未提供说明' if description == '' else description)]

    for key in CONSTRAINT_LINE_KEYS:
        value = _text(constraints.get(key)).strip()
        if value != '':
            lines.append('  ' + key + '：' + value)

    measure_lines = render_measure_list(constraints.get('measures'))
    if len(measure_lines) > 0:
        lines.append('  ' + MEASURE_LIST_INTRO)
        lines.extend(measure_lines)

    if constraints.get('require_source_uri') is True:
        lines.append('  ' + SOURCE_URI_REQUIREMENT)

    server_name = _text(item.get('serverName')).strip()
    if channel == 'mcp' and server_name != '':
        lines.append('  接入点：' + server_name + '（MCP）')

    return '\n'.join(lines)


def render_tool_section(tools):
    """
    渲染工具段（标题加引导语加工具块，或整段回落为「没有取数能力」）。

    工具按传入顺序渲染，不排序：声明顺序是业务可读性的一部分，排序会打乱
    「先查指标、再查本体、最后检索知识库」的阅读顺序。
    """
    items = tools if isinstance(tools, list) else []
    if len(items) == 0:
        return TOOL_SECTION_TITLE + '\n' + NO_TOOLS_TEXT
    blocks = [render_tool_block(tool) for tool in items]
    return TOOL_SECTION_TITLE + '\n' + TOOL_LIST_INTRO + '\n\n' + '\n\n'.join(blocks)


def build_prompt(options):
    """拼出整段 systemPrompt 与分段结构（同一份数据、同一次渲染）。"""
    source = options if is_plain_object(options) else {}
    stable_sections = source.get('sections')
    if not isinstance(stable_sections, list):
        stable_sections = []
    settings = {'include_section_source': source.get('includeSectionSource') is True}
    stable_text = render_stable_sections(stable_sections, settings)
    tool_text = render_tool_section(source.get('tools'))
    system_prompt = tool_text if stable_text == '' else stable_text + '\n\n' + tool_text
    return {
        'systemPrompt': system_prompt,
        'stableSections': stable_sections,
        'stableText': stable_text,
        'toolText': tool_text,
    }

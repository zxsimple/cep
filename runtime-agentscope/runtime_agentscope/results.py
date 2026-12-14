"""
结果形态（results）：AgentScope 的工具结果不是字符串，取文本要按块遍历。

【为什么单独一个模块】
这是本宿主最容易踩的坑，也是 Claude SDK 上踩过一次的同一个坑：ToolChunk 的 content
是**块列表**，直接当字符串取会得到 0 长度——数据明明在，代码却认为没有，于是模型拿不到
证据。把「怎么从结果里取文本」收敛成一个函数，测试才有唯一的落点。

【两处形态】
  1. 直接调用（MCPTool 或 MCPClient.get_tool 拿到的函数）：返回 ToolChunk，文本在
     chunk.content 的每一项里，只取 type 为 text 的项；
  2. Agent 的一轮对话：工具结果落到 assistant 消息的 tool_result 块里，文本在块的
     output 里，同样是块列表，同样只取 type 为 text 的项。
两者嵌套深度不同，块形态一致，因此共用一个遍历函数。

【state 不可信】
实测 ToolChunk 的 is_last 为真时 state 仍是 running；block 里才是 success。因此判定
成败只看块类型，不看 state 字段。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import re

# 证据地址：形如 metric://sf/timeliness/transfer@v2.3 或 onto://.../nodes@v1.9#humen。
# 只认带协议的形态——这是 CEP 契约里 source_uri 的最小判据，不含协议的字符串不算证据。
SOURCE_URI_PATTERN = re.compile(r'[a-z][a-z0-9+.-]*://[^\s|\]\uff0c\u3001]+')


def _field(item, name):
    """读块上的一个字段，同时接受对象属性与字典键两种形态。"""
    if isinstance(item, dict):
        value = item.get(name)
        return value
    return getattr(item, name, None)


def text_of_blocks(blocks):
    """
    从一个块列表里取出全部文本，按原顺序拼接。

    参数: blocks 块列表（ToolChunk.content 或 tool_result 块的 output），也可能是 None。
    返回: 字符串；没有任何 text 块时为空串。
    """
    if not isinstance(blocks, (list, tuple)):
        return ''
    parts = []
    for item in blocks:
        if _field(item, 'type') != 'text':
            continue
        text = _field(item, 'text')
        if isinstance(text, str) and text != '':
            parts.append(text)
    return '\n'.join(parts)


def chunk_text(chunk):
    """取一次工具调用的最终文本（ToolChunk.content 是块列表）。"""
    if chunk is None:
        return ''
    return text_of_blocks(_field(chunk, 'content'))


def tool_result_text(block):
    """取 Agent 消息里 tool_result 块的文本（output 是块列表）。"""
    if block is None or _field(block, 'type') != 'tool_result':
        return ''
    return text_of_blocks(_field(block, 'output'))


def message_tool_results(message):
    """
    取一条消息里全部 tool_result 块的结果。

    返回 [{name, text, success}]：success 取块状态是否为 success，仅为留痕用。
    """
    content = _field(message, 'content')
    if not isinstance(content, (list, tuple)):
        return []
    found = []
    for block in content:
        if _field(block, 'type') != 'tool_result':
            continue
        state = _field(block, 'state')
        found.append({
            'name': _field(block, 'name') or '',
            'text': tool_result_text(block),
            'success': str(state) == 'success' or state == 'success',
        })
    return found


def extract_evidence(text):
    """
    从工具结果文本里提取证据地址（source_uri）。

    参数: text 工具结果文本。
    返回: 去重后的地址列表，保持出现顺序。

    为什么不让模型自己写地址：地址必须来自 Provider 的返回，模型复述一遍就等于
    「引用是模型生成的」，审计上无法与编造区分。
    """
    if not isinstance(text, str) or text == '':
        return []
    seen = []
    for match in SOURCE_URI_PATTERN.findall(text):
        if match not in seen:
            seen.append(match)
    return seen

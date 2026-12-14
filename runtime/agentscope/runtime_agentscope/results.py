"""
结果形态（results）：消息块上的落点与证据地址，取文本本身已经交给 SDK。

【为什么取文本不在这里了】
AgentScope 的 ToolChunk.content 是块列表，直接当字符串取会得到 0 长度——数据明明在，
代码却认为没有。这个坑 DSH、Claude、AgentScope 各踩过一次，说明它是「宿主无关的消费
逻辑」而不是本适配器的知识，已经收进 sdk.extract_tool_result_text。本文件只保留两件
AgentScope 自己的事：
  1. 消息结构：Agent 的一轮对话把工具结果落进 assistant 消息的 tool_result 块，块上有
     name 与 state，另两个宿主没有这一层，所以要在这里遍历；
  2. 证据地址：从结果文本里提取 source_uri，这是 CEP 的取证约定，不是宿主形状。

【state 不可信】
实测 ToolChunk 的 is_last 为真时 state 仍是 running；block 里才是 success。因此判定
成败只看块上的 state 字段，不拿它推断「有没有文本」——文本由 SDK 从块列表里取。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import re

import cep_sdk_py as sdk

# 证据地址：形如 metric://sf/timeliness/transfer@v2.3 或 onto://.../nodes@v1.9#humen。
# 只认带协议的形态——这是 CEP 契约里 source_uri 的最小判据，不含协议的字符串不算证据。
SOURCE_URI_PATTERN = re.compile(r'[a-z][a-z0-9+.-]*://[^\s|\]\uff0c\u3001]+')


def _meta(block, name):
    """读块上的元信息字段，同时接受对象属性与字典键两种形态。"""
    if isinstance(block, dict):
        return block.get(name)
    return getattr(block, name, None)


def message_tool_results(message):
    """
    取一条消息里全部 tool_result 块的结果。

    返回 [{name, text, success}]：text 由 SDK 从块的 output 或 content 里取（两者只是
    字段名不同，块列表形态一致），success 取块上的 state 字段，仅为留痕用。
    """
    content = _meta(message, 'content')
    if not isinstance(content, (list, tuple)):
        return []
    found = []
    for block in content:
        if _meta(block, 'type') != 'tool_result':
            continue
        state = _meta(block, 'state')
        found.append({
            'name': _meta(block, 'name') or '',
            'text': sdk.extract_tool_result_text(block),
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

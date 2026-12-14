"""
结果形态（test_results）：消息块里的工具结果与证据地址。

【为什么测这一层】
ToolChunk 与 tool_result 块的正文都是块数组，直接当字符串取会得到 0 长度——数据在、
代码以为不在，模型于是拿不到证据。这类坑不会报错，只会让回答变得「没来源」。
取文本本身已经收进 SDK（sdk.extract_tool_result_text），本文件钉住两件事：
  1. 本包不再自带取文本的实现（否则就是两套）；
  2. 消息结构这一层（块上的 name 与 state）仍然被正确遍历，且取到的正文非空。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import cep_sdk_py as sdk

import runtime_agentscope as rsa
import runtime_agentscope.results as results_module


class Block:
    """最小块替身：只要 type 与其余字段（属性形态，与 AgentScope 的 pydantic 块一致）。"""

    def __init__(self, type, **fields):
        self.type = type
        for key, value in fields.items():
            setattr(self, key, value)


EVIDENCE_TEXT = (
    '取数结果：返回 2 条证据\n'
    '1. [来源 metric://sf/timeliness/transfer@v2.3 | 版本 v2.3]\n'
    '2. [来源 onto://logistics/sc/region@v1.9#south | 版本 v1.9]\n'
)


def test_message_tool_results_reads_blocks_from_object_shape():
    """块是对象时正文非空：先把块列表当字符串取只会得到 0 长度，这正是要防的写法。"""
    message = Block('assistant', content=[
        Block('text', text='说明'),
        Block('tool_result', name='mcp__metric_platform__query_metric',
              output=[Block('text', text=EVIDENCE_TEXT)], state='success'),
    ])
    found = rsa.message_tool_results(message)
    assert len(found) == 1
    assert found[0]['text'] == EVIDENCE_TEXT
    assert len(found[0]['text']) > 0


def test_message_tool_results_reads_blocks_from_dict_shape():
    """块是字典时同一套口径：宿主可能回传字典形态的消息。"""
    message = {
        'content': [
            {'type': 'tool_result', 'name': 'a', 'state': 'success',
             'output': [{'type': 'text', 'text': '甲'},
                        {'type': 'text', 'text': '乙'}]},
            {'type': 'text', 'text': '不是工具结果'},
        ]
    }
    found = rsa.message_tool_results(message)
    assert [item['name'] for item in found] == ['a']
    assert found[0]['text'] == '甲\n乙'


def test_message_tool_results_keeps_state_flag():
    """success 只看块上的 state：ToolChunk 的 is_last 为真时 state 仍可能是 running。"""
    message = Block('assistant', content=[
        Block('tool_result', name='a', output=[Block('text', text='甲')], state='success'),
        Block('tool_result', name='b', output=[Block('text', text='乙')], state='error'),
    ])
    found = rsa.message_tool_results(message)
    assert [item['name'] for item in found] == ['a', 'b']
    assert [item['success'] for item in found] == [True, False]


def test_message_tool_results_ignores_non_tool_result_blocks():
    message = Block('assistant', content=[
        Block('text', text='说明'),
        Block('thinking', thinking='推理过程'),
        Block('tool_use', name='query_metric', input={}),
    ])
    assert rsa.message_tool_results(message) == []


def test_message_tool_results_tolerates_missing_or_odd_content():
    assert rsa.message_tool_results(None) == []
    assert rsa.message_tool_results(Block('assistant')) == []
    assert rsa.message_tool_results(Block('assistant', content='不是列表')) == []


def test_message_tool_results_returns_empty_text_for_non_text_blocks():
    """没有文本块时正文为空串而不是块结构：空是事实，伪造一段看起来像证据的串更糟。"""
    message = Block('assistant', content=[
        Block('tool_result', name='a', output=[Block('image', url='x')], state='success'),
    ])
    found = rsa.message_tool_results(message)
    assert found[0]['text'] == ''
    assert 'image' not in found[0]['text']


def test_local_block_text_helpers_are_gone():
    """取文本只许有 SDK 一份：本包再出现同义函数就是两套实现。"""
    assert not hasattr(results_module, 'text_of_blocks')
    assert not hasattr(results_module, 'chunk_text')
    assert not hasattr(results_module, 'tool_result_text')
    assert not hasattr(results_module, '_field')
    assert not hasattr(rsa, 'text_of_blocks')
    # 正接线：消息里的块直接交给 SDK 取文本。
    block = Block('tool_result', name='a', output=[Block('text', text='甲')], state='success')
    assert sdk.extract_tool_result_text(block) == '甲'


def test_extract_evidence_keeps_order_and_dedupes():
    text = 'metric://a@v1 与 metric://a@v1 以及 kb://b#c'
    assert rsa.extract_evidence(text) == ['metric://a@v1', 'kb://b#c']


def test_extract_evidence_ignores_plain_text_without_scheme():
    assert rsa.extract_evidence('转运时效下降 12%') == []
    assert rsa.extract_evidence(None) == []


def test_extract_evidence_stops_at_chinese_punctuation():
    found = rsa.extract_evidence('见 metric://sf/x@v1，其余略')
    assert found == ['metric://sf/x@v1']

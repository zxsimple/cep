"""
结果形态（test_results）：从块列表里取文本，并把 source_uri 捞出来。

【为什么单独测】
ToolChunk.content 是块列表，直接当字符串取会得到 0 长度——数据在、代码以为不在，
模型于是拿不到证据。这类坑不会报错，只会让回答变得「没来源」，因此必须有测试钉住。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import runtime_agentscope as rsa


class Block:
    """最小块替身：只要 type 与 text 两个字段。"""

    def __init__(self, type, **fields):
        self.type = type
        for key, value in fields.items():
            setattr(self, key, value)


class Chunk:
    """最小 ToolChunk 替身。"""

    def __init__(self, content, is_last=True, state='running'):
        self.content = content
        self.is_last = is_last
        self.state = state


EVIDENCE_TEXT = (
    '取数结果：返回 2 条证据\n'
    '1. [来源 metric://sf/timeliness/transfer@v2.3 | 版本 v2.3]\n'
    '2. [来源 onto://logistics/sc/region@v1.9#south | 版本 v1.9]\n'
)


def test_text_of_blocks_ignores_non_text_blocks():
    blocks = [Block('image', url='x'), Block('text', text='甲'), Block('data', data={}), Block('text', text='乙')]
    assert rsa.text_of_blocks(blocks) == '甲\n乙'


def test_text_of_blocks_tolerates_dict_shape():
    assert rsa.text_of_blocks([{'type': 'text', 'text': '甲'}, {'type': 'image'}]) == '甲'


def test_text_of_blocks_returns_empty_for_non_list():
    assert rsa.text_of_blocks(None) == ''
    assert rsa.text_of_blocks('已经是字符串') == ''


def test_chunk_text_reads_content_list_not_string():
    chunk = Chunk([Block('text', text=EVIDENCE_TEXT)])
    assert rsa.chunk_text(chunk) == EVIDENCE_TEXT
    # 反向证明：把 content 当字符串取只会得到 0 长度，这正是要避免的写法。
    assert len(chunk.content if isinstance(chunk.content, str) else '') == 0


def test_chunk_text_of_empty_content_is_empty():
    assert rsa.chunk_text(Chunk([])) == ''
    assert rsa.chunk_text(None) == ''


def test_tool_result_text_reads_output_list():
    block = Block('tool_result', name='mcp__metric_platform__query_metric',
                  output=[Block('text', text=EVIDENCE_TEXT)], state='success')
    assert rsa.tool_result_text(block) == EVIDENCE_TEXT


def test_tool_result_text_rejects_other_block_types():
    assert rsa.tool_result_text(Block('text', text='x')) == ''


def test_message_tool_results_collects_all_blocks():
    message = Block('assistant', content=[
        Block('text', text='说明'),
        Block('tool_result', name='a', output=[Block('text', text='甲')], state='success'),
        Block('tool_result', name='b', output=[Block('text', text='乙')], state='error'),
    ])
    found = rsa.message_tool_results(message)
    assert [item['name'] for item in found] == ['a', 'b']
    assert [item['text'] for item in found] == ['甲', '乙']
    assert [item['success'] for item in found] == [True, False]


def test_extract_evidence_keeps_order_and_dedupes():
    text = 'metric://a@v1 与 metric://a@v1 以及 kb://b#c'
    assert rsa.extract_evidence(text) == ['metric://a@v1', 'kb://b#c']


def test_extract_evidence_ignores_plain_text_without_scheme():
    assert rsa.extract_evidence('转运时效下降 12%') == []
    assert rsa.extract_evidence(None) == []


def test_extract_evidence_stops_at_chinese_punctuation():
    found = rsa.extract_evidence('见 metric://sf/x@v1，其余略')
    assert found == ['metric://sf/x@v1']

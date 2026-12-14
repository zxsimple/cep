"""
规范化 JSON 的边界测试：把 API.md 1.2.1 的四处跨语言差异逐条锁住。

契约用例里已经有一条账本用例锁了 UTF 16 排序与非 ASCII 直出，这里补的是
「直接对 canonical 函数断言」的那一半：用例失败时说「hash 不对」，读的人还得自己
推是哪一处；这里的断言直接指出是数字格式还是排序。
"""

import math

from cep_sdk_py.canonical import (
    canonical_json,
    content_digest,
    fingerprint8,
    js_sorted,
    number_text,
    sha256_hex,
)


def test_number_text_follows_ecmascript():
    """数字按 ECMAScript 的 Number::toString 渲染，不是 Python 的 repr。"""
    assert number_text(1e-07) == '1e-7'
    assert number_text(1e-06) == '0.000001'
    assert number_text(100.0) == '100'
    assert number_text(-0.0) == '0'
    assert number_text(0.0) == '0'
    assert number_text(1e21) == '1e+21'
    assert number_text(1e16) == '10000000000000000'
    assert number_text(1.5e-08) == '1.5e-8'
    assert number_text(0.1) == '0.1'
    assert number_text(123.456) == '123.456'
    assert number_text(5e-324) == '5e-324'


def test_integers_and_non_finite():
    """整数不带小数点；超过 2 的 53 次方先转浮点；NaN 与无穷按 JSON 语义落 null。"""
    assert number_text(0) == '0'
    assert number_text(-1) == '-1'
    assert number_text(9007199254740991) == '9007199254740991'
    assert number_text(2 ** 53 + 1) == '9007199254740992'
    assert number_text(10 ** 20) == '100000000000000000000'
    assert number_text(10 ** 40) == '1e+40'
    assert number_text(float('nan')) == 'null'
    assert number_text(float('inf')) == 'null'
    assert number_text(float('-inf')) == 'null'
    assert number_text(10 ** 400) == 'null'


def test_keys_sort_by_utf16_code_unit():
    """键排序按 UTF 16 码元，不是码点：BMP 之外两种顺序完全相反。"""
    value = {'\ufffd': 1, '\U0001F600': 2, '\ue000': 3}
    assert canonical_json(value) == '{"😀":2,"\ue000":3,"\ufffd":1}'
    assert js_sorted(['\ufffd', '\U0001F600', '\ue000']) == ['\U0001F600', '\ue000', '\ufffd']


def test_non_ascii_passthrough_and_escapes():
    """非 ASCII 原样输出；控制字符与孤立代理项按 JSON.stringify 的口径转义。"""
    assert canonical_json({'中文': '值'}) == '{"中文":"值"}'
    assert canonical_json('a"b\\c') == '"a\\"b\\\\c"'
    assert canonical_json('\u0001\u001f') == '"\\u0001\\u001f"'
    assert canonical_json('\n\t\r\b\f') == '"\\n\\t\\r\\b\\f"'
    assert canonical_json('\ud800') == '"\\ud800"'


def test_structures_and_empty_values():
    """数组保序、空对象空数组与 null 都按 JSON 语义输出。"""
    assert canonical_json(None) == 'null'
    assert canonical_json(True) == 'true'
    assert canonical_json(False) == 'false'
    assert canonical_json([]) == '[]'
    assert canonical_json({}) == '{}'
    assert canonical_json([1, [2, {'a': None}]]) == '[1,[2,{"a":null}]]'


def test_digest_and_fingerprint_shapes():
    """摘要带 sha256 前缀，指纹是前 8 位小写十六进制，都基于规范化 JSON。"""
    digest = content_digest({'b': 1, 'a': 2})
    assert digest.startswith('sha256:')
    assert len(digest) == len('sha256:') + 64
    assert digest == 'sha256:' + sha256_hex('{"a":2,"b":1}')
    assert fingerprint8({'transport': 'stdio'}) == sha256_hex('{"transport":"stdio"}')[:8]
    assert len(fingerprint8({})) == 8


def test_canonical_is_stable_under_key_insertion_order():
    """插入顺序不影响结果：这是「同一份配置」真的等价的前提。"""
    forward = {'z': 1, 'a': {'y': 2, 'b': 3}}
    backward = {'a': {'b': 3, 'y': 2}, 'z': 1}
    assert canonical_json(forward) == canonical_json(backward)
    assert content_digest(forward) == content_digest(backward)


def test_float_roundtrip_against_repr():
    """最短往返表示与 Python 的 repr 同源，但不能带 Python 的写法特征。"""
    for value in (0.1, 1 / 3, math.pi, 2 ** -30, 1.7976931348623157e308):
        text = number_text(value)
        assert float(text) == value, text
        assert 'e-0' not in text and 'E' not in text

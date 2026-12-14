"""
规范化 JSON 与摘要（canonical）：指纹与摘要的唯一算法，两侧实现必须逐字节一致。

【规则来自契约】
  - 对象键按 UTF-16 码元升序（不是码点序：BMP 之外的字符两种顺序完全相反）；
  - 无空白字符，分隔符只有逗号与冒号；
  - 字符串按 JSON 转义，非 ASCII 原样输出（中文不转成 \\uXXXX）；
  - 数字按 ECMAScript 的 Number::toString 渲染：1e-7 不写成 1e-07，
    100.0 不写成 100.0，-0.0 写成 0，超过 2 的 53 次方的整数按 JS 语义先转浮点；
  - 数组保持原顺序。

【为什么不能直接用 json.dumps】
Python 的 json.dumps 与 JS 的 JSON.stringify 有四处不同（见 API.md 1.2.1）：
数字格式、键排序、非 ASCII 转义、超大整数精度。任何一处不同都会让「同一份 Profile」
在两种语言里算出两个指纹，而两份指纹的字符串看起来完全正常、差异极难发现。
因此本模块逐条复现 ECMAScript 的语义，不借用 json.dumps 的数字与排序能力。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
本文件不使用反引号。
"""

import hashlib
import math

# 双精度整数安全上限：2 的 53 次方减一之后无法精确表示每一个整数。
MAX_SAFE_INTEGER = 2 ** 53

# JSON.stringify 使用的短转义表。其余控制字符走 \\u00xx。
_SHORT_ESCAPES = {
    '"': '\\"',
    '\\': '\\\\',
    '\b': '\\b',
    '\f': '\\f',
    '\n': '\\n',
    '\r': '\\r',
    '\t': '\\t',
}


def js_sort_key(text):
    """
    把字符串编码成 UTF 16 码元序列，用于复现 JS 的默认字符串排序。

    JS 的 Array.prototype.sort 与 Object.keys().sort() 比较的是 UTF 16 码元，
    Python 的 sorted() 比较的是码点。两者在 BMP 之外完全相反：U+1F600 的 UTF 16
    首码元是 D83D，小于 U+E000，而它的码点大于 U+E000。编码成大端字节后按字节
    比较，等价于按码元比较。
    """
    return text.encode('utf-16-be', 'surrogatepass')


def js_sorted(values):
    """按 UTF 16 码元序排序字符串序列。"""
    return sorted(values, key=js_sort_key)


def js_dedupe_sorted(values):
    """去重并按 UTF 16 码元序升序输出。"""
    seen = set()
    unique = []
    for item in values:
        if item in seen:
            continue
        seen.add(item)
        unique.append(item)
    unique.sort(key=js_sort_key)
    return unique


def _string_text(value):
    """
    渲染一个字符串字面量，与 JSON.stringify 的转义口径一致。

    非 ASCII 原样输出；控制字符用短转义或 \\u00xx；孤立代理项转义成 \\udxxx。
    孤立代理项必须转义：它无法编码成 UTF 8，而摘要是对 UTF 8 字节算的。
    """
    parts = ['"']
    for char in value:
        escape = _SHORT_ESCAPES.get(char)
        if escape is not None:
            parts.append(escape)
            continue
        code = ord(char)
        if code < 0x20 or 0xD800 <= code <= 0xDFFF:
            parts.append('\\u%04x' % code)
            continue
        parts.append(char)
    parts.append('"')
    return ''.join(parts)


def _shortest_digits(value):
    """
    取浮点数的最短往返十进制数字与指数位。

    返回 (digits, point)：value 等于 digits 乘 10 的 (point 减 digits 长度) 次方，
    digits 无前导零与尾随零。Python 的 repr 自 3.1 起给的就是最短往返表示，
    与 ECMAScript 采用的同一套最短化口径一致。
    """
    text = repr(value)
    if 'e' in text or 'E' in text:
        mantissa, _, exponent_text = text.partition('e') if 'e' in text else text.partition('E')
        exponent = int(exponent_text)
    else:
        mantissa = text
        exponent = 0

    if '.' in mantissa:
        integer_part, _, fraction_part = mantissa.partition('.')
    else:
        integer_part, fraction_part = mantissa, ''

    digits = integer_part + fraction_part
    point = len(integer_part) + exponent

    lead = 0
    while lead < len(digits) - 1 and digits[lead] == '0':
        lead += 1
    digits = digits[lead:]
    point -= lead

    digits = digits.rstrip('0')
    return digits, point


def number_text(value):
    """
    按 ECMAScript 的 Number::toString 渲染数字。

    整数与浮点统一走同一条路径：整数值不带小数点，NAN 与无穷按 JSON 语义输出 null。
    超过 2 的 53 次方的整数先转成浮点，因为 JS 的 JSON.parse 本来就会丢精度，
    Python 若保留精确值，两侧摘要必然不同。
    """
    if isinstance(value, bool):
        return 'true' if value else 'false'

    if isinstance(value, int):
        if -MAX_SAFE_INTEGER <= value <= MAX_SAFE_INTEGER:
            return str(value)
        try:
            return _float_text(float(value))
        except OverflowError:
            return 'null'

    return _float_text(value)


def _float_text(value):
    """按 ECMAScript 的规则渲染一个浮点数。"""
    if not math.isfinite(value):
        return 'null'
    if value == 0:
        return '0'

    sign = '-' if value < 0 else ''
    digits, point = _shortest_digits(abs(value))
    size = len(digits)

    if size <= point <= 21:
        return sign + digits + '0' * (point - size)
    if 0 < point <= 21:
        return sign + digits[:point] + '.' + digits[point:]
    if -6 < point <= 0:
        return sign + '0.' + '0' * (-point) + digits

    exponent = point - 1
    mantissa = digits if size == 1 else digits[0] + '.' + digits[1:]
    return sign + mantissa + 'e' + ('+' if exponent >= 0 else '-') + str(abs(exponent))


def canonical_json(value):
    """
    把任意 JSON 值渲染成规范化 JSON 字符串。

    非 JSON 值（函数、对象实例等）按 null 处理：与 TS 侧对非 JSON 值的宽容口径一致，
    两侧都不会因此抛错，差异只会表现为摘要不同，而那正是要避免的。
    """
    if value is None:
        return 'null'
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, (int, float)):
        return number_text(value)
    if isinstance(value, str):
        return _string_text(value)
    if isinstance(value, (list, tuple)):
        return '[' + ','.join(canonical_json(item) for item in value) + ']'
    if isinstance(value, dict):
        parts = []
        for key in sorted(value.keys(), key=lambda item: js_sort_key(str(item))):
            parts.append(_string_text(str(key)) + ':' + canonical_json(value[key]))
        return '{' + ','.join(parts) + '}'
    return 'null'


def sha256_hex(text):
    """计算一段文本的 SHA 256 十六进制摘要。"""
    return hashlib.sha256(text.encode('utf-8', 'surrogatepass')).hexdigest()


def content_digest(value):
    """计算规范化 JSON 的内容摘要，带 sha256 前缀。"""
    return 'sha256:' + sha256_hex(canonical_json(value))


def fingerprint8(signature):
    """计算接入端点指纹：规范化 JSON 的 SHA 256 前 8 位小写十六进制。"""
    return sha256_hex(canonical_json(signature))[:8]

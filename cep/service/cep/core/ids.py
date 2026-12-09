"""CEP 标识符生成：ULID。

ULID 结构：26 个字符的 Crockford Base32，前 10 字符为 48 位毫秒时间戳，
后 16 字符为 80 位随机数。因为时间戳在高位、且 Crockford Base32 的字符表按
ASCII 递增，ULID 的字符串字典序即时间序，可直接作为 Manifest 与账本的排序键。

本模块只用标准库实现（secrets + time + threading），不依赖 ulid-py。
"""

from __future__ import annotations

import secrets
import threading
import time

__all__ = ["new_ulid", "ULID_LENGTH"]

# Crockford Base32 字符表：去掉了 I、L、O、U 四个易混淆字符
_CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

ULID_LENGTH = 26
_TIMESTAMP_LENGTH = 10
_RANDOM_LENGTH = 16
_RANDOM_BITS = 80
_RANDOM_MAX = (1 << _RANDOM_BITS) - 1
_TIMESTAMP_MAX = (1 << 48) - 1

# 进程内单调性状态：上一次使用的时间戳（毫秒）与随机段
_lock = threading.Lock()
_last_ms: int = -1
_last_random: int = 0


def _encode_base32(value: int, length: int) -> str:
    """把整数编码为定长 Crockford Base32（高位在左）。"""
    chars: list[str] = []
    for _ in range(length):
        chars.append(_CROCKFORD_BASE32[value & 0x1F])
        value >>= 5
    chars.reverse()
    return "".join(chars)


def new_ulid(now: float | None = None) -> str:
    """生成一个新的 ULID 字符串（26 字符，大写）。

    单调性说明：同一个进程内、同一毫秒内多次生成时，不重新取随机数，而是把
    上一次的 80 位随机段加一（随机段溢出则时间戳进一位、随机段归零），因此
    同毫秒内生成的 ULID 字符串严格递增，可直接按字典序排序而不失真。
    若系统时钟回拨，本次生成沿用上一次的时间戳继续递增，保证不出现倒退。
    该保证限于单进程；多进程并发时仍依赖 80 位随机段的碰撞概率（可忽略）。

    参数:
        now: 可选的时间源，UNIX 秒（可为浮点）。省略时取 time.time()。
             仅用于测试或补录历史数据，正常调用不要传。

    返回:
        26 个字符的 ULID 字符串。
    """
    global _last_ms, _last_random

    seconds = time.time() if now is None else float(now)
    ms = int(seconds * 1000) & _TIMESTAMP_MAX

    with _lock:
        if ms > _last_ms:
            _last_ms = ms
            _last_random = secrets.randbits(_RANDOM_BITS)
        else:
            # 同毫秒：递增随机段；时钟回拨：沿用上次时间戳继续递增
            ms = _last_ms
            _last_random += 1
            if _last_random > _RANDOM_MAX:
                _last_ms = (_last_ms + 1) & _TIMESTAMP_MAX
                ms = _last_ms
                _last_random = 0
        timestamp_part = _encode_base32(ms, _TIMESTAMP_LENGTH)
        random_part = _encode_base32(_last_random, _RANDOM_LENGTH)

    return timestamp_part + random_part

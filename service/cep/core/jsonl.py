"""追加式 JSONL 账本读写。

落地 V3.2「追加式 Manifest」约定：Manifest 以 JSONL（每行一个 JSON 对象）落盘，
只允许追加、绝不改写历史行。跨天检索时按目录递归扫描全部 .jsonl 并按路径排序，
从而在时间上近似有序（目录通常按日期分层）。

所有写入都执行 flush + os.fsync，保证进程异常退出后已返回的行仍可读。
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from pathlib import Path

__all__ = ["append_jsonl", "read_jsonl", "iter_manifest_records"]


def append_jsonl(path: Path, record: dict) -> int:
    """向 JSONL 文件追加一条记录，返回实际写入的字节数。

    采用追加模式打开（不存在则创建），父目录自动创建；绝不截断已有内容。
    序列化参数为 ensure_ascii=False + separators=(",", ":")，即中文原样落盘、
    不加多余空格，便于人工查看与行级 diff。

    参数:
        path: 目标 JSONL 文件路径。
        record: 待写入的记录，通常是 dict。

    返回:
        本次写入的 UTF-8 字节数（含行尾换行符）。
    """
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)

    line = json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
    payload = line.encode("utf-8")

    # 必须以追加模式写入：账本一旦落盘不可回改
    with target.open("a", encoding="utf-8", newline="") as handle:
        handle.write(line)
        handle.flush()
        os.fsync(handle.fileno())

    return len(payload)


def read_jsonl(path: Path) -> Iterator[dict]:
    """逐行读取 JSONL 文件，跳过空行。

    解析失败时抛出 ValueError，异常信息带行号与文件路径，便于定位坏行；
    遇到坏行即中止读取，不静默跳过（账本损坏必须显式暴露）。

    参数:
        path: 目标 JSONL 文件路径。

    异常:
        FileNotFoundError: 文件不存在。
        ValueError: 某行不是合法 JSON。
    """
    source = Path(path)
    with source.open("r", encoding="utf-8") as handle:
        for lineno, raw_line in enumerate(handle, start=1):
            line = raw_line.strip()
            if not line:
                continue
            try:
                yield json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(
                    f"JSONL 解析失败：文件 {source} 第 {lineno} 行不是合法 JSON"
                    f"（{exc.msg}，列 {exc.colno}）"
                ) from exc


def iter_manifest_records(root: Path) -> Iterator[dict]:
    """递归遍历 root 下所有 .jsonl 文件，按路径排序后逐条产出记录。

    用于跨天、跨场景的 Manifest 检索：先按路径排序（日期分层目录天然有序），
    再在单个文件内按行序产出，因此整体产出顺序与写入时间基本一致。

    参数:
        root: 扫描根目录；不存在时产出空序列。
    """
    base = Path(root)
    for jsonl_path in sorted(base.glob("**/*.jsonl"), key=lambda item: str(item)):
        yield from read_jsonl(jsonl_path)

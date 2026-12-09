"""Manifest 的追加式写入（cep.manifest.writer）。

三条写入规则：

    1. 只追加：一律走 cep.core.jsonl.append_jsonl（追加模式加 fsync），不存在
       任何覆盖或重写路径。同一记录 append 两次就是两行，第一行字节不变。
    2. 标识即路径：落盘位置为 根目录/YYYY-MM-DD/记录标识.jsonl，日期取记录
       自身时间戳在统一时区下的日期，而不是写盘当天的日期——补录历史记录时
       「文件在哪个目录」与「记录发生在哪一天」必须一致，否则按日检索会漏。
    3. 回写不改进历史：运行时用量以一条独立的回写事件追加到同一文件，由读取层
       合并成视图。账本里已落盘的主记录行永远保持写入时的样子。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path
from typing import Any

from ..core.jsonl import append_jsonl, read_jsonl
from .errors import ManifestError
from .models import (
    RUNTIME_USAGE_EVENT,
    ManifestRecord,
    RuntimeUsage,
    check_manifest_id,
    is_event_line,
    local_date_of,
    now_iso,
)
from .reader import ManifestReader

__all__ = ["ManifestWriter", "runtime_usage_event"]


def _canonical(payload: dict[str, Any]) -> dict[str, Any]:
    """把待写入的记录按规范化单行 JSON 的键序重新排布。

    为什么要绕这一道：append_jsonl 内部按既有字典顺序序列化，而 Manifest 的
    规范化输出要求 sort_keys。先按 sort_keys 生成一次文本再解析回来，字典的
    插入顺序即为排序后的顺序，于是落盘字节与 ManifestRecord.to_jsonl_line
    完全一致，同时又复用了 append_jsonl 的追加与 fsync 保证。
    """

    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return json.loads(text)


def runtime_usage_event(
    manifest_id: str,
    usage: RuntimeUsage,
    *,
    ts: str | None = None,
) -> dict[str, Any]:
    """构造一条运行时用量回写事件。

    参数:
        manifest_id: 被回写的记录标识。
        usage: 由 Runtime 或模型网关给出的实测用量。
        ts: 回写时刻；省略时取当前时间。

    返回:
        可直接追加进账本的事件字典。
    """

    return {
        "event": RUNTIME_USAGE_EVENT,
        "manifest_id": manifest_id,
        "runtime_usage": usage.model_dump(mode="json"),
        "ts": ts or now_iso(),
    }


class ManifestWriter:
    """把 Manifest 记录追加到 JSONL 账本。

    参数:
        root: 账本根目录，通常是仓库下的 var/manifests。
    """

    def __init__(self, root: Path) -> None:
        self._root = Path(root)

    @property
    def root(self) -> Path:
        """账本根目录。"""

        return self._root

    def path_for(self, record: ManifestRecord) -> Path:
        """计算一条记录应落入的账本文件路径（不写盘）。

        日期取记录时间戳在统一时区下的日期，保证「补录历史」时记录仍落在
        它自己那一天，而不是写盘当天。
        """

        day: date = local_date_of(record.ts)
        return self._root / day.isoformat() / f"{record.manifest_id}.jsonl"

    def append(self, record: ManifestRecord) -> Path:
        """追加一条主记录，返回落盘路径。

        同一标识在同一文件里重复追加不会覆盖，只会多出一行；这是追加式账本
        的既定语义，读取层负责识别「内容一致的多行」为同一事实。

        参数:
            record: 已通过校验的记录。

        返回:
            本次实际写入的账本文件路径。

        异常:
            ManifestError: 落盘失败时抛出，cause 保留底层异常。
        """

        target = self.path_for(record)
        try:
            append_jsonl(target, _canonical(record.model_dump(mode="json")))
        except OSError as exc:
            raise ManifestError(
                record.manifest_id,
                f"Manifest 落盘失败：{target}（{exc.strerror or exc}）",
                cause=exc,
            ) from exc
        return target

    def attach_runtime_usage(self, manifest_id: str, usage: RuntimeUsage) -> Path:
        """把运行时用量以回写事件追加到该记录所在的账本文件。

        绝不原地修改主记录行：账本记录的是「落盘那一刻的事实」，实测用量是
        之后才发生的事实，二者只能以两行并存，由读取层合并成视图。

        参数:
            manifest_id: 被回写的记录标识。
            usage: Runtime 或模型网关回写的实测用量。

        返回:
            事件实际写入的账本文件路径（即该记录的主文件）。

        异常:
            ManifestError: 标识不合法、找不到对应账本文件，或文件里没有主记录。
        """

        try:
            check_manifest_id(manifest_id)
        except ValueError as exc:
            raise ManifestError(
                manifest_id,
                f"回写失败：manifest_id 不合法（{exc}）",
                cause=exc,
            ) from exc

        # 回写必须落到该记录自己的文件：主记录可能写于更早的日期目录，
        # 因此位置只能按标识反查，不能按当天日期推算。
        path = ManifestReader(self._root).build_index().get(manifest_id)
        if path is None:
            raise ManifestError(
                manifest_id,
                f"回写失败：账本里找不到该记录的文本（根目录 {self._root}）。"
                "用量只能回写到已存在的主记录上",
            )

        # 事件必须依附主记录：先确认文件里确实有主记录，避免在损坏或空文件上
        # 追加出一条无主事件，让账本多出一份无法解释的行。
        try:
            has_main = any(not is_event_line(line) for line in read_jsonl(path))
        except ValueError as exc:
            raise ManifestError(
                manifest_id,
                f"回写失败：账本文件不是合法的 JSONL（{path}）",
                cause=exc,
            ) from exc
        if not has_main:
            raise ManifestError(
                manifest_id,
                f"回写失败：账本文件里没有任何主记录（{path}）。"
                "用量事件必须依附于已落盘的主记录",
            )

        try:
            append_jsonl(path, _canonical(runtime_usage_event(manifest_id, usage)))
        except OSError as exc:
            raise ManifestError(
                manifest_id,
                f"用量回写落盘失败：{path}（{exc.strerror or exc}）",
                cause=exc,
            ) from exc
        return path

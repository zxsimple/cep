"""Manifest 的读取与检索（cep.manifest.reader）。

读取层要做两件事：把一行行 JSONL 还原成记录，并把回写事件合并成视图。

合并规则：
    主记录行回答「落盘那一刻是什么样」，回写事件行回答「后来网关报了多少用量」。
    读取时以主记录为底，按事件发生顺序把 runtime_usage 覆盖成最后一次回写的值。
    合并只发生在内存视图里，磁盘上的主记录行一个字节都不改。

为什么不缓存：
    MVP 零数据库，索引就是内存字典（build_index）。每次读都重新扫盘，换来的是
    「文件即事实」——外部若有第二个进程追加了记录，下一次读立刻可见，不会读到
    过期索引。代价是 O(文件数) 的 glob，等账本规模真的变大时再换成 V3.2 提到的
    启动建 id 到文件偏移索引。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date
from pathlib import Path

from pydantic import ValidationError

from ..core.jsonl import read_jsonl
from .errors import ManifestError
from .models import (
    RUNTIME_USAGE_EVENT,
    ManifestRecord,
    RuntimeUsage,
    check_manifest_id,
    is_event_line,
    local_date_of,
    parse_ts,
)

__all__ = ["ManifestReader"]


class ManifestReader:
    """按标识、场景、结果与日期检索 Manifest 账本。

    参数:
        root: 账本根目录，通常是仓库下的 var/manifests。
    """

    def __init__(self, root: Path) -> None:
        self._root = Path(root)

    @property
    def root(self) -> Path:
        """账本根目录。"""

        return self._root

    # -- 索引 -------------------------------------------------------------

    def _files(self) -> list[Path]:
        """按路径排序返回账本下全部 JSONL 文件。

        日期分层目录让路径排序在时间上近似有序，跨天遍历因此不需要额外排序。
        """

        if not self._root.exists():
            return []
        return sorted(self._root.glob("**/*.jsonl"), key=lambda item: str(item))

    def build_index(self) -> dict[str, Path]:
        """建立「记录标识到账本文件路径」的内存索引。

        索引以文件名为准（标识即文件名）。若同一标识出现在多个日期目录里
        （正常流程不会发生），后出现的路径覆盖先出现的，即视最新那份为现行版本。

        返回:
            标识到路径的映射；账本根目录不存在时返回空字典。
        """

        index: dict[str, Path] = {}
        for path in self._files():
            index[path.stem] = path
        return index

    def has(self, manifest_id: str) -> bool:
        """判断账本里是否存在该标识的记录。

        非法标识不可能对应任何文件，直接返回 False 而不是抛异常：本方法常被
        用作「要不要走回写」的前置判断，让它保持纯查询语义更省事。
        """

        try:
            check_manifest_id(manifest_id)
        except ValueError:
            return False
        return manifest_id in self.build_index()

    # -- 单条读取 ---------------------------------------------------------

    def get(self, manifest_id: str) -> ManifestRecord:
        """按标识读取一条记录，并合并其全部回写事件。

        参数:
            manifest_id: 记录标识。

        返回:
            合并了 runtime_usage 的记录视图。该视图的 hash 仍是主记录落盘时的
            摘要（摘要不覆盖回写结果），因此校验完整性请对主记录行本身进行。

        异常:
            ManifestError: 标识不合法、账本里没有该标识、文件不是合法 JSONL、
                主记录不符合契约、同一标识出现内容不同的多条主记录，或事件无法
                解释。
        """

        try:
            check_manifest_id(manifest_id)
        except ValueError as exc:
            raise ManifestError(
                manifest_id,
                f"读取失败：manifest_id 不合法（{exc}）",
                cause=exc,
            ) from exc

        path = self.build_index().get(manifest_id)
        if path is None:
            raise ManifestError(
                manifest_id,
                f"读取失败：账本里没有该标识的记录（根目录 {self._root}）",
            )
        return self._load(path)

    def _load(self, path: Path) -> ManifestRecord:
        """解析单个账本文件：取主记录，再逐条合并回写事件。"""

        manifest_id = path.stem
        mains: list[dict] = []
        events: list[dict] = []
        try:
            for line in read_jsonl(path):
                if is_event_line(line):
                    events.append(line)
                else:
                    mains.append(line)
        except ValueError as exc:
            raise ManifestError(
                manifest_id,
                f"读取失败：账本文件不是合法的 JSONL（{path}）",
                cause=exc,
            ) from exc

        if not mains:
            raise ManifestError(
                manifest_id,
                f"读取失败：账本文件里没有任何主记录，只有回写事件（{path}）",
            )

        try:
            record = ManifestRecord.model_validate(mains[0])
        except ValidationError as exc:
            raise ManifestError(
                manifest_id,
                f"读取失败：主记录不符合 ManifestRecord 契约（{path}）",
                cause=exc,
            ) from exc

        # 账本只追加不覆盖，因此同一标识的多份主记录必须内容一致；一旦出现
        # 内容不同的多条，说明这份「事实」被追加过另一个版本，必须显式报错，
        # 不能静默挑一条继续，否则审计结论取决于读取顺序。
        baseline = record.model_dump(mode="json")
        for duplicate in mains[1:]:
            if duplicate != baseline:
                raise ManifestError(
                    manifest_id,
                    f"读取失败：同一标识在 {path} 里存在内容不同的多条主记录。"
                    "追加式账本里同一标识只允许一种事实",
                )

        usage: RuntimeUsage | None = None
        for event in events:
            kind = event.get("event")
            if kind != RUNTIME_USAGE_EVENT:
                raise ManifestError(
                    manifest_id,
                    f"读取失败：账本里出现未知事件类型（event={kind}），无法解释该行。"
                    "新增事件类型时请同步升级读取层，不要静默忽略",
                )
            if event.get("manifest_id") != manifest_id:
                raise ManifestError(
                    manifest_id,
                    f"读取失败：回写事件的 manifest_id（{event.get('manifest_id')}）"
                    f"与文件（{manifest_id}）不一致",
                )
            try:
                usage = RuntimeUsage.model_validate(event.get("runtime_usage"))
            except ValidationError as exc:
                raise ManifestError(
                    manifest_id,
                    f"读取失败：回写事件里的运行时用量不符合契约（{path}）",
                    cause=exc,
                ) from exc

        if usage is None:
            return record
        # 视图层合并：主记录行保持原样，只有返回给调用方的对象带上实测用量。
        return record.model_copy(update={"runtime_usage": usage})

    # -- 批量读取 ---------------------------------------------------------

    def iter_all(self) -> Iterator[ManifestRecord]:
        """按路径顺序（近似时间顺序）遍历全部记录。

        遇到损坏文件即抛错，不跳过：账本损坏必须显式暴露，静默跳过的结果
        是「检索结果看起来缺了几条」而没有任何提示。
        """

        for path in self._files():
            yield self._load(path)

    def list(
        self,
        *,
        limit: int = 50,
        profile: str | None = None,
        outcome: str | None = None,
        on_date: date | None = None,
    ) -> list[ManifestRecord]:
        """按时间倒序返回最近的若干条记录，支持场景、结果与日期过滤。

        参数:
            limit: 最多返回条数；0 表示只做过滤不取结果。
            profile: 场景名过滤，None 表示不限。
            outcome: 结果过滤（success、degraded、blocked），None 表示不限。
            on_date: 只保留该日期（统一时区）落盘的记录，None 表示不限。

        返回:
            记录列表，按时间戳倒序；时间戳相同时按标识倒序，保证顺序确定。

        异常:
            ValueError: limit 为负数，属于调用方编程错误。
        """

        if limit < 0:
            raise ValueError(
                f"limit 不能为负数，当前值：{limit}。"
                "负数既不是「不限」也不是「取零条」，语义含糊会掩盖调用方的笔误"
            )
        if limit == 0:
            return []

        collected: list[ManifestRecord] = []
        for record in self.iter_all():
            if profile is not None and record.profile != profile:
                continue
            if outcome is not None and record.outcome != outcome:
                continue
            if on_date is not None and local_date_of(record.ts) != on_date:
                continue
            collected.append(record)

        collected.sort(
            key=lambda item: (parse_ts(item.ts), item.manifest_id),
            reverse=True,
        )
        return collected[:limit]

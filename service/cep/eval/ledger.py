"""评测运行账本（cep.eval.ledger）。

评测集是配置，评测结果是账本。账本口径与 Manifest 一致：只追加、不改写历史行，
按日期分目录，按运行标识一个文件。

落盘位置从全局配置的 manifest_root 推导，而不是在代码里写死 var/eval-runs：
manifest_root 是「平台把留痕放在哪」的唯一声明，评测账本与它同级最不容易走散。
推导规则是把末段 manifests 换成 eval-runs；若末段不是 manifests（例如测试里给的
临时目录），则在该目录下新建 eval-runs 子目录，避免把目录名整体换掉后写到别处。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from datetime import date, datetime
from pathlib import Path
from typing import Final
from zoneinfo import ZoneInfo

from pydantic import ValidationError

from ..core.jsonl import append_jsonl, read_jsonl
from ..manifest import MANIFEST_TIMEZONE_NAME
from .models import EvalRun

__all__ = [
    "EVAL_RUNS_DIRNAME",
    "MANIFESTS_DIRNAME",
    "check_run_id",
    "eval_runs_root",
    "ledger_path",
    "append_run",
    "read_runs",
]

#: 评测账本目录名。
EVAL_RUNS_DIRNAME: Final[str] = "eval-runs"

#: 与评测账本同级的 Manifest 账本目录名，用于判断是否需要替换末段。
MANIFESTS_DIRNAME: Final[str] = "manifests"

#: run_id 中不允许出现的字符。它直接充当文件名，含分隔符会让写入越出账本目录。
_FORBIDDEN_RUN_ID_CHARS: Final[tuple[str, ...]] = ("/", "\\", "\x00")

#: 评测账本的日期分目录与时间戳统一使用该时区，与 Manifest 一致。
_LEDGER_TZ: Final[ZoneInfo] = ZoneInfo(MANIFEST_TIMEZONE_NAME)


def check_run_id(run_id: str) -> str:
    """校验运行标识可以直接充当文件名，返回原值。

    参数:
        run_id: 待校验的运行标识。

    返回:
        原样返回该标识。

    异常:
        ValueError: 标识为空、含路径分隔符或含上跳片段。
    """

    if not run_id:
        raise ValueError(
            "run_id 不能为空：它同时是评测账本的文件名，空值会让所有运行挤进"
            "同一个无法索引的位置"
        )
    if ".." in run_id or any(char in run_id for char in _FORBIDDEN_RUN_ID_CHARS):
        raise ValueError(
            f"run_id 不能包含路径分隔符、空字符或上跳片段，当前值：{run_id}。"
            "标识直接充当账本文件名，含这些字符会让写入越过账本根目录"
        )
    return run_id


def eval_runs_root(manifest_root: Path) -> Path:
    """由 manifest_root 推导评测账本根目录。

    参数:
        manifest_root: Manifest 账本根目录，通常取自全局配置的 manifest_root。

    返回:
        评测账本根目录。末段为 manifests 时替换为 eval-runs，否则在其下新建
        eval-runs 子目录。
    """

    root = Path(manifest_root)
    if root.name == MANIFESTS_DIRNAME:
        return root.parent / EVAL_RUNS_DIRNAME
    return root / EVAL_RUNS_DIRNAME


def ledger_path(root: Path, on_date: date, run_id: str) -> Path:
    """计算一次运行应落入的账本文件路径（不写盘）。

    参数:
        root: 评测账本根目录。
        on_date: 日期分目录。
        run_id: 运行标识。

    返回:
        形如 根目录/YYYY-MM-DD/运行标识.jsonl 的路径。
    """

    return Path(root) / on_date.isoformat() / f"{check_run_id(run_id)}.jsonl"


def append_run(root: Path, run: EvalRun, *, on_date: date | None = None) -> Path:
    """把一次评测结果追加进账本，返回落盘路径。

    参数:
        root: 评测账本根目录。
        run: 本次评测结果。
        on_date: 日期分目录；None 表示取结束时刻在统一时区下的日期，
            保证「文件在哪个目录」与「评测发生在哪一天」一致。

    返回:
        实际写入的 JSONL 文件路径。

    异常:
        ValueError: run_id 非法。
    """

    day = on_date if on_date is not None else _local_date(run.finished_at)
    path = ledger_path(root, day, run.run_id)
    append_jsonl(path, run.model_dump(mode="json"))
    return path


def read_runs(root: Path) -> list[EvalRun]:
    """读取账本里的全部评测结果，按路径顺序返回。

    遇到不符合契约的记录直接报错，不跳过：账本损坏必须显式暴露，静默跳过的
    结果是「历史结论看起来少了几次」而没有任何提示。

    参数:
        root: 评测账本根目录。

    返回:
        EvalRun 列表；目录不存在时返回空列表。

    异常:
        ValueError: 某条记录不是合法 JSON 或不符合 EvalRun 契约。
    """

    base = Path(root)
    if not base.exists():
        return []

    runs: list[EvalRun] = []
    for path in sorted(base.glob("**/*.jsonl"), key=lambda item: str(item)):
        for payload in read_jsonl(path):
            try:
                runs.append(EvalRun.model_validate(payload))
            except ValidationError as exc:
                raise ValueError(
                    f"评测账本 {path} 中有一条记录不符合 EvalRun 契约：{exc}"
                ) from exc
    return runs


def _local_date(moment: datetime) -> date:
    """取某一时刻在统一时区下的日期。

    无时区信息的时刻按时区说明不了是哪一天，这里显式警戒：账本按日期分目录，
    猜一个时区会让同一次运行落到两个目录里。
    """

    if moment.tzinfo is None:
        raise ValueError(
            "评测结果的时间戳必须带时区：账本按日期分目录，"
            "无时区的时刻无法确定它属于哪一天"
        )
    return moment.astimezone(_LEDGER_TZ).date()

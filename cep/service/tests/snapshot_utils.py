"""快照基线工具：把「同一输入必须产出同一结果」固化成可比对的 JSON 文件。

用法约定：
    - 基线文件存放在 tests/snapshots 下，文件名由用例给出的 name 决定；
    - 设置了 CEP_UPDATE_SNAPSHOT=1 时，无论基线是否存在都写入本次产物并正常通过；
    - 未设置该变量时：基线缺失判定失败，基线存在则做深比较，比较失败输出逐行差异；
    - 差异输出是逐行的，而不是只抛一句「不相等」。

为什么基线缺失必须失败而不是跳过：
    基线是人工复核过的产物，一旦被误删或从未提交，回归防护就完全失效，
    而旧实现会「静默通过」——CI 里没有人会去看一条 skip 标记。
    失败才能迫使维护者显式地设置 CEP_UPDATE_SNAPSHOT=1 重新生成并复核基线。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import difflib
import json
import os
from pathlib import Path
from typing import Any, Final

import pytest

__all__ = [
    "assert_snapshot",
    "SNAPSHOT_SUFFIX",
    "MAX_DIFF_LINES",
    "UPDATE_ENV_VAR",
]

#: 快照文件后缀。
SNAPSHOT_SUFFIX: Final[str] = ".json"

#: 差异输出最多展示的行数。超出部分只提示截断，避免一份长报错淹没问题所在。
MAX_DIFF_LINES: Final[int] = 80

#: 重新生成基线的开关环境变量：只有它等于 1 时才允许写入基线。
UPDATE_ENV_VAR: Final[str] = "CEP_UPDATE_SNAPSHOT"


def _dump(payload: Any) -> str:
    """把产物序列化成稳定的文本形式。

    键名排序是必须的：同一份数据在不同序列化顺序下会产生无意义的差异行，
    让真正的字段变更淹没在噪声里。中文不转义，保证基线文件可以直接阅读与评审。

    参数:
        payload: 可 JSON 序列化的对象。

    返回:
        带缩进、键名已排序、以换行结尾的 JSON 文本。
    """

    return json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n"


def _update_requested() -> bool:
    """判断本次运行是否被显式要求重新生成基线。

    只有环境变量精确等于字符串 1 才算开启，避免 CEP_UPDATE_SNAPSHOT=0
    这类取值被误判成开启，从而在 CI 上悄悄改写基线。

    返回:
        CEP_UPDATE_SNAPSHOT 等于 1 时为 True，其余情况为 False。
    """

    return os.environ.get(UPDATE_ENV_VAR) == "1"


def _diff_message(expected: Any, actual: Any, target: Path) -> str:
    """构造可读的差异说明：逐行对比两份 JSON 文本。

    参数:
        expected: 基线内容。
        actual: 本次实际产物。
        target: 基线文件路径，写进说明便于直接打开核对。

    返回:
        面向使用者的中文差异报告，含统一 diff 片段与修复指引。
    """

    expected_lines = _dump(expected).splitlines()
    actual_lines = _dump(actual).splitlines()

    diff_lines = list(
        difflib.unified_diff(
            expected_lines,
            actual_lines,
            fromfile="快照基线",
            tofile="本次实际产出",
            lineterm="",
            n=3,
        )
    )

    body = "\n".join(diff_lines[:MAX_DIFF_LINES])
    truncated = len(diff_lines) > MAX_DIFF_LINES
    tail = (
        f"\n（差异过长，仅显示前 {MAX_DIFF_LINES} 行，共 {len(diff_lines)} 行）"
        if truncated
        else ""
    )

    return (
        f"快照不一致：{target}\n"
        f"{body}{tail}\n"
        f"若本次变更是有意的，请设置 {UPDATE_ENV_VAR}=1 重跑以重新生成基线，"
        "并人工复核新基线；"
        "若变更并非有意，说明改动破坏了确定性或产物结构，请先修复再更新基线"
    )


def assert_snapshot(actual: dict, name: str, snapshot_dir: Path) -> None:
    """把实际产物与快照基线做深比较。

    行为:
        - 设置了 CEP_UPDATE_SNAPSHOT=1：写入本次产物并正常通过（基线缺失或有意更新）；
        - 未设置该变量且基线缺失：判定用例失败，提示如何生成基线；
        - 未设置该变量且基线存在并与产物深相等：用例通过；
        - 未设置该变量且基线存在但内容不同：抛 AssertionError，附带逐行差异。

    参数:
        actual: 本次产物的字典形式，通常是 model_dump(mode="json") 的结果。
        name: 快照名，决定基线文件名（不含后缀）。
        snapshot_dir: 基线目录，测试中由 snapshot_dir fixture 指向 tests/snapshots。

    异常:
        Failed: 基线缺失且未显式要求重新生成。
        AssertionError: 实际产物与基线不一致。
    """

    directory = Path(snapshot_dir)
    target = directory / f"{name}{SNAPSHOT_SUFFIX}"

    if _update_requested():
        directory.mkdir(parents=True, exist_ok=True)
        target.write_text(_dump(actual), encoding="utf-8")
        return

    if not target.is_file():
        pytest.fail(
            f"快照基线缺失：{target}。"
            f"首次生成或有意更新时请设置 {UPDATE_ENV_VAR}=1 重跑",
            pytrace=False,
        )

    try:
        expected = json.loads(target.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise AssertionError(
            f"快照基线不是合法的 JSON：{target}（{exc}）。"
            f"基线文件被手工改动或写入中断，请设置 {UPDATE_ENV_VAR}=1 重跑一次以重新生成"
        ) from exc

    if expected == actual:
        return

    raise AssertionError(_diff_message(expected, actual, target))

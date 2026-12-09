"""评测集装载（cep.eval.loader）。

评测集是配置，因此装载路径与 Spec、规则集、目录资产完全一致：读文件、解析 YAML、
交给 pydantic 做结构校验，任何一步失败都翻译成统一错误码 SPEC_VERSION_INVALID。
评测集读不出来时不能「空跑一遍」，那会产出一份看起来通过、实际一条都没执行的
报告，比直接报错危险得多。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Final

import yaml
from pydantic import ValidationError

from ..core.errors import CEPError, CEPErrorCode
from .models import EvalSuite

__all__ = ["SUITE_SUFFIXES", "load_suite"]

#: 评测集允许的后缀。与 Spec 装载器保持一致，兼容 Windows 上常见的短后缀。
SUITE_SUFFIXES: Final[tuple[str, ...]] = (".yaml", ".yml")


def _single_line(text: object) -> str:
    """把可能是多行的 pydantic 报错压成一行，便于在命令行里一眼读完。"""

    return " ".join(str(text).split())


def _translate(exc: ValidationError) -> str:
    """把 pydantic 的逐条字段错误汇总成中文说明。

    只取 loc 与 message 两项：前者定位到字段，后者说明为什么不合法。带原文的
    input 与 url 对使用者没有帮助，反而会把一行报错撑成十几行。
    """

    parts: list[str] = []
    for item in exc.errors():
        location = ".".join(str(part) for part in item.get("loc", ()) if part != "body")
        message = _single_line(item.get("msg", ""))
        parts.append(f"{location or '（顶层）'}：{message}")
    return "；".join(parts) if parts else _single_line(exc)


def load_suite(path: Path) -> EvalSuite:
    """装载并校验一份评测集。

    参数:
        path: 评测集 YAML 文件路径。

    返回:
        校验通过的 EvalSuite。

    异常:
        CEPError: 文件不存在、不可读、不是合法 YAML、顶层不是映射，
            或结构不符合 EvalSuite 契约（错误码统一为 SPEC_VERSION_INVALID）。
    """

    suite_path = Path(path)
    if not suite_path.is_file():
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"评测集文件不存在：{suite_path}。"
            "评测集是配置，缺文件时不能空跑，否则会产出一份一条都没执行的通过报告",
            details={"path": str(suite_path), "reason": "suite_not_found"},
        )

    try:
        text = suite_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"评测集文件无法读取：{suite_path}（{exc.strerror or exc}）",
            details={"path": str(suite_path), "reason": "read_failed"},
        ) from exc

    try:
        payload: Any = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"评测集不是合法的 YAML：{suite_path}（{_single_line(exc)}）。"
            "请修正缩进或引号后重新装载",
            details={"path": str(suite_path), "reason": "yaml_syntax_error"},
        ) from exc

    if not isinstance(payload, dict):
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"评测集 {suite_path} 的顶层必须是键值映射，"
            f"当前解析结果为 {type(payload).__name__}。"
            "空文件或列表都无法声明评测集的身份与用例",
            details={"path": str(suite_path), "reason": "top_level_not_mapping"},
        )

    try:
        return EvalSuite.model_validate(payload)
    except ValidationError as exc:
        raise CEPError(
            CEPErrorCode.SPEC_VERSION_INVALID,
            f"评测集结构校验失败：{suite_path}。{_translate(exc)}",
            details={
                "path": str(suite_path),
                "reason": "schema_invalid",
                "errors": _translate(exc),
            },
        ) from exc

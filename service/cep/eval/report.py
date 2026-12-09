"""评测报告渲染（cep.eval.report）。

两种输出形态，服务两类读者：

    render_text  给人看。一条用例一行，行首是判定，行尾是耗时；未通过的用例在
                 同一行后面追加差异说明。固定「一条用例一行」是为了让终端输出
                 能与 CI 日志、评审记录逐行对照，多行报错会把这种对照关系打散。
    render_json  给机器看。字段与 EvalRun 完全一致（model_dump 为 json 模式），
                 中文原样输出，缩进两格，可直接交给 jq 或 json.tool。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import json

from .models import EvalRun

__all__ = ["render_text", "render_json"]

#: 判定前缀的列宽。三种状态宽度不同（passed 与 failed 同为六字符，error 为五字符），
#: 统一补齐后用例标识才能从同一列开始。
_STATUS_WIDTH: int = 9

#: 用例标识列宽。评测集内标识形如 AT-001，留七列足够，超长时自然撑开不截断。
_CASE_ID_WIDTH: int = 7

#: 用例类型列宽。最长的是 permission_denied（十七字符），留十八列即可对齐。
_TYPE_WIDTH: int = 18

#: 耗时列宽。
_LATENCY_WIDTH: int = 5


def render_text(run: EvalRun) -> str:
    """渲染终端可读的中文报告。

    参数:
        run: 一次评测的完整结果。

    返回:
        多行文本，最后一行为汇总行「评测完成: N 通过, M 失败, K 错误 | 门禁: ...」。
    """

    lines: list[str] = [
        f"评测集 {run.suite_name}@{run.suite_version} | run_id {run.run_id}",
    ]

    for result in run.results:
        case_type = str(result.expected.get("type") or "-")
        prefix = f"[{result.status}]".ljust(_STATUS_WIDTH)
        line = (
            f"{prefix}{result.case_id:<{_CASE_ID_WIDTH}}"
            f"{case_type:<{_TYPE_WIDTH}}"
            f"{result.latency_ms:>{_LATENCY_WIDTH}}ms"
        )
        # 通过的用例只报耗时；未通过的必须把差异摆在同一行，读报告的人不需要
        # 再去翻 JSON 才知道差在哪里。
        if result.status != "passed" and result.detail:
            line = f"{line}  {result.detail}"
        lines.append(line)

    gate = "通过" if run.gate_passed else "未通过"
    lines.append(
        f"评测完成: {run.passed} 通过, {run.failed} 失败, {run.errors} 错误"
        f" | 门禁: {gate}"
    )
    return "\n".join(lines)


def render_json(run: EvalRun) -> str:
    """渲染 JSON 报告。

    参数:
        run: 一次评测的完整结果。

    返回:
        合法 JSON 文本。中文不转义（ensure_ascii 为 False），缩进两格。
    """

    return json.dumps(run.model_dump(mode="json"), ensure_ascii=False, indent=2)

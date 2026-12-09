"""CEP 基线评测（cep.eval）：把评测集从纸面变成可执行的回归门禁。

本包补齐 09 文档 W6 的出口条件之一：基线评测集此前只是配置，没有任何执行器，
因此「基线评测集」这件事只停留在纸面，没有回归保护。现在：

    load_suite(path)                     装载并校验评测集（YAML 即配置）；
    plan_case(case, pipeline)            按用例类型构造执行条件（scope 与关键度都从配置推导）；
    EvalRunner(...).run(suite, run_id)   逐条执行、如实判定、并把每条记录写进 Manifest 账本；
    append_run / read_runs               把 EvalRun 追加进评测账本并可回读；
    render_text / render_json            终端中文报告与 JSON 报告。

对外一律从本包导入，不要依赖子模块路径：

    from cep.eval import EvalRunner, load_suite, render_text

本包刻意不做的三件事：

    1. 不迁就实现改期望。期望与实测不符时判 failed 并同时给出两侧，这正是评测的
       价值；为了让报告变绿去放宽断言，等于把回归保护换成自我安慰。
    2. 不伪造可执行的用例。当前 MCP 度量口径下 metric_conflict 场景不可构造，
       该用例显式记 error 并写明原因，不拼一个碰巧能通过的用例凑满四条。
    3. 不引入随机标识。bundle_id、manifest_id、route_id 全部由 run_id 与用例标识
       派生，同一 run_id 重跑得到同一组标识，账本才能回指与复现。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from .ledger import (
    EVAL_RUNS_DIRNAME,
    MANIFESTS_DIRNAME,
    append_run,
    check_run_id,
    eval_runs_root,
    ledger_path,
    read_runs,
)
from .loader import SUITE_SUFFIXES, load_suite
from .models import (
    CASE_STATUSES,
    CASE_TYPES,
    EVAL_API_VERSION,
    EVAL_KIND,
    EXPECT_STATUSES,
    CaseResult,
    EvalCase,
    EvalRun,
    EvalSuite,
    SuiteMetadata,
)
from .report import render_json, render_text
from .runner import (
    EVAL_AGENT_ID,
    EVAL_PRINCIPAL_REF,
    EXPECTED_METRIC_CONFLICT_NOTE,
    CasePlan,
    EvalRunner,
    plan_case,
)

__all__ = [
    # 模型
    "EvalCase",
    "EvalSuite",
    "SuiteMetadata",
    "CaseResult",
    "EvalRun",
    # 常量
    "EVAL_API_VERSION",
    "EVAL_KIND",
    "CASE_TYPES",
    "CASE_STATUSES",
    "EXPECT_STATUSES",
    "EXPECTED_METRIC_CONFLICT_NOTE",
    "EVAL_AGENT_ID",
    "EVAL_PRINCIPAL_REF",
    "SUITE_SUFFIXES",
    "EVAL_RUNS_DIRNAME",
    "MANIFESTS_DIRNAME",
    # 装载
    "load_suite",
    # 执行
    "EvalRunner",
    "CasePlan",
    "plan_case",
    # 报告
    "render_text",
    "render_json",
    # 账本
    "append_run",
    "read_runs",
    "ledger_path",
    "eval_runs_root",
    "check_run_id",
]

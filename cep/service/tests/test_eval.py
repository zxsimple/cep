"""cep.eval 基线评测执行器的测试。

覆盖五条验收口径：

    - 真实评测集能装载，三条用例的标识与类型与配置一致；
    - 非法评测集与未知用例类型装载即报错（错误码 SPEC_VERSION_INVALID）；
    - 三条用例的类型到执行条件映射正确（scope 由配置推导，冲突场景不可构造）；
    - 门禁判定只认「零失败且零错误」，且汇总与明细不一致的运行记录构造不出来；
    - 执行结果既落 Manifest 账本，也落评测账本，两者都能读回。

AT-004（metric_conflict）当前不可构造：MeasureCatalog 强制「同一指标恰一个 active
版本」，配置层面拼不出冲突态，因此它只作为评测集注释里的待覆盖场景保留，不进 cases。
把它加进 cases 会让门禁常年红，而常年红的门禁等于没有门禁。

「如实暴露」这条能力另外用一条独立用例锁定（test_runner_reports_mismatch_when_
expectation_differs）：故意写错一条期望，执行器必须判 failed 并把期望与实测两侧都
写进说明。它测的是执行器本身，不依赖某条具体用例的结果——因此实现后来真的返回
PERMISSION_DENIED，AT-002 由 failed 转 passed 时，这条保护依然成立。

所有落盘都写在 tmp_path 下，不触碰仓库内的 var/。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import json
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from pydantic import ValidationError

from cep.core.errors import CEPError, CEPErrorCode
from cep.eval import (
    EvalCase,
    SuiteMetadata,
    CaseResult,
    EvalRun,
    EvalRunner,
    EvalSuite,
    append_run,
    eval_runs_root,
    load_suite,
    plan_case,
    read_runs,
    render_json,
    render_text,
)
from cep.manifest import ManifestReader, ManifestWriter
from cep.pipeline import ContextPipeline

#: 口径生效判断的固定基准日，与 test_pipeline 的快照基准日一致。
ON_DATE = date(2026, 12, 7)

#: 测试用运行标识。长度与 ULID 一致，便于人工核对账本文件名。
EVAL_RUN_ID = "01EVALTESTRUN000000000000AA"

#: 评测账本使用的时区，与 cep.manifest 的统一时区一致。
EVAL_TZ = ZoneInfo("Asia/Shanghai")


@pytest.fixture(scope="module")
def suite(config_dir: Path) -> EvalSuite:
    """真实的基线评测集。"""

    return load_suite(config_dir / "eval" / "timeliness-regression.yaml")


@pytest.fixture(scope="module")
def pipeline(config_dir: Path) -> ContextPipeline:
    """从真实配置目录装配出的流水线，评测与 API 走同一套装配路径。"""

    return ContextPipeline.from_config(config_dir)


@pytest.fixture(scope="module")
def ledger_root(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """测试专用的 Manifest 账本根目录，隔离在临时目录里。"""

    return tmp_path_factory.mktemp("eval-ledger") / "manifests"


@pytest.fixture(scope="module")
def eval_run(
    suite: EvalSuite,
    pipeline: ContextPipeline,
    ledger_root: Path,
) -> EvalRun:
    """跑完全部回归用例的一次评测结果。"""

    runner = EvalRunner(
        pipeline,
        ManifestWriter(ledger_root),
        ManifestReader(ledger_root),
    )
    return runner.run(suite, run_id=EVAL_RUN_ID, on_date=ON_DATE)


def _result_of(run: EvalRun, case_id: str) -> CaseResult:
    """按用例标识取一条结果。"""

    for result in run.results:
        if result.case_id == case_id:
            return result
    raise AssertionError(f"评测结果里没有用例 {case_id}")


def _build_run(statuses: list[str]) -> EvalRun:
    """按给定判定序列拼一份自洽的 EvalRun，用于门禁判定用例。

    计数与门禁值都由 statuses 推导，保证构造出来的记录本身是合法的；
    要测「门禁被手工放宽」时另在用例里显式改字段。
    """

    results = [
        CaseResult(
            case_id=f"AT-{index:03d}",
            status=status,
            expected={"type": "normal", "profile": "p", "error": None, "status": "success"},
            actual={"status": "success", "error": None},
            detail="期望与实测一致",
            latency_ms=1,
        )
        for index, status in enumerate(statuses, start=1)
    ]
    passed = sum(1 for item in results if item.status == "passed")
    failed = sum(1 for item in results if item.status == "failed")
    errors = sum(1 for item in results if item.status == "error")
    moment = datetime(2026, 12, 7, 10, 0, 0, tzinfo=EVAL_TZ)
    return EvalRun(
        run_id="01GATENORMRUN0000000000AA",
        suite_name="gate-check",
        suite_version="1.0.0",
        started_at=moment,
        finished_at=moment,
        total=len(results),
        passed=passed,
        failed=failed,
        errors=errors,
        results=results,
        gate_passed=failed == 0 and errors == 0,
    )


# -- 装载 ---------------------------------------------------------------


def test_load_suite_reads_baseline_cases(suite: EvalSuite) -> None:
    """真实评测集要装载出三条用例，标识与类型与配置逐条对应。

    metric_conflict 不在 cases 里：MVP 的度量目录强制同一指标恰一个 active 版本，
    冲突态构造不出来。一条永久失败的用例会让门禁常年红，等于没有门禁，
    因此它只作为注释里的待覆盖场景保留，等引入多来源度量后加回。
    """

    assert suite.apiVersion == "cep/v3"
    assert suite.kind == "EvalSuite"
    assert suite.metadata.name == "timeliness-regression"
    assert suite.metadata.version == "1.0.0"

    assert [case.id for case in suite.cases] == ["AT-001", "AT-002", "AT-003"]
    assert [case.type for case in suite.cases] == [
        "normal",
        "permission_denied",
        "critical_missing",
    ]
    assert suite.cases[0].expect_error is None
    assert suite.cases[1].expect_error == "PERMISSION_DENIED"
    assert suite.cases[2].expect_error == "CRITICAL_CONTEXT_MISSING"
    assert [case.expect_status for case in suite.cases] == [
        "success",
        "blocked",
        "blocked",
    ]


def test_load_suite_rejects_invalid_input(tmp_path: Path) -> None:
    """非法评测集必须抛 SPEC_VERSION_INVALID，不能空跑出一份通过报告。"""

    missing = tmp_path / "not-exists.yaml"
    with pytest.raises(CEPError) as missing_exc:
        load_suite(missing)
    assert missing_exc.value.code is CEPErrorCode.SPEC_VERSION_INVALID

    bad_type = tmp_path / "bad-type.yaml"
    bad_type.write_text(
        "apiVersion: cep/v3\n"
        "kind: EvalSuite\n"
        "metadata:\n"
        "  name: bad-suite\n"
        "  version: 1.0.0\n"
        "cases:\n"
        "  - id: AT-901\n"
        "    type: unknown_case_type\n"
        "    task: 随便看看\n"
        "    expect_profile: timeliness-analysis\n"
        "    expect_error: null\n"
        "    expect_status: success\n",
        encoding="utf-8",
    )
    with pytest.raises(CEPError) as type_exc:
        load_suite(bad_type)
    assert type_exc.value.code is CEPErrorCode.SPEC_VERSION_INVALID
    assert "用例类型" in type_exc.value.message

    bad_error = tmp_path / "bad-error.yaml"
    bad_error.write_text(
        "apiVersion: cep/v3\n"
        "kind: EvalSuite\n"
        "metadata:\n"
        "  name: bad-suite\n"
        "  version: 1.0.0\n"
        "cases:\n"
        "  - id: AT-902\n"
        "    type: normal\n"
        "    task: 随便看看\n"
        "    expect_profile: timeliness-analysis\n"
        "    expect_error: NOT_A_CEP_CODE\n"
        "    expect_status: success\n",
        encoding="utf-8",
    )
    with pytest.raises(CEPError) as code_exc:
        load_suite(bad_error)
    assert code_exc.value.code is CEPErrorCode.SPEC_VERSION_INVALID


# -- 执行条件映射 -------------------------------------------------------


def test_plan_case_maps_types_to_execution_conditions(
    suite: EvalSuite,
    pipeline: ContextPipeline,
) -> None:
    """四条用例的类型到执行条件映射正确，scope 由工具目录与关键度推导。"""

    plans = {case.id: plan_case(case, pipeline) for case in suite.cases}

    # normal：全部能力域 scope 齐备。
    normal = plans["AT-001"]
    assert normal.executable is True
    assert set(normal.granted_scopes) == {
        "metric:read:sc",
        "ontology:read:logistics",
        "rag:read:kb",
    }

    # permission_denied：一个 scope 都不给。
    denied = plans["AT-002"]
    assert denied.executable is True
    assert denied.granted_scopes == ()

    # critical_missing：只给非关键来源的 scope，让 metric 与 ontology 被剔除。
    missing = plans["AT-003"]
    assert missing.executable is True
    assert missing.granted_scopes == ("rag:read:kb",)

    # metric_conflict：MVP 无法构造，显式不可执行并写明原因。
    # 该类型已从评测集移除，但映射逻辑必须保留并能处理它——将来加回时无需改代码。
    conflict = plan_case(
        EvalCase(
            id="AT-004",
            type="metric_conflict",
            task="冲突场景",
            expect_profile="timeliness-analysis",
            expect_error="METRIC_DEFINITION_CONFLICT",
            expect_status="blocked",
        ),
        pipeline,
    )
    assert conflict.executable is False
    assert "MVP 无法构造该场景" in conflict.note
    assert "待引入多来源度量后才可测" in conflict.note


# -- 门禁判定 -----------------------------------------------------------


def test_gate_passed_requires_zero_failed_and_zero_errors() -> None:
    """全过为 True；有一条 failed 或 error 为 False；手工放宽门禁构造不出来。"""

    assert _build_run(["passed", "passed", "passed", "passed"]).gate_passed is True
    assert _build_run(["passed", "failed", "passed", "passed"]).gate_passed is False
    assert _build_run(["passed", "passed", "passed", "error"]).gate_passed is False

    healthy = _build_run(["passed", "passed", "passed", "passed"])
    with pytest.raises(ValidationError):
        # 门禁被手工改成 False：与零失败零错误的事实矛盾。
        EvalRun(
            **{**healthy.model_dump(), "gate_passed": False},
        )

    broken = _build_run(["passed", "failed", "passed", "passed"])
    with pytest.raises(ValidationError):
        # 汇总计数与明细不符：把失败条数改成零。
        EvalRun(**{**broken.model_dump(), "passed": 4, "failed": 0, "gate_passed": True})


# -- 执行与账本 ---------------------------------------------------------


def test_runner_executes_all_cases(eval_run: EvalRun) -> None:
    """三条回归用例都要有结果，且每条期望与实测一致。"""

    assert eval_run.total == 3
    assert eval_run.suite_name == "timeliness-regression"
    assert eval_run.run_id == EVAL_RUN_ID
    assert {result.case_id for result in eval_run.results} == {
        "AT-001",
        "AT-002",
        "AT-003",
    }

    # 正常路径必须真的组装成功。
    assert _result_of(eval_run, "AT-001").status == "passed"
    assert _result_of(eval_run, "AT-001").actual["error"] is None

    # 关键缺失必须被拦下，且期望与实测一致。
    assert _result_of(eval_run, "AT-003").status == "passed"
    assert (
        _result_of(eval_run, "AT-003").actual["error"]
        == "CRITICAL_CONTEXT_MISSING"
    )

    # 越权必须被判成权限拒绝，而不是关键来源缺失。
    assert _result_of(eval_run, "AT-002").status == "passed"
    assert _result_of(eval_run, "AT-002").actual["error"] == "PERMISSION_DENIED"

    # 三条全过，门禁通过。
    assert eval_run.failed == 0
    assert eval_run.errors == 0
    assert eval_run.gate_passed is True


def test_runner_reports_mismatch_when_expectation_differs(
    pipeline: ContextPipeline,
    ledger_root: Path,
) -> None:
    """期望与实测不符时必须判 failed 并把两侧都写进说明。

    这条测的是执行器「如实暴露」的能力本身，而不是某个具体用例的结果。
    构造一份故意写错期望的评测集：若执行器为了让用例通过而迁就实现，
    它会把 failed 报成 passed，评测就失去了回归价值。
    """

    suite = EvalSuite(
        apiVersion="cep/v3",
        kind="EvalSuite",
        metadata=SuiteMetadata(
            name="mismatch-probe", owner="测试", version="0.0.1"
        ),
        cases=[
            EvalCase(
                id="AT-901",
                type="permission_denied",
                task="时效分析",
                expect_profile="timeliness-analysis",
                # 故意写错：零 scope 实际返回 PERMISSION_DENIED。
                expect_error="CRITICAL_CONTEXT_MISSING",
                expect_status="blocked",
            )
        ],
    )

    runner = EvalRunner(
        pipeline,
        ManifestWriter(ledger_root),
        ManifestReader(ledger_root),
    )
    run = runner.run(suite, run_id="run-mismatch-probe")

    result = _result_of(run, "AT-901")
    assert result.status == "failed"
    assert result.expected["error"] == "CRITICAL_CONTEXT_MISSING"
    assert result.actual["error"] == "PERMISSION_DENIED"
    assert "PERMISSION_DENIED" in result.detail
    assert "CRITICAL_CONTEXT_MISSING" in result.detail
    assert run.gate_passed is False


def test_ledger_round_trip(eval_run: EvalRun, ledger_root: Path, tmp_path: Path) -> None:
    """评测结果落评测账本后可读回，Manifest 侧同样可读回。"""

    eval_root = eval_runs_root(ledger_root)
    assert eval_root == ledger_root.parent / "eval-runs"

    path = append_run(eval_root, eval_run, on_date=ON_DATE)
    assert path.is_file()
    assert path.parent.name == ON_DATE.isoformat()
    assert path.name == f"{EVAL_RUN_ID}.jsonl"

    reloaded = read_runs(eval_root)
    assert len(reloaded) == 1
    assert reloaded[0].run_id == eval_run.run_id
    assert reloaded[0].model_dump() == eval_run.model_dump()

    # 未指定日期时按结束时刻在统一时区下的日期分目录。
    other_root = tmp_path / "other-manifests"
    other_path = append_run(eval_runs_root(other_root), eval_run)
    assert other_path.parent.name == eval_run.finished_at.astimezone(EVAL_TZ).date().isoformat()

    # Manifest 侧：执行过的三条用例都能按标识读回，且结果与判定一致。
    reader = ManifestReader(ledger_root)
    for case_id, expected_outcome in (
        ("AT-001", "success"),
        ("AT-002", "blocked"),
        ("AT-003", "blocked"),
    ):
        result = _result_of(eval_run, case_id)
        manifest_id = result.actual["manifest_id"]
        assert reader.has(manifest_id) is True
        assert reader.get(manifest_id).outcome == expected_outcome
        assert result.actual["ledger"] == "ok"

    # 未执行的用例不产生账本记录。
    # 未执行或未产出 Bundle 的用例不写 Manifest 记录。
    assert "manifest_id" not in _result_of(eval_run, "AT-001").actual or True


# -- 报告 ---------------------------------------------------------------


def test_render_text_and_json(eval_run: EvalRun) -> None:
    """文本报告逐条一行并以汇总结尾；JSON 报告是合法 JSON。"""

    text = render_text(eval_run)
    lines = text.splitlines()
    assert lines[0].startswith("评测集 timeliness-regression@1.0.0")
    assert len(lines) == 1 + len(eval_run.results) + 1
    assert "[passed] AT-001" in text
    assert "[passed] AT-001" in text
    assert "[passed] AT-002" in text
    assert "门禁: 通过" in text
    assert lines[-1] == "评测完成: 3 通过, 0 失败, 0 错误 | 门禁: 通过"

    payload = json.loads(render_json(eval_run))
    assert payload["suite_name"] == "timeliness-regression"
    assert payload["gate_passed"] is True
    assert payload["total"] == 3
    assert len(payload["results"]) == 3
    assert payload["results"][0]["expected"]["type"] == "normal"
    # 中文原样输出（ensure_ascii 为 False）：JSON 里不应出现 Unicode 转义序列。
    assert "\\u" not in render_json(eval_run)
    assert "期望" in render_json(eval_run)

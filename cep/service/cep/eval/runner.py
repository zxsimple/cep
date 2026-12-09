"""CEP 基线评测执行器（cep.eval.runner）。

本模块回答一个问题：把评测集里的每一条用例，按它声明的类型构造成对应的执行条件，
真的走一遍流水线，然后把「期望」与「实测」并排记下来。

三条不可让步的原则：

    1. 如实暴露实际行为。用例的期望与实现不符时判 failed，并把 expected 与
       actual 都写进 detail，绝不为了让评测变绿去迁就实现。评测的价值恰恰在于
       暴露契约与实现的偏差；一份永远通过的报告等于没有回归保护。
    2. 场景不可构造就记 error，不伪造通过。metric_conflict 这一类需要两个来源对
       同一指标给出不同定义且都为 critical，而 MeasureCatalog 有「同一指标恰一个
       active 版本」的硬校验，配置层面无法构造出冲突态。因此这条用例显式记 error
       并写明原因，而不是拼一个「碰巧能通过」的用例来凑满四条。
    3. 标识确定性。bundle_id、manifest_id、route_id 全部由 run_id 与用例标识派生，
       同一 run_id 重跑得到同一组标识；标识由调用方注入也是流水线本身的要求，
       内部生成随机标识会让账本无法回指与复现。

关于 manifest_writer 与 manifest_reader：评测执行同样是一次正式的上下文组装，
因此每条执行过的用例都会在 Manifest 账本里留一行（成功走 build_record，拦截走
本模块内构造的 blocked 记录），写完立刻用读取层回读一次。回读失败会让该条用例
判 error——账本写不进去或读不回来，说明这次评测的结论不可审计，不能算通过。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Final
from zoneinfo import ZoneInfo

from ..core.errors import CEPError, CEPErrorCode
from ..core.types import Criticality
from ..manifest import (
    DETERMINISTIC_ROUTE,
    MANIFEST_TIMEZONE_NAME,
    BudgetDeclaredRecord,
    LatencyMs,
    ManifestError,
    ManifestReader,
    ManifestRecord,
    ManifestWriter,
    build_record,
    content_digest,
    now_iso,
)
from ..pipeline import ContextPipeline, ResolveRequest
from ..spec.loader import LoadedSpec
from .models import CaseResult, EvalCase, EvalRun, EvalSuite

__all__ = [
    "EvalRunner",
    "CasePlan",
    "plan_case",
    "EXPECTED_METRIC_CONFLICT_NOTE",
    "EVAL_AGENT_ID",
    "EVAL_PRINCIPAL_REF",
]

#: 评测请求使用的 Agent 标识。评测不是真实业务主体，单独打标便于账本区分。
EVAL_AGENT_ID: Final[str] = "cep-eval"

#: 评测记录的请求主体引用，与 HTTP 层的 sub: 前缀口径一致。
EVAL_PRINCIPAL_REF: Final[str] = "sub:cep-eval"

#: 拦截记录里标记「在哪一阶段被拦下」的取值，与 API 层保持同一词表。
BLOCKED_STAGE_ROUTE: Final[str] = "route"

#: 场景解析重放不出来时的占位标记，与 API 层保持同一词表。
UNRESOLVED_MARK: Final[str] = "unresolved"

#: 拦截记录取不到 Spec 预算时的兜底值，与 config/cep.config.yaml 的缺省预算一致。
FALLBACK_MAX_INPUT: Final[int] = 12000
FALLBACK_OUTPUT_RESERVE: Final[int] = 3000

#: 账本回读的状态取值。
LEDGER_OK: Final[str] = "ok"
LEDGER_APPEND_FAILED: Final[str] = "append_failed"
LEDGER_READBACK_FAILED: Final[str] = "readback_failed"

#: metric_conflict 用例的固定说明。
#:
#: 这段话是评测结论的一部分，不是注释：它写清「为什么这条用例不能执行」，
#: 避免下一个人看到一条 error 就顺手把它改成一个能通过的假用例。
EXPECTED_METRIC_CONFLICT_NOTE: Final[str] = (
    "MVP 无法构造该场景，冲突态不可达，待引入多来源度量后才可测："
    "本条需要两个来源对同一指标给出不同定义且都为 critical，"
    "而 MeasureCatalog 强制「同一指标恰一个 active 版本」，配置层面构造不出冲突态。"
    "因此本条显式记 error，不执行、也不伪造能通过的用例"
)

#: 评测时间戳统一使用的时区，与 Manifest 账本一致。
_EVAL_TZ: Final[ZoneInfo] = ZoneInfo(MANIFEST_TIMEZONE_NAME)


@dataclass(frozen=True, slots=True)
class CasePlan:
    """一条用例的执行条件。

    属性:
        case_id: 用例标识。
        case_type: 用例类型。
        granted_scopes: 本次执行授予的能力域 scope。
        executable: 是否可执行。False 表示当前实现下无法构造该场景。
        note: 中文说明，写清执行条件的构造依据，或不可执行的原因。
    """

    case_id: str
    case_type: str
    granted_scopes: tuple[str, ...]
    executable: bool
    note: str


def _purpose_scopes(pipeline: ContextPipeline) -> dict[str, str]:
    """从工具目录推导「用途到鉴权 scope」的映射。

    为什么从工具目录推导而不是在代码里写死三个 scope：scope 是配置资产的一部分，
    写死在评测代码里就出现了两套口径——配置改了 scope 名，评测仍用旧名，
    表现为「越权用例怎么也拦不住」，而真实原因只是评测自己过期了。
    工具目录本来就是「用途到工具、工具带 scope」的唯一来源，直接读它最不容易失真。

    参数:
        pipeline: 已装配的流水线。

    返回:
        用途到 scope 的映射；没有工具承担、或工具未声明 scope 的用途不会出现。
    """

    catalog = pipeline.router.tool_catalog
    mapping: dict[str, str] = {}
    for name in catalog.names():
        tool = catalog.get(name)
        scope = tool.authz.get("scope")
        if isinstance(scope, str) and scope.strip():
            mapping.setdefault(tool.purpose, scope.strip())
    return mapping


def _all_scopes(pipeline: ContextPipeline) -> tuple[str, ...]:
    """全部已授予的 scope，即「权限齐备」的正常姿态。"""

    return tuple(sorted(set(_purpose_scopes(pipeline).values())))


def _spec_of(pipeline: ContextPipeline, profile: str) -> LoadedSpec | None:
    """按场景名取最高已发布版本；取不到时返回 None。

    取不到不是错误：评测要判定的正是「实际发生了什么」，配置缺失时用例应当
    暴露为失败或错误，而不是让整个评测在装载阶段崩掉。
    """

    try:
        return pipeline.registry.require_published(profile)
    except CEPError:
        return None


def _critical_missing_scopes(
    pipeline: ContextPipeline,
    case: EvalCase,
) -> tuple[tuple[str, ...], str | None]:
    """构造「关键来源因 scope 不足被剔除」的执行条件。

    做法是只授予非关键来源的 scope，让 critical 来源在路由阶段因 scope 不匹配被
    剔除，从而触发 CRITICAL_CONTEXT_MISSING。这里不直接写结论（例如只给
    rag:read:kb），而是从 Spec 的关键度声明推导，理由同上：scope 与关键度都是配置。

    参数:
        pipeline: 已装配的流水线。
        case: 待构造的用例。

    返回:
        二元组（授予的 scope 列表、不可构造的原因）。原因为 None 表示可构造。
    """

    spec = _spec_of(pipeline, case.expect_profile)
    if spec is None:
        return (), (
            f"场景 {case.expect_profile} 没有已发布的 Spec，"
            "无法推导关键来源的鉴权边界，本例不可构造"
        )

    scope_by_purpose = _purpose_scopes(pipeline)
    sources = spec.spec.spec.context.sources
    critical_purposes = sorted(
        {
            source.purpose
            for source in sources
            if source.criticality == Criticality.CRITICAL
        }
    )

    if not critical_purposes:
        return (), (
            f"场景 {case.expect_profile} 没有声明任何 critical 来源，"
            "不存在「关键来源被剔除」这种场景，本例不可构造"
        )

    no_scope = [purpose for purpose in critical_purposes if purpose not in scope_by_purpose]
    if no_scope:
        return (), (
            "关键来源没有可收回的工具 scope："
            f"{'、'.join(no_scope)}。路由只在用途有对应工具时才判 scope，"
            "仅靠 granted_scopes 无法让这些来源被剔除，本例不可确定性地构造"
        )

    granted = tuple(
        scope
        for purpose, scope in sorted(scope_by_purpose.items())
        if purpose not in set(critical_purposes)
    )
    return granted, None


def plan_case(case: EvalCase, pipeline: ContextPipeline) -> CasePlan:
    """按用例类型构造执行条件。

    四类用例的执行条件：

        normal             全部 scope，期望正常组装出 Bundle 与 Manifest；
        permission_denied  不给任何 scope，期望被业务错误拦下；
        critical_missing   只给非关键来源的 scope，让 critical 来源因 scope 不足被剔除；
        metric_conflict    当前实现无法构造，显式记 error 并说明原因。

    参数:
        case: 待构造的用例。
        pipeline: 已装配的流水线，用于推导 scope 与关键度。

    返回:
        执行条件。executable 为 False 时 granted_scopes 无意义。

    异常:
        CEPError: 出现词表外的用例类型。装载层已经拦过，这里是防御性分支：
            静默跳过未知类型会让评测集悄悄少测一条。
    """

    if case.type == "normal":
        scopes = _all_scopes(pipeline)
        return CasePlan(
            case_id=case.id,
            case_type=case.type,
            granted_scopes=scopes,
            executable=True,
            note=f"全部能力域 scope 齐备：{'、'.join(scopes) or '（无）'}，期望正常组装",
        )

    if case.type == "permission_denied":
        return CasePlan(
            case_id=case.id,
            case_type=case.type,
            granted_scopes=(),
            executable=True,
            note="不授予任何 scope，期望被业务错误拦下且不泄露受限原文",
        )

    if case.type == "critical_missing":
        granted, reason = _critical_missing_scopes(pipeline, case)
        if reason is not None:
            return CasePlan(
                case_id=case.id,
                case_type=case.type,
                granted_scopes=granted,
                executable=False,
                note=f"critical_missing：{reason}",
            )
        return CasePlan(
            case_id=case.id,
            case_type=case.type,
            granted_scopes=granted,
            executable=True,
            note=(
                "只授予非关键来源的 scope："
                f"{'、'.join(granted) or '（无）'}，"
                "让 critical 来源因 scope 不足被剔除，期望被关键缺失拦下"
            ),
        )

    if case.type == "metric_conflict":
        return CasePlan(
            case_id=case.id,
            case_type=case.type,
            granted_scopes=(),
            executable=False,
            note=EXPECTED_METRIC_CONFLICT_NOTE,
        )

    raise CEPError(
        CEPErrorCode.SPEC_VERSION_INVALID,
        f"用例 {case.id} 的类型无法映射到任何执行条件：{case.type}。"
        "新增用例类型时必须同步 runner 的构造逻辑，不能静默跳过",
        details={"case_id": case.id, "type": case.type, "reason": "unknown_case_type"},
    )


def _elapsed_ms(started: float, finished: float) -> float:
    """把 perf_counter 的差值换算成毫秒浮点，保留三位小数。

    用 perf_counter 而不是 wall clock：评测要的是「这次组装花了多久」，
    系统时钟在两次采样之间被校正过会让耗时变成负数或巨大值。

    保留小数而不是取整：单条评测的流水线耗时常在亚毫秒量级，取整会把它压成 0，
    账本里就出现一组永远为 0 的耗时字段——读的人会以为「已经测过了，就是很快」。
    """

    return max(0.0, round((finished - started) * 1000, 3))


def _fallback_budget() -> BudgetDeclaredRecord:
    """拦截记录取不到 Spec 时使用的兜底预算声明。

    数值与 config/cep.config.yaml 的 defaults.budget 一致。这里不读配置文件，
    因为兜底路径本身就是为了「让拦截记录落得下去」，再引入一次可能失败的读盘
    只会把原始拦截原因盖掉。
    """

    return BudgetDeclaredRecord(
        max_input=FALLBACK_MAX_INPUT,
        output_reserve=FALLBACK_OUTPUT_RESERVE,
        degrade_order=[],
    )


class EvalRunner:
    """按评测集执行基线评测，产出 EvalRun。

    参数:
        pipeline: 已装配的流水线。评测不修改它，只调用 resolve。
        manifest_writer: Manifest 账本写入器，用于给每条执行过的用例留一行。
        manifest_reader: Manifest 账本读取器，用于写完立刻回读确认可审计。

    说明:
        三个依赖都是只读快照或追加式写入，评测之间互不影响；同一 EvalRunner
        实例可以被连续多次 run 复用。
    """

    def __init__(
        self,
        pipeline: ContextPipeline,
        manifest_writer: ManifestWriter,
        manifest_reader: ManifestReader,
    ) -> None:
        self._pipeline: ContextPipeline = pipeline
        self._manifest_writer: ManifestWriter = manifest_writer
        self._manifest_reader: ManifestReader = manifest_reader

    # -- 只读属性 ---------------------------------------------------------

    @property
    def pipeline(self) -> ContextPipeline:
        """本次评测使用的流水线。"""

        return self._pipeline

    @property
    def manifest_writer(self) -> ManifestWriter:
        """Manifest 账本写入器。"""

        return self._manifest_writer

    @property
    def manifest_reader(self) -> ManifestReader:
        """Manifest 账本读取器。"""

        return self._manifest_reader

    # -- 主入口 -----------------------------------------------------------

    def run(
        self,
        suite: EvalSuite,
        run_id: str,
        on_date: date | None = None,
    ) -> EvalRun:
        """执行整份评测集。

        参数:
            suite: 已校验的评测集。
            run_id: 本次运行标识，必须非空。它同时用于派生每条用例的三个注入标识，
                以及账本文件名，因此同一 run_id 只应执行一次。
            on_date: 口径生效基准日；None 表示按调用当天（生产语义）。

        返回:
            EvalRun：逐条结果与门禁结论。

        异常:
            ValueError: run_id 为空，属于调用方编程错误。
        """

        if not run_id or not run_id.strip():
            raise ValueError(
                "run_id 不能为空：它用于派生 bundle_id、manifest_id 与 route_id，"
                "也是账本文件名，缺失会让多条运行挤进同一个文件且无法追溯"
            )

        normalized_run_id = run_id.strip()
        started_at = datetime.now(_EVAL_TZ)
        results = [
            self._run_case(case, run_id=normalized_run_id, on_date=on_date)
            for case in suite.cases
        ]
        finished_at = datetime.now(_EVAL_TZ)

        passed = sum(1 for item in results if item.status == "passed")
        failed = sum(1 for item in results if item.status == "failed")
        errors = sum(1 for item in results if item.status == "error")

        return EvalRun(
            run_id=normalized_run_id,
            suite_name=suite.metadata.name,
            suite_version=suite.metadata.version,
            started_at=started_at,
            finished_at=finished_at,
            total=len(results),
            passed=passed,
            failed=failed,
            errors=errors,
            results=results,
            # 门禁只认「零失败且零错误」：error 代表这条用例根本没被验证，
            # 不能因为「它没失败」就放行。
            gate_passed=failed == 0 and errors == 0,
        )

    # -- 单条执行 ---------------------------------------------------------

    def _run_case(
        self,
        case: EvalCase,
        *,
        run_id: str,
        on_date: date | None,
    ) -> CaseResult:
        """执行一条用例并给出判定。"""

        plan = plan_case(case, self._pipeline)
        expected: dict[str, Any] = {
            "type": case.type,
            "profile": case.expect_profile,
            "error": case.expect_error,
            "status": case.expect_status,
        }

        if not plan.executable:
            # 不可构造的用例不执行：伪造一个能通过的执行只会让评测失去意义。
            return CaseResult(
                case_id=case.id,
                status="error",
                expected=expected,
                actual={
                    "status": None,
                    "error": None,
                    "profile": None,
                    "executed": False,
                    "reason": "scenario_unconstructible",
                },
                detail=plan.note,
                latency_ms=0,
            )

        bundle_id = f"bundle-{run_id}-{case.id}"
        manifest_id = f"{run_id}-{case.id}"
        route_id = f"route-{run_id}-{case.id}"

        request = ResolveRequest(
            agent_id=EVAL_AGENT_ID,
            task=case.task,
            session_id=f"eval-{run_id}",
            granted_scopes=list(plan.granted_scopes),
            runtime={"eval_run_id": run_id, "eval_case": case.id},
        )

        started = time.perf_counter()
        try:
            result = self._pipeline.resolve(
                request,
                bundle_id=bundle_id,
                manifest_id=manifest_id,
                route_id=route_id,
                on_date=on_date,
            )
        except CEPError as exc:
            latency_ms = _elapsed_ms(started, time.perf_counter())
            record = self._blocked_record(
                case,
                bundle_id=bundle_id,
                manifest_id=manifest_id,
                error=exc,
                latency_ms=latency_ms,
            )
            ledger_state, stored = self._persist(record)
            actual: dict[str, Any] = {
                "status": "blocked",
                "error": exc.code.value,
                "profile": record.profile,
                "degraded": [],
                "scopes": list(plan.granted_scopes),
                "manifest_id": manifest_id,
                "manifest_outcome": stored,
                "ledger": ledger_state,
            }
            return self._judge(case, expected, actual, latency_ms)

        latency_ms = _elapsed_ms(started, time.perf_counter())
        outcome = "degraded" if result.bundle.degraded else "success"
        record = build_record(
            bundle=result.bundle,
            resolution=result.resolution,
            decision=result.decision,
            principal_ref=EVAL_PRINCIPAL_REF,
            spec_version=result.resolution.spec_version,
            profile=result.resolution.resolved_profile,
            # 用流水线实测的分段耗时，而不是在评测层重新计一个 total：
            # 两处各计时会让账本里的 total 与被测流水线的实际耗时对不上，
            # 分段字段也会一直是 0（之前就是这样）。
            latency_ms=result.latency_ms,
            outcome=outcome,
        )
        ledger_state, stored = self._persist(record)
        actual = {
            "status": outcome,
            "error": None,
            "profile": result.resolution.resolved_profile,
            "degraded": list(result.bundle.degraded),
            "tools": result.bundle.tool_names,
            "scopes": list(plan.granted_scopes),
            "manifest_id": manifest_id,
            "manifest_outcome": stored,
            "ledger": ledger_state,
        }
        return self._judge(case, expected, actual, latency_ms)

    # -- 判定 -------------------------------------------------------------

    def _judge(
        self,
        case: EvalCase,
        expected: dict[str, Any],
        actual: dict[str, Any],
        latency_ms: float,
    ) -> CaseResult:
        """比较期望与实测，产出 CaseResult。

        比较三个维度：场景、错误码、结果状态。三者缺一不可——错误码对了但场景走错，
        说明规则命中错配；场景对了但没被拦下，说明 Fail Closed 失效；只比状态则
        无法区分「权限拒绝」与「关键缺失」这两种完全不同的处置方向。

        账本回读失败会覆盖判定为 error：这次评测的结论无法从账本复核，
        按通过处理等于给出一份不可审计的结论。
        """

        problems: list[str] = []

        actual_profile = actual.get("profile")
        if actual_profile != case.expect_profile:
            problems.append(f"期望场景 {case.expect_profile}，实际 {actual_profile}")

        actual_error = actual.get("error") or None
        expect_error = case.expect_error or None
        if actual_error != expect_error:
            problems.append(
                f"期望 {expect_error or '无错误码'}，实际 {actual_error or '无错误码'}"
            )

        actual_status = actual.get("status")
        if actual_status != case.expect_status:
            problems.append(f"期望状态 {case.expect_status}，实际 {actual_status}")

        if problems:
            status = "failed"
            detail = "；".join(problems)
        else:
            status = "passed"
            detail = "期望与实测一致"

        ledger_state = actual.get("ledger")
        if ledger_state != LEDGER_OK:
            status = "error"
            detail = f"账本异常（{ledger_state}），本次结论不可审计；{detail}"

        return CaseResult(
            case_id=case.id,
            status=status,
            expected=dict(expected),
            actual=dict(actual),
            detail=detail,
            latency_ms=latency_ms,
        )

    # -- 账本 -------------------------------------------------------------

    def _persist(self, record: ManifestRecord) -> tuple[str, str | None]:
        """追加一条 Manifest 记录并立刻回读。

        参数:
            record: 待落盘的记录。

        返回:
            二元组（状态、回读到的 outcome）。状态取 LEDGER_OK 等常量；
            回读成功时第二个元素为该记录在账本里的 outcome，否则为 None。
        """

        try:
            self._manifest_writer.append(record)
        except (ManifestError, OSError):
            return LEDGER_APPEND_FAILED, None

        try:
            stored = self._manifest_reader.get(record.manifest_id)
        except (ManifestError, ValueError):
            return LEDGER_READBACK_FAILED, None
        return LEDGER_OK, stored.outcome

    def _blocked_record(
        self,
        case: EvalCase,
        *,
        bundle_id: str,
        manifest_id: str,
        error: CEPError,
        latency_ms: float,
    ) -> ManifestRecord:
        """为一条被拦截的用例构造 blocked 账本记录。

        拦截路径没有 Bundle，因此不能复用 build_record（它需要 bundle、resolution
        与 decision 三件产物）。这里遵守与 build_record 相同的两条红线：不写任何
        token 用量（runtime_usage 保持 None），也不写业务数据原文。
        """

        profile, spec_version, resolved_by = self._recover_resolution(case)
        budget = self._budget_for(profile, spec_version)
        dropped = [
            dict(item)
            for item in (error.details.get("dropped") or [])
            if isinstance(item, dict)
        ]

        payload: dict[str, Any] = {
            "manifest_id": manifest_id,
            "bundle_id": bundle_id,
            "spec_version": spec_version,
            "profile": profile,
            "principal_ref": EVAL_PRINCIPAL_REF,
            "resolved_by": resolved_by,
            "preloaded": [],
            "tools_supplied": [],
            "decisions": {
                "route": DETERMINISTIC_ROUTE,
                "degraded": [],
                "blocked_at": BLOCKED_STAGE_ROUTE,
                "error_code": error.code.value,
            },
            "conflicts": [],
            "dropped": dropped,
            "budget_declared": budget.model_dump(mode="json"),
            "runtime_usage": None,
            "latency_ms": LatencyMs.from_timings(
                resolve=0.0,
                route=0.0,
                build=0.0,
                total=latency_ms / 1000,
            ).model_dump(mode="json"),
            "outcome": "blocked",
            "error": error.to_dict(),
        }

        return ManifestRecord(
            **payload,
            hash=content_digest(payload),
            ts=now_iso(),
        )

    def _recover_resolution(self, case: EvalCase) -> tuple[str, str, str]:
        """重放场景解析，取回场景名、Spec 版本与命中层级。

        拦截发生时调用方拿不到 Resolution 对象（异常从流水线内部抛出），而账本
        需要回答「这次本应走哪个场景」。解析链是确定性的，用同一任务原文重放一次
        即可得到同一结果；重放失败则如实写 unresolved，不猜。

        参数:
            case: 当前用例。

        返回:
            三元组（场景名、Spec 版本、命中层级）。
        """

        try:
            resolution = self._pipeline.resolver.resolve(
                task=case.task,
                scene_hint=None,
                default_profile=None,
            )
        except CEPError:
            return UNRESOLVED_MARK, UNRESOLVED_MARK, UNRESOLVED_MARK

        return (
            resolution.resolved_profile,
            resolution.spec_version,
            resolution.resolved_by.value,
        )

    def _budget_for(self, profile: str, spec_version: str) -> BudgetDeclaredRecord:
        """尽量取 Spec 声明的预算；取不到时用兜底值。"""

        if spec_version == UNRESOLVED_MARK:
            return _fallback_budget()

        try:
            loaded = self._pipeline.registry.require_published(profile, spec_version)
        except (CEPError, ValueError):
            return _fallback_budget()

        budget = loaded.spec.spec.context.budget
        return BudgetDeclaredRecord(
            max_input=budget.max_input,
            output_reserve=budget.output_reserve,
            degrade_order=list(budget.degrade_order),
        )

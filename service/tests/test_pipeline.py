"""cep.pipeline 五步流水线的端到端测试。

覆盖四条验收口径：

    - from_config 能从真实配置目录装配出完整流水线；
    - resolve 一次正常请求即可拿到五步产物，且 resolution 与 bundle 的版本一致；
    - 越权（未授予任何 scope）时关键来源被剔除，必须 Fail Closed；
    - 注入相同标识的同一请求两次解析，Bundle 的 model_dump(mode=json) 完全相等。

另外对三层产物各做一次快照断言，name 分别为 timeliness_bundle、
timeliness_resolution、timeliness_route_decision：基线缺失时用例失败并提示如何
生成，基线存在时逐字段深比较。快照文件是人工复核过的回归基线，任何字段结构变化
都会在这里暴露。

为什么三层都要锁：Bundle 里不含 resolved_by、corroboration、intent_candidates，
也不含 dropped 与 measure_constraints。只锁 Bundle 的话，改了打分公式或路由算法
（W2 的 G3）测试仍然全绿，字段层面的回归要等到线上才发现。Resolution 锁住场景
解析的依据链，RouteDecision 锁住来源剔除、口径版本与工具集合，二者与 Bundle 一起
才构成完整的确定性基线。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

import shutil
from datetime import date
from pathlib import Path

import pytest
import yaml

from cep.core.errors import CEPError, CEPErrorCode
from cep.pipeline import INTENT_RULES_FILENAME, ContextPipeline, ResolveRequest
from cep.resolver import ResolvedBy
from tests.snapshot_utils import assert_snapshot

#: 口径生效判断的固定基准日：两个指标在该日均已生效。
#: 固定后同一份配置在任何日历日期上产出相同结果，快照与断言不会随时间漂移。
ROUTE_DATE = date(2026, 12, 7)

#: 快照用例注入的路由标识。
#: route_id 由调用方注入而不是内部生成，它本身就是确定性的一部分：写进基线才能
#: 发现「同一请求两次解析拿到不同路由标识」这类回归，留空则等于放弃了这项保护。
SNAPSHOT_ROUTE_ID: str = "route-snapshot"

#: 零命中用例的任务文本：刻意避开规则里全部关键词与实体
#: （时效、转运、延误、滞留、华南、客诉、投诉、差评），
#: 否则用例会退化成「碰巧命中」，测不到 L4 澄清分支。
NO_HIT_TASK: str = "帮我看下今天天气怎么样，出门要不要带伞"

#: 并列最高分规则集：两条 active 规则的关键词、实体与 priority 完全相同，
#: 同一任务必然拿到相同 score，从而稳定触发 R2 的并列裁决。
#: 副本只在用例的临时目录里生成，不触碰仓库内的真实配置。
TIED_RULES_YAML: str = (
    "apiVersion: cep/v3\n"
    "kind: IntentRules\n"
    "note: 测试专用并列规则：两条规则打分相同，用于锁定并列裁决的错误码\n"
    "rules:\n"
    "  - profile: timeliness-analysis\n"
    "    status: active\n"
    "    keywords: [时效, 转运]\n"
    "    entities: []\n"
    "    priority: 100\n"
    "  - profile: complaint-analysis\n"
    "    status: active\n"
    "    keywords: [时效, 转运]\n"
    "    entities: []\n"
    "    priority: 100\n"
)

#: 四个来源对应的全部能力域 scope。
FULL_SCOPES: list[str] = [
    "metric:read:sc",
    "ontology:read:logistics",
    "rag:read:kb",
]

#: 端到端用例的任务文本：同时命中场景解析与两个指标口径。
E2E_TASK: str = "华南区域转运时效下降，异常率上升"


@pytest.fixture()
def pipeline(config_dir: Path) -> ContextPipeline:
    """从真实配置目录装配出的流水线。"""

    return ContextPipeline.from_config(config_dir)


def _pipeline_with_tied_rules(
    config_dir: Path,
    tmp_path: Path,
) -> ContextPipeline:
    """装配一条「意图规则并列最高分」的流水线。

    做法是把真实配置目录整体复制到临时目录，只改写其中的意图规则文件：
    Profile 名、Spec、度量目录、工具目录全部保持原样，因此并列裁决之外的行为
    与生产配置一致，用例不会因为一份手搓的假配置而失真。

    参数:
        config_dir: 真实配置目录，作为副本的来源。
        tmp_path: pytest 提供的临时目录，副本写在其中的 config 子目录下。

    返回:
        用改写后的规则集装配出的流水线。
    """

    copied = tmp_path / "config"
    shutil.copytree(config_dir, copied)
    (copied / "rules" / INTENT_RULES_FILENAME).write_text(
        TIED_RULES_YAML,
        encoding="utf-8",
    )
    return ContextPipeline.from_config(copied)


def _pipeline_without_measure_pin(
    config_dir: Path,
    tmp_path: Path,
) -> ContextPipeline:
    """装配一条「场景级口径不锁定版本」的流水线。

    做法与并列规则用例相同：把真实配置目录整体复制到临时目录，只去掉 Spec
    context.measures 里的 definition_version。口径仍然由场景级声明提供，
    但具体版本改为按查询日期决定，用来守住 G6 双时态（on_date 决定版本）这条路径：
    真实 Spec 把 v2.3 锁成常量之后，版本不再随日期变化，那条路径只剩这里能测。
    """

    copied = tmp_path / "config"
    shutil.copytree(config_dir, copied)
    spec_path = copied / "specs" / "timeliness-analysis" / "v1.0.0.yaml"
    raw = yaml.safe_load(spec_path.read_text(encoding="utf-8"))
    for item in raw["spec"]["context"]["measures"]:
        item.pop("definition_version", None)
    spec_path.write_text(
        yaml.safe_dump(raw, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    return ContextPipeline.from_config(copied)


@pytest.fixture()
def request_model() -> ResolveRequest:
    """具备全部 scope 的正常请求。"""

    return ResolveRequest(
        agent_id="timeliness_agent",
        task=E2E_TASK,
        session_id="session-001",
        granted_scopes=list(FULL_SCOPES),
        runtime={"injection_point": "session_start"},
    )


def test_from_config_assembles_all_components(
    pipeline: ContextPipeline,
) -> None:
    """from_config 要把注册表、规则集、三个目录与 Provider 注册表全部装配好。"""

    assert pipeline.registry.is_loaded is True
    assert pipeline.registry.list_profiles() == ["timeliness-analysis"]
    assert pipeline.registry.versions_of("timeliness-analysis") == ["1.0.0"]

    # 规则集只保留 active 规则：客诉规则是 planned，只能出现在 inactive_rules。
    assert [rule.profile for rule in pipeline.rules.rules] == ["timeliness-analysis"]
    assert [rule.profile for rule in pipeline.rules.inactive_rules] == [
        "complaint-analysis"
    ]

    assert pipeline.registered_providers == {
        "metric_platform",
        "ontology",
        "rag",
        "openviking",
    }
    assert pipeline.router.tool_catalog.names() == [
        "query_metric",
        "query_ontology",
        "search_kb",
    ]
    assert pipeline.router.measure_catalog.names() == ["异常率", "转运时效"]
    assert pipeline.builder.prompt_catalog.names() == [
        "role_and_constraints",
        "task_context",
    ]

    # 解析器与组装器共用同一份注册表与目录快照，避免同一请求读到两份配置。
    assert pipeline.resolver.registry is pipeline.registry
    assert pipeline.router.tool_catalog is pipeline.builder.tool_catalog


def test_end_to_end_resolve_returns_five_stage_artifacts(
    pipeline: ContextPipeline,
    request_model: ResolveRequest,
) -> None:
    """端到端解析要拿到解析结果、路由决策与上下文包，三者版本一致。"""

    result = pipeline.resolve(
        request_model,
        bundle_id="bundle-e2e",
        manifest_id="manifest-e2e",
        route_id="route-e2e",
        on_date=ROUTE_DATE,
    )

    # ① 上下文定义 + ② 身份与权限：场景锁定与命中层级。
    assert result.resolution.resolved_profile == "timeliness-analysis"
    assert result.resolution.resolved_by == ResolvedBy.INTENT_RULES
    assert result.resolution.spec_version == "1.0.0"
    assert result.resolution.schema_valid is True

    # ③ 上下文获取：四个来源全部保留，两个口径锁定，三个工具升序下发。
    assert [item.provider for item in result.decision.providers] == [
        "metric_platform",
        "ontology",
        "rag",
        "openviking",
    ]
    assert result.decision.route_id == "route-e2e"
    assert result.decision.tools == ["query_metric", "query_ontology", "search_kb"]
    assert [
        item.measure for item in result.decision.measure_constraints
    ] == ["转运时效", "异常率"]

    # ④ 上下文组装：三者的 profile 版本必须一致。
    assert result.bundle.profile_version == result.resolution.spec_version
    assert result.bundle.profile_version == "1.0.0"
    assert result.bundle.bundle_id == "bundle-e2e"
    assert result.bundle.manifest_id == "manifest-e2e"
    assert len(result.bundle.context.stable) == 1
    assert len(result.bundle.context.turn) == 1
    assert result.bundle.context.turn[0].section == "task_context"
    assert result.bundle.tool_names == result.decision.tools
    assert result.bundle.budget_declared.max_input == 12000

    # ⑤ 注入与记录：标识已随产物带回，落盘由调用方负责（流水线不写状态）。
    assert result.bundle.manifest_id == "manifest-e2e"


def test_resolve_without_scopes_is_permission_denied(pipeline: ContextPipeline) -> None:
    """未授予任何 scope 时抛 PERMISSION_DENIED（准入被拒，不是关键缺失）。

    这是零能力域与「有权限但数据侧不可达」的语义分界：前者该找权限管理员，
    后者该找数据源负责人。两者都不可继续，但错误码必须能区分处置方向。
    """

    request = ResolveRequest(
        agent_id="timeliness_agent",
        task=E2E_TASK,
        session_id="session-002",
        granted_scopes=[],
    )

    with pytest.raises(CEPError) as excinfo:
        pipeline.resolve(
            request,
            bundle_id="bundle-denied",
            manifest_id="manifest-denied",
            route_id="route-denied",
            on_date=ROUTE_DATE,
        )

    error = excinfo.value
    assert error.code == CEPErrorCode.PERMISSION_DENIED
    assert error.allow_continue is False
    assert error.details["reason"] == "no_capability_scope"
    # openviking 不暴露为工具、无需能力域，零 scope 时仍被保留，因此不在剔除项里。
    # 这也说明「靠 providers 是否为空来判准入」会漏判——见 router 的 A0 说明。
    assert {item["provider"] for item in error.details["dropped"]} == {
        "metric_platform",
        "ontology",
        "rag",
    }
    # 越权时不得产出任何 Bundle：错误发生在路由阶段，组装阶段根本不会执行。
    assert error.details["route_id"] == "route-denied"


def test_same_request_is_deterministic(
    pipeline: ContextPipeline,
    request_model: ResolveRequest,
) -> None:
    """注入相同标识的同一请求解析两次，Bundle 的 JSON 产物必须完全相等。"""

    first = pipeline.resolve(
        request_model,
        bundle_id="bundle-deterministic",
        manifest_id="manifest-deterministic",
        route_id="route-deterministic",
        on_date=ROUTE_DATE,
    )
    second = pipeline.resolve(
        request_model,
        bundle_id="bundle-deterministic",
        manifest_id="manifest-deterministic",
        route_id="route-deterministic",
        on_date=ROUTE_DATE,
    )

    assert first.bundle.model_dump(mode="json") == second.bundle.model_dump(mode="json")
    assert first.resolution == second.resolution
    assert first.decision == second.decision


def test_timeliness_bundle_snapshot(
    pipeline: ContextPipeline,
    request_model: ResolveRequest,
    snapshot_dir: Path,
) -> None:
    """对完整 Bundle 做快照断言，基线文件为 tests/snapshots/timeliness_bundle.json。"""

    result = pipeline.resolve(
        request_model,
        bundle_id="bundle-snapshot",
        manifest_id="manifest-snapshot",
        route_id="route-snapshot",
        on_date=ROUTE_DATE,
    )

    assert_snapshot(
        result.bundle.model_dump(mode="json"),
        "timeliness_bundle",
        snapshot_dir,
    )


def test_resolution_snapshot(
    pipeline: ContextPipeline,
    request_model: ResolveRequest,
    snapshot_dir: Path,
) -> None:
    """对阶段 1 的场景解析结果做快照，基线为 tests/snapshots/timeliness_resolution.json。

    Resolution 是 Bundle 看不到的那一层：resolved_by 记录命中了优先级链的哪一级，
    intent_candidates 记录 L3 的完整候选与 score，corroboration 记录独立佐证。
    这三项正是打分公式与优先级链的直接产物，一旦被改坏，Bundle 的字段可以完全
    不变而回归测试全绿——因此必须逐字段锁进基线。

    请求与 on_date 都固定（task 含华南区域转运时效，无 scene_hint，无默认场景），
    产物因此可逐字节复现。
    """

    # 快照的前提是 L1 / L2 都没有参与：request_model 一旦带上 scene_hint 或
    # default_profile，基线锁住的就不是意图规则链，而是另一条解析路径了。
    assert request_model.scene_hint is None
    assert request_model.default_profile is None

    result = pipeline.resolve(
        request_model,
        bundle_id="bundle-snapshot",
        manifest_id="manifest-snapshot",
        route_id=SNAPSHOT_ROUTE_ID,
        on_date=ROUTE_DATE,
    )

    # 基线的语义前提：本次解析必须真的由意图规则命中，否则快照锁的是别的东西。
    assert result.resolution.resolved_by == ResolvedBy.INTENT_RULES

    assert_snapshot(
        result.resolution.model_dump(mode="json"),
        "timeliness_resolution",
        snapshot_dir,
    )


def test_route_decision_snapshot(
    pipeline: ContextPipeline,
    request_model: ResolveRequest,
    snapshot_dir: Path,
) -> None:
    """对阶段 3 的路由决策做快照，基线为 tests/snapshots/timeliness_route_decision.json。

    RouteDecision 同样是 Bundle 看不到的：measure_constraints 锁口径版本，
    dropped 锁被剔除的来源与原因，conflicts 锁不阻断分析的留痕，tools 锁工具集合。
    G3（打分公式）与 G6（on_date 双时态）都动过这些字段，靠手写断言只能覆盖到
    当时想到的那几条，必须整份快照兜住。

    route_id 由调用方注入且固定为 SNAPSHOT_ROUTE_ID：它是确定性的一部分，
    必须随其它字段一起被基线锁住，否则「同一请求两次解析产出不同路由标识」
    这类回归测不出来。
    """

    assert request_model.scene_hint is None
    assert request_model.default_profile is None

    result = pipeline.resolve(
        request_model,
        bundle_id="bundle-snapshot",
        manifest_id="manifest-snapshot",
        route_id=SNAPSHOT_ROUTE_ID,
        on_date=ROUTE_DATE,
    )

    # 注入的标识必须原样回到产物里：这一条不进快照就没人管。
    assert result.decision.route_id == SNAPSHOT_ROUTE_ID

    assert_snapshot(
        result.decision.model_dump(mode="json"),
        "timeliness_route_decision",
        snapshot_dir,
    )


def test_resolve_passes_on_date_to_router(
    pipeline: ContextPipeline,
    request_model: ResolveRequest,
) -> None:
    """pipeline 必须把 on_date 透传给路由，否则历史回放无法复现。

    不传时路由按当天判断生效窗口。这意味着同一份配置在不同日期可能得到
    不同的口径集合，历史回放的结论也就无法复现——因此必须显式透传。

    可观察点落在未锁定版本的指标上：转运时效的 v2.3 由 Spec 的 context.measures
    锁成场景级常量，与日期无关（这正是 P0 改造引入的语义）；异常率没有声明，
    因此在 2026-06-01（早于 v3.1 的生效日 2026-09-01）只留痕、不下发约束，
    到了基准日才出现。若 on_date 断链，异常率在早期日期也会照常下发，
    这条断言立刻失败。
    """

    # 2026-06-01 早于「异常率 v3.1」的生效日：声明过的转运时效照旧锁定，
    # 未声明的异常率按窗口语义留痕不下发，绝不能取到未来版本。
    early = pipeline.resolve(
        request_model,
        bundle_id="bundle-early",
        manifest_id="manifest-early",
        route_id="route-early",
        on_date=date(2026, 6, 1),
    )

    early_versions = {
        item.measure: item.definition_version
        for item in early.decision.measure_constraints
    }
    assert early_versions == {"转运时效": "v2.3"}, (
        "场景级口径必须与日期无关地锁定 v2.3，而未声明版本的异常率"
        "此时尚未生效，不得下发"
    )
    assert "异常率" not in early_versions
    assert any(
        item.get("type") == "measure_not_effective"
        and item.get("measure") == "异常率"
        for item in early.decision.conflicts
    )

    # 固定基准日必须取到当前生效版本，与 early 形成对照。
    current = pipeline.resolve(
        request_model,
        bundle_id="bundle-current",
        manifest_id="manifest-current",
        route_id="route-current",
        on_date=ROUTE_DATE,
    )
    versions = {
        item.measure: item.definition_version
        for item in current.decision.measure_constraints
    }
    assert versions["转运时效"] == "v2.3"
    assert versions["异常率"] == "v3.1"


def test_scene_codes_are_not_config_errors(
    pipeline: ContextPipeline,
    config_dir: Path,
    tmp_path: Path,
) -> None:
    """场景解析的两类失败必须是「该问用户」的码，不得混回 SPEC_VERSION_INVALID。

    这是 W3 的 G5 契约（D2）：客户端按 error code 分流处置动作。SCENE_UNRESOLVED
    要引导用户补场景，SCENE_AMBIGUOUS 要弹候选框让用户选，SPEC_VERSION_INVALID
    才是配置故障、该找人改 Spec。两个「该问用户」的码一旦退化成 SPEC_VERSION_INVALID，
    客户端就会把「请用户选场景」做成「报配置故障」：用户看到一个无解的报错，
    运维去查一份其实完全正常的配置，问题在两边都不落地。

    两条分支都从流水线入口走，验证的是「解析层抛出的码原样到达调用方」，
    而不是解析器内部恰好用了哪个枚举——后者已有 test_resolver 覆盖。
    """

    # ① 零命中：任务不含任何已生效规则的关键词与实体，且请求既没有 scene_hint
    #    也没有 default_profile 兜底，只能请用户补一个场景。
    no_hit = ResolveRequest(
        agent_id="timeliness_agent",
        task=NO_HIT_TASK,
        session_id="session-no-hit",
        granted_scopes=list(FULL_SCOPES),
    )

    with pytest.raises(CEPError) as zero_hit:
        pipeline.resolve(
            no_hit,
            bundle_id="bundle-no-hit",
            manifest_id="manifest-no-hit",
            route_id="route-no-hit",
            on_date=ROUTE_DATE,
        )

    unresolved = zero_hit.value
    assert unresolved.code == CEPErrorCode.SCENE_UNRESOLVED
    # 显式写出「不是配置故障」：这是本用例真正要防的退化方向。
    assert unresolved.code != CEPErrorCode.SPEC_VERSION_INVALID
    assert unresolved.details["reason"] == "no_intent_hit"
    # 「该问用户」不等于「可以继续」：同样 Fail Closed，只是处置人不同。
    assert unresolved.allow_continue is False

    # ② 并列最高分：两条 active 规则打分完全相同，取谁都会让结果依赖配置顺序，
    #    因此必须由用户选择，而不是报配置故障。
    tied = _pipeline_with_tied_rules(config_dir, tmp_path)

    tie_request = ResolveRequest(
        agent_id="timeliness_agent",
        task="时效转运",
        session_id="session-tie",
        granted_scopes=list(FULL_SCOPES),
    )

    with pytest.raises(CEPError) as tie:
        tied.resolve(
            tie_request,
            bundle_id="bundle-tie",
            manifest_id="manifest-tie",
            route_id="route-tie",
            on_date=ROUTE_DATE,
        )

    ambiguous = tie.value
    assert ambiguous.code == CEPErrorCode.SCENE_AMBIGUOUS
    assert ambiguous.code != CEPErrorCode.SPEC_VERSION_INVALID
    assert ambiguous.details["reason"] == "intent_score_tied"
    # 澄清时必须能列出全部并列候选，否则客户端弹不出选择框。
    assert len(ambiguous.details["leaders"]) == 2
    assert ambiguous.allow_continue is False

    # 两个码彼此也必须不同：客户端对「补场景」与「选场景」的引导文案不同。
    assert unresolved.code != ambiguous.code


def test_measure_version_follows_on_date(
    pipeline: ContextPipeline,
    config_dir: Path,
    tmp_path: Path,
    request_model: ResolveRequest,
) -> None:
    """同一请求在两个日期解析，口径版本必须随 on_date 变化（G6 双时态）。

    为什么单独锁这一条：on_date 有两条传递路径——流水线透传给路由，路由再拿它
    判断各版本的生效窗口。任何一段丢了，同一份配置在不同日期都会给出同一口径，
    「历史回放」于是静默变成「按今天算」，而结果看上去完全合法，不会有任何报错。

    口径版本随日期变化只在「声明未锁定版本」时成立：真实 Spec 把 v2.3 锁成场景级
    常量，任何日期都下发 v2.3。因此这里用去掉 definition_version 的派生配置来钉住
    两个具体版本（2026-06-01 回放到 v2.2，2026-12-07 取到 v2.3），同时断言真实配置
    在同样两个日期上都稳定给出 v2.3——两条语义都不许退化。
    """

    unpinned = _pipeline_without_measure_pin(config_dir, tmp_path)

    early = unpinned.resolve(
        request_model,
        bundle_id="bundle-version-early",
        manifest_id="manifest-version-early",
        route_id="route-version-early",
        on_date=date(2026, 6, 1),
    )
    current = unpinned.resolve(
        request_model,
        bundle_id="bundle-version-current",
        manifest_id="manifest-version-current",
        route_id="route-version-current",
        on_date=ROUTE_DATE,
    )

    early_versions = {
        item.measure: item.definition_version
        for item in early.decision.measure_constraints
    }
    current_versions = {
        item.measure: item.definition_version
        for item in current.decision.measure_constraints
    }

    assert early_versions["转运时效"] == "v2.2"
    assert current_versions["转运时效"] == "v2.3"
    assert early_versions["转运时效"] != current_versions["转运时效"]

    # 生效日也必须跟着变：只换版本号却留着当天的 valid_from，
    # 等于把两套时间轴拼在一起，审计时无法解释「v2.2 为何标着 11-01 生效」。
    early_valid_from = {
        item.measure: item.valid_from for item in early.decision.measure_constraints
    }
    current_valid_from = {
        item.measure: item.valid_from for item in current.decision.measure_constraints
    }
    assert early_valid_from["转运时效"] == date(2026, 5, 1)
    assert current_valid_from["转运时效"] == date(2026, 11, 1)

    # 异常率 v3.1 自 2026-09-01 起生效：基准日早于该日时不得出现，
    # 否则说明 on_date 只对部分指标生效，双时态语义仍是坏的。
    assert "异常率" not in early_versions
    assert current_versions["异常率"] == "v3.1"

    # 真实配置的对照：场景级口径锁定 v2.3，两个日期都必须是同一版本。
    pinned_early = pipeline.resolve(
        request_model,
        bundle_id="bundle-pinned-early",
        manifest_id="manifest-pinned-early",
        route_id="route-pinned-early",
        on_date=date(2026, 6, 1),
    )
    pinned_early_versions = {
        item.measure: item.definition_version
        for item in pinned_early.decision.measure_constraints
    }
    assert pinned_early_versions["转运时效"] == "v2.3", (
        "Spec 声明的场景级口径与任务文本、查询日期都无关，"
        "历史回放冲突必须通过留空 definition_version 表达"
    )

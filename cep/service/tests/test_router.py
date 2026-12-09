"""cep.router 语义路由的过滤、口径锁定与 Fail Closed 测试。

覆盖 08 文档「阶段 3 语义路由」的六条关键行为：

    - 全 scope 通过时保留四个来源、锁定两条指标口径、工具清单升序；
    - 缺 critical scope 必须抛 CRITICAL_CONTEXT_MISSING，details 带 provider 名；
    - 缺 important scope 不抛错，但要记入 dropped，并少一个来源；
    - provider 未注册时 dropped 记录 provider_unregistered；
    - 任务不含度量别名时 measure_constraints 为空；
    - Spec 显式声明的用途查不到工具时 conflicts 记 tool_missing；
    - 所有来源都被剔除时抛 CRITICAL_CONTEXT_MISSING。

全部用例使用真实目录资产，自定义 Spec 也走真 pydantic 校验，不 mock 核心逻辑。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

import pytest
import yaml

from cep.catalog import MeasureCatalog, ToolCatalog
from cep.core.errors import CEPError, CEPErrorCode
from cep.router import (
    DROP_REASON_PROVIDER_UNREGISTERED,
    DROP_REASON_SCOPE_DENIED,
    MEASURE_CONFLICT_NOT_EFFECTIVE,
    SemanticRouter,
)
from cep.spec.loader import LoadedSpec, load_spec_file
from cep.spec.registry import SpecRegistry

#: 四个来源对应的全部能力域 scope。
FULL_SCOPES: list[str] = [
    "metric:read:sc",
    "ontology:read:logistics",
    "rag:read:kb",
]

#: 同时命中两个指标（转运时效与异常率）的任务文本。
MEASURE_TASK: str = "华南区域转运时效下降，异常率上升"

#: 不命中任何度量别名的任务文本。
PLAIN_TASK: str = "帮我看下整体情况"

#: 路由用例的固定基准日期。
#:
#: 口径是否可用取决于生效窗口，若沿用默认的「调用当天」，同一断言在目录版本
#: 变更前后会得到不同结果，测试结果就随运行日期漂移。这里固定到一个两个指标
#: 都已生效的日期（转运时效 v2.3 自 2026-11-01 起、异常率 v3.1 自 2026-09-01 起
#: 长期有效），使断言只反映路由逻辑，不反映跑测试的日历。
ROUTE_DATE: date = date(2026, 12, 7)


def _write_modified_spec(
    source: Path,
    target: Path,
    *,
    tools: list[str] | None = None,
    measures: list[dict[str, Any]] | None = None,
) -> LoadedSpec:
    """基于真实 Spec 派生一份只改动指定字段的临时 Spec 并装载。

    参数:
        source: 真实 Spec 文件路径。
        target: 临时 Spec 文件路径。
        tools: 新的 rendering.tools 取值；None 表示不改。
        measures: 新的 context.measures 取值；None 表示不改，传空列表表示
            清空场景级口径声明，用于守住「只按任务文本推导口径」这条旧路径。

    返回:
        通过真 pydantic 校验的 LoadedSpec。
    """

    raw = yaml.safe_load(source.read_text(encoding="utf-8"))
    if tools is not None:
        raw["spec"]["rendering"]["tools"] = tools
    if measures is not None:
        raw["spec"]["context"]["measures"] = measures
    target.write_text(
        yaml.safe_dump(raw, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    return load_spec_file(target)


@pytest.fixture()
def tool_catalog(config_dir: Path) -> ToolCatalog:
    """已装载的真实工具目录。"""

    catalog = ToolCatalog(config_dir / "tools")
    catalog.load_all()
    return catalog


@pytest.fixture()
def measure_catalog(config_dir: Path) -> MeasureCatalog:
    """已装载的真实度量目录。"""

    catalog = MeasureCatalog(config_dir / "measures")
    catalog.load_all()
    return catalog


@pytest.fixture()
def registered_providers() -> set[str]:
    """四个 Provider 全部注册的集合。"""

    return {"metric_platform", "ontology", "rag", "openviking"}


@pytest.fixture()
def router(
    tool_catalog: ToolCatalog,
    measure_catalog: MeasureCatalog,
    registered_providers: set[str],
) -> SemanticRouter:
    """用真实目录与完整 Provider 注册表装配的路由器。"""

    return SemanticRouter(tool_catalog, measure_catalog, registered_providers)


@pytest.fixture()
def spec(registry: SpecRegistry) -> LoadedSpec:
    """已发布的时效分析 Spec。"""

    return registry.require_published("timeliness-analysis")


def test_full_scopes_keep_all_sources(
    router: SemanticRouter,
    spec: LoadedSpec,
) -> None:
    """全 scope 通过时保留四个来源，并锁定两条指标口径与升序工具清单。"""

    decision = router.route(
        task=MEASURE_TASK,
        spec=spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-full",
        on_date=ROUTE_DATE,
    )

    assert [item.provider for item in decision.providers] == [
        "metric_platform",
        "ontology",
        "rag",
        "openviking",
    ]
    # required 是派生字段：只有 critical 来源不可降级。
    assert decision.required_providers == ["metric_platform", "ontology"]
    assert decision.dropped == []
    assert decision.route_id == "route-full"
    assert decision.cache_hit is False

    # 任务同时提到转运时效与异常率，两个 active 版本都要锁定。
    assert [
        (item.measure, item.definition_version)
        for item in decision.measure_constraints
    ] == [("转运时效", "v2.3"), ("异常率", "v3.1")]
    assert len(decision.measure_constraints) == 2
    assert decision.measure_versions == {"转运时效": "v2.3", "异常率": "v3.1"}

    assert decision.tools == ["query_metric", "query_ontology", "search_kb"]
    assert decision.tools == sorted(decision.tools)


def test_missing_critical_scope_fails_closed(
    router: SemanticRouter,
    spec: LoadedSpec,
) -> None:
    """缺 critical scope 时必须抛 CRITICAL_CONTEXT_MISSING，且 details 带 provider。"""

    with pytest.raises(CEPError) as excinfo:
        router.route(
            task=MEASURE_TASK,
            spec=spec,
            granted_scopes=["rag:read:kb"],
            route_id="route-missing-critical",
            on_date=ROUTE_DATE,
        )

    error = excinfo.value
    assert error.code == CEPErrorCode.CRITICAL_CONTEXT_MISSING
    assert error.allow_continue is False
    assert error.details["route_id"] == "route-missing-critical"

    critical_names = [item["provider"] for item in error.details["critical_dropped"]]
    assert critical_names == ["metric_platform", "ontology"]
    assert "metric_platform" in error.message
    assert "ontology" in error.message
    assert [item["reason"] for item in error.details["critical_dropped"]] == [
        DROP_REASON_SCOPE_DENIED,
        DROP_REASON_SCOPE_DENIED,
    ]


def test_missing_important_scope_degrades_with_record(
    router: SemanticRouter,
    spec: LoadedSpec,
) -> None:
    """缺 important scope 不抛错，但要在 dropped 留痕并少一个来源。"""

    decision = router.route(
        task=MEASURE_TASK,
        spec=spec,
        granted_scopes=["metric:read:sc", "ontology:read:logistics"],
        route_id="route-missing-important",
        on_date=ROUTE_DATE,
    )

    assert [item.provider for item in decision.providers] == [
        "metric_platform",
        "ontology",
        "openviking",
    ]
    assert decision.dropped_providers == ["rag"]
    assert len(decision.dropped) == 1

    dropped = decision.dropped[0]
    assert dropped.provider == "rag"
    assert dropped.purpose == "historical_cases_and_sop"
    assert dropped.reason == DROP_REASON_SCOPE_DENIED


def test_unregistered_provider_recorded_in_dropped(
    tool_catalog: ToolCatalog,
    measure_catalog: MeasureCatalog,
    spec: LoadedSpec,
) -> None:
    """provider 不在注册表中时，dropped 要记录 provider_unregistered。"""

    # 注册表少了 rag：它仍被 Spec 声明，但没有提供方可以承接取数。
    router = SemanticRouter(
        tool_catalog,
        measure_catalog,
        {"metric_platform", "ontology", "openviking"},
    )

    decision = router.route(
        task=MEASURE_TASK,
        spec=spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-unregistered",
        on_date=ROUTE_DATE,
    )

    assert decision.dropped_providers == ["rag"]
    assert decision.dropped[0].reason == DROP_REASON_PROVIDER_UNREGISTERED
    assert decision.dropped[0].purpose == "historical_cases_and_sop"
    assert "rag" not in [item.provider for item in decision.providers]


def test_task_without_measure_alias_has_no_constraints(
    router: SemanticRouter,
    spec: LoadedSpec,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """未声明场景级口径、任务也不含任何度量别名时，measure_constraints 必须为空。

    真实 Spec 已通过 context.measures 把口径写成场景级常量（见 test_spec_measures），
    因此这里派生一份清空 measures 的 Spec，专门守住「只按任务文本推导口径」这条
    旧路径的边界：没有声明也没有命中时，不能凭空造出约束。
    """

    bare_spec = _write_modified_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        measures=[],
    )

    decision = router.route(
        task=PLAIN_TASK,
        spec=bare_spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-no-measure",
        on_date=ROUTE_DATE,
    )

    assert decision.measure_constraints == []
    assert decision.measure_versions == {}


def test_spec_rendering_tools_all_resolvable(
    spec: LoadedSpec,
    tool_catalog: ToolCatalog,
) -> None:
    """真实 Spec 的 rendering.tools 每一项都必须能在工具目录里解析成工具。

    这是 G1 配置命名漂移的回归防线：rendering.tools 的语义是「本场景需要哪些
    能力」，所以每一项都必须是 purpose（与 sources[].purpose 同一套词表），
    由 Tool Catalog 解析成具体工具名。历史上这里写成了 historical_cases
    （工具目录里实际叫 historical_cases_and_sop），结果每次组装都只留一条
    tool_missing 告警并下发一份取不到该能力的清单，缺陷被一条告警掩盖很久。

    因此本用例直接对真实 config 做断言：谁把 rendering.tools 写成不存在的
    purpose（包括误写工具名，例如 query_metric），这里立刻失败。
    """

    # relevant_memory 豁免：记忆召回由 Provider 在组装阶段内部完成，
    # 工具目录刻意不为它登记工具，by_purpose 返回空列表是合法配置。
    toolless_purposes = frozenset({"relevant_memory"})

    declared = list(spec.spec.spec.rendering.tools)
    assert declared, "rendering.tools 为空：本场景至少应声明指标定义能力"

    unresolved = [
        purpose
        for purpose in declared
        if purpose not in toolless_purposes and not tool_catalog.by_purpose(purpose)
    ]
    assert not unresolved, (
        "rendering.tools 声明了工具目录里查不到工具的用途："
        f"{'、'.join(unresolved)}。已登记用途："
        f"{'、'.join(sorted(tool_catalog.purpose_map()))}。"
        "rendering.tools 声明的是 purpose 而不是工具名，"
        "写成不存在的用途会让组装静默下发一份取不到该能力的工具清单"
    )

    # 命名对齐：声明的用途必须真的出现在 sources[].purpose 里。
    # 这一条守的是「同一套命名」本身——只查工具目录能容忍「有工具但没来源」，
    # 那种配置同样会让能力供给与取数来源对不上，属于同一类飘移。
    source_purposes = {source.purpose for source in spec.spec.spec.context.sources}
    orphan = [purpose for purpose in declared if purpose not in source_purposes]
    assert not orphan, (
        "rendering.tools 声明了 sources 里没有的用途："
        f"{'、'.join(orphan)}。rendering.tools 与 sources[].purpose 必须使用"
        "同一套命名，否则能力供给与知识来源会对不上"
    )


def test_declared_purpose_without_tool_records_conflict(
    router: SemanticRouter,
    spec: LoadedSpec,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """Spec 显式声明的用途查不到工具时，conflicts 记 tool_missing。"""

    # memory_recall 是工具目录里刻意不存在的用途：记忆召回由 Provider 内部完成，
    # 不向 Agent 暴露入口。把它写进 rendering.tools 属于配置缺陷，必须留痕。
    custom_spec = _write_modified_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        tools=["metric_definitions", "memory_recall"],
    )

    decision = router.route(
        task=MEASURE_TASK,
        spec=custom_spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-tool-missing",
        on_date=ROUTE_DATE,
    )

    missing = [
        item for item in decision.conflicts if item.get("type") == "tool_missing"
    ]
    assert len(missing) == 1
    assert missing[0]["purpose"] == "memory_recall"
    # 缺工具只留痕不中断：其它工具照常下发。
    assert "query_metric" in decision.tools


def test_no_scope_is_permission_denied(
    tool_catalog: ToolCatalog,
    measure_catalog: MeasureCatalog,
    spec: LoadedSpec,
) -> None:
    """零能力域抛 PERMISSION_DENIED，而不是关键来源缺失。

    这是准入判定与事实缺失的分界：零 scope 意味着主体在平台级就没进得来，
    该找权限管理员开通；把它报成 CRITICAL_CONTEXT_MISSING 会把权限问题
    掩盖成数据问题，排查方向从一开始就指错了人。PRD 7.4 也是这么分的。
    """

    router = SemanticRouter(tool_catalog, measure_catalog, set())

    with pytest.raises(CEPError) as excinfo:
        router.route(
            task=MEASURE_TASK,
            spec=spec,
            granted_scopes=[],
            route_id="route-no-scope",
            on_date=ROUTE_DATE,
        )

    error = excinfo.value
    assert error.code == CEPErrorCode.PERMISSION_DENIED
    assert error.details["reason"] == "no_capability_scope"
    assert error.details["granted_scopes"] == []
    assert len(error.details["dropped"]) == 4
    assert error.details["spec"] == "timeliness-analysis@1.0.0"
    # 与关键缺失的处置人不同，因此错误码必须不同；两者都不可继续。
    assert error.allow_continue is False
    assert error.spec.code is not CEPErrorCode.CRITICAL_CONTEXT_MISSING


def test_registered_provider_missing_is_critical_context_missing(
    tool_catalog: ToolCatalog,
    measure_catalog: MeasureCatalog,
    spec: LoadedSpec,
) -> None:
    """有 scope 但 Provider 未注册时抛 CRITICAL_CONTEXT_MISSING。

    与上一条对照：主体有权限（scope 齐全），是数据侧不可达（Provider 未注册），
    这属关键事实缺失，该找数据源负责人，而不是权限管理员。
    """

    router = SemanticRouter(tool_catalog, measure_catalog, set())
    all_scopes = [
        "metric:read:sc",
        "ontology:read:logistics",
        "rag:read:kb",
    ]

    with pytest.raises(CEPError) as excinfo:
        router.route(
            task=MEASURE_TASK,
            spec=spec,
            granted_scopes=all_scopes,
            route_id="route-unregistered",
            on_date=ROUTE_DATE,
        )

    error = excinfo.value
    assert error.code == CEPErrorCode.CRITICAL_CONTEXT_MISSING
    assert {item["reason"] for item in error.details["dropped"]} == {
        DROP_REASON_PROVIDER_UNREGISTERED
    }
    assert error.allow_continue is False


def test_future_effective_version_is_not_issued_as_current(
    router: SemanticRouter,
    spec: LoadedSpec,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """未来才生效的 active 版本不得被当成当前口径下发。

    2026-06-01 时转运时效的 active 版本 v2.3（valid_from 2026-11-01）尚未生效，
    当时真正生效的是 v2.2（2026-05-01 至 2026-10-31，现已 superseded）。
    任务命中路径必须锁定 v2.2：把尚未生效的 v2.3 下发等于让结论建立在未来的定义上，
    而完全不锁定则会让历史时段回放失去口径依据。

    真实 Spec 已把 v2.3 锁为场景级常量（声明优先，见 test_spec_measures），
    因此这里派生一份清空 measures 的 Spec，专门守住任务命中路径的窗口裁决。
    """

    bare_spec = _write_modified_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        measures=[],
    )

    decision = router.route(
        task=MEASURE_TASK,
        spec=bare_spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-historical-date",
        on_date=date(2026, 6, 1),
    )

    assert [
        (item.measure, item.definition_version, item.valid_from)
        for item in decision.measure_constraints
    ] == [("转运时效", "v2.2", date(2026, 5, 1))]
    assert "v2.3" not in decision.measure_versions.values()


def test_measure_without_effective_version_records_conflict(
    router: SemanticRouter,
    spec: LoadedSpec,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """命中但当天无生效版本的度量要留痕，且不中断路由。

    2026-06-01 时异常率只有 v3.1 一个版本，valid_from 为 2026-09-01，
    当天没有任何版本生效，口径不可确认。按既有 A3 策略记为
    measure_not_effective 而非静默下发未来版本；路由本身照常完成，
    四个来源与工具清单不受影响，是否阻断交由 GOV 层裁决。

    真实 Spec 已声明转运时效为场景级常量，因此这里派生清空 measures 的 Spec，
    让两条口径都走任务命中路径，断言才只反映窗口裁决本身。
    """

    bare_spec = _write_modified_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        measures=[],
    )

    decision = router.route(
        task=MEASURE_TASK,
        spec=bare_spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-measure-not-effective",
        on_date=date(2026, 6, 1),
    )

    assert [
        item for item in decision.conflicts
        if item.get("type") == MEASURE_CONFLICT_NOT_EFFECTIVE
    ] == [
        {
            "type": MEASURE_CONFLICT_NOT_EFFECTIVE,
            "measure": "异常率",
            "on_date": "2026-06-01",
            "available_versions": ["v3.1"],
        }
    ]
    # 留痕不中断：来源、工具与另一条口径约束都照常产出。
    assert len(decision.providers) == 4
    assert decision.tools == ["query_metric", "query_ontology", "search_kb"]
    assert decision.measure_versions == {"转运时效": "v2.2"}


def test_default_on_date_uses_today(
    router: SemanticRouter,
    spec: LoadedSpec,
    valid_spec_path: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """不传 on_date 时按调用当天判断生效窗口（生产语义）。

    把模块内的 date 换成一个 today() 固定的子类，验证默认值确实走了
    date.today()，而不是悄悄退化成「忽略窗口」。派生清空 measures 的 Spec，
    使断言落在任务命中路径上（真实 Spec 的 v2.3 是场景级常量，不随日期变化）。
    """

    bare_spec = _write_modified_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        measures=[],
    )

    class _FixedDate(date):
        """today() 固定为 2026-08-01 的日期替身。"""

        @classmethod
        def today(cls) -> date:
            return date(2026, 8, 1)

    monkeypatch.setattr("cep.router.router.date", _FixedDate)

    decision = router.route(
        task=MEASURE_TASK,
        spec=bare_spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-default-date",
    )

    explicit = router.route(
        task=MEASURE_TASK,
        spec=bare_spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-default-date",
        on_date=date(2026, 8, 1),
    )

    assert decision.model_dump(mode="json") == explicit.model_dump(mode="json")
    # 2026-08-01 上转运时效生效的是 v2.2，异常率的 v3.1 尚未生效。
    assert decision.measure_versions == {"转运时效": "v2.2"}
    assert [
        item["measure"] for item in decision.conflicts
        if item.get("type") == MEASURE_CONFLICT_NOT_EFFECTIVE
    ] == ["异常率"]

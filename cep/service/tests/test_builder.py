"""cep.builder 上下文组装的确定性、Fail Closed 与「不自算 token」测试。

覆盖 08 文档「阶段 5 上下文组装」的关键约束：

    - 正常组装字段齐全：stable 一段、turn 为空、tools 三个、预算 12000；
    - 产物里不含任何 token 数值字段（budget_declared 除外，它是 Spec 声明值）；
    - 同一输入两次组装的 model_dump(mode=json) 完全相等；
    - stable 段缺失必须抛 CRITICAL_CONTEXT_MISSING，不得静默跳过；
    - 被剔除的来源要进 warnings，非关键用途要进 degraded；
    - 路由锁定的口径要落到 query_metric 的 constraints 里；
    - bundle_id 与 manifest_id 原样回显，且与注入值一致。

turn 为空的场景通过派生一份 rendering.turn 为空的临时 Spec 得到：真实 Spec 的
turn 含 task_context，而本节要断言「业务知识不预取」时轮次段为空的表现。
派生 Spec 同样走真 pydantic 校验与真目录装载，不 mock 任何业务逻辑。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date
from pathlib import Path
from typing import Any

import pytest
import yaml

from cep.builder import ContextBuilder, ContextBundle
from cep.catalog import MeasureCatalog, PromptCatalog, ToolCatalog
from cep.core.errors import CEPError, CEPErrorCode
from cep.router import RouteDecision, SemanticRouter
from cep.spec.loader import LoadedSpec, load_spec_file
from cep.spec.registry import SpecRegistry

#: 路由生效判断的固定基准日。
ROUTE_DATE = date(2026, 12, 7)

#: 四个来源对应的全部能力域 scope。
FULL_SCOPES: list[str] = [
    "metric:read:sc",
    "ontology:read:logistics",
    "rag:read:kb",
]

#: 命中转运时效与异常率两个指标的任务文本。
MEASURE_TASK: str = "华南区域转运时效下降，异常率上升"

#: 固定注入的 Bundle 与 Manifest 标识，保证两次组装可逐字节比较。
BUNDLE_ID: str = "bundle-fixed"
MANIFEST_ID: str = "manifest-fixed"


def _write_variant_spec(
    source: Path,
    target: Path,
    *,
    turn: list[str] | None = None,
    stable: list[str] | None = None,
) -> LoadedSpec:
    """基于真实 Spec 派生一份只改动渲染段的临时 Spec 并装载。

    参数:
        source: 真实 Spec 文件路径。
        target: 临时 Spec 文件路径。
        turn: 新的 rendering.turn 取值；None 表示不改。
        stable: 新的 rendering.stable 取值；None 表示不改。

    返回:
        通过真 pydantic 校验的 LoadedSpec。
    """

    raw = yaml.safe_load(source.read_text(encoding="utf-8"))
    if turn is not None:
        raw["spec"]["rendering"]["turn"] = turn
    if stable is not None:
        raw["spec"]["rendering"]["stable"] = stable
    target.write_text(
        yaml.safe_dump(raw, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    return load_spec_file(target)


def _walk_key_paths(value: Any, path: tuple[str, ...] = ()) -> Iterator[tuple[str, ...]]:
    """递归列出产物里全部字典键的路径。

    只遍历字典键，不遍历字符串内容：字符串里出现 token 一词是正常文案，
    本用例要拦的是「字段名」而不是文本。

    参数:
        value: 待遍历的对象。
        path: 当前所在路径，由外层递归累积。

    返回:
        键路径元组序列，例如 ("context", "tools", "constraints", "max_results")。
    """

    if isinstance(value, dict):
        for key, child in value.items():
            current = path + (str(key),)
            yield current
            yield from _walk_key_paths(child, current)
    elif isinstance(value, list):
        for item in value:
            yield from _walk_key_paths(item, path)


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
def prompt_catalog(config_dir: Path) -> PromptCatalog:
    """已装载的真实提示词目录。"""

    catalog = PromptCatalog(config_dir / "prompts")
    catalog.load_all()
    return catalog


@pytest.fixture()
def builder(tool_catalog: ToolCatalog, prompt_catalog: PromptCatalog) -> ContextBuilder:
    """用真实目录装配的组装器。"""

    return ContextBuilder(tool_catalog, prompt_catalog)


@pytest.fixture()
def router(
    tool_catalog: ToolCatalog,
    measure_catalog: MeasureCatalog,
) -> SemanticRouter:
    """Provider 全部注册的路由器。"""

    return SemanticRouter(
        tool_catalog,
        measure_catalog,
        {"metric_platform", "ontology", "rag", "openviking"},
    )


@pytest.fixture()
def empty_turn_spec(
    valid_spec_path: Path,
    tmp_path: Path,
) -> LoadedSpec:
    """rendering.turn 为空的派生 Spec，用于验证轮次段不预取业务知识。"""

    return _write_variant_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        turn=[],
    )


@pytest.fixture()
def decision(
    router: SemanticRouter,
    empty_turn_spec: LoadedSpec,
) -> RouteDecision:
    """与 empty_turn_spec 同源的完整路由决策。"""

    return router.route(
        task=MEASURE_TASK,
        spec=empty_turn_spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-builder",
        on_date=ROUTE_DATE,
    )


@pytest.fixture()
def bundle(
    builder: ContextBuilder,
    decision: RouteDecision,
    empty_turn_spec: LoadedSpec,
) -> ContextBundle:
    """固定标识下组装出的 Bundle。"""

    return builder.build(
        decision=decision,
        spec=empty_turn_spec,
        bundle_id=BUNDLE_ID,
        manifest_id=MANIFEST_ID,
    )


def test_bundle_has_all_expected_fields(
    bundle: ContextBundle,
    registry: SpecRegistry,
) -> None:
    """正常组装时字段齐全，取值与 Spec 声明一致。"""

    assert len(bundle.context.stable) == 1
    assert bundle.context.stable[0].section == "role_and_constraints"
    assert bundle.context.stable[0].source == "prompt://cep/stable/role_and_constraints"
    assert "时效分析助手" in bundle.context.stable[0].content

    # 轮次段不预取任何内容：业务知识必须由 tools 按需取回。
    assert bundle.context.turn == []
    assert bundle.turn_is_empty is True

    assert len(bundle.context.tools) == 3
    assert bundle.tool_names == ["query_metric", "query_ontology", "search_kb"]
    assert all(tool.kind == "mcp" for tool in bundle.context.tools)

    assert bundle.budget_declared.max_input == 12000
    assert bundle.budget_declared.output_reserve == 3000
    assert bundle.budget_declared.degrade_order == [
        "optional_memory",
        "important_case_summary",
    ]
    assert bundle.context.on_demand == {"enabled": True, "mcp_profile": "read_only"}

    # profile_version 取自 Spec 的 metadata.version，与注册表锁定版本一致。
    assert bundle.profile_version == "1.0.0"
    assert bundle.profile_version == registry.require_published(
        "timeliness-analysis"
    ).version


def test_bundle_has_no_token_usage_fields(bundle: ContextBundle) -> None:
    """产物里不得出现任何 token 用量字段，budget_declared 是声明值不算用量。"""

    payload = bundle.model_dump()

    # 顶层首先就不得出现 token 键：extra=forbid 已经挡住写入，这里再断言一次，
    # 防止未来有人放宽模型配置后悄悄加字段。
    assert all("token" not in key.lower() for key in payload)

    checked = 0
    for path in _walk_key_paths(payload):
        if path[0] == "budget_declared":
            # budget_declared 是 Spec 声明的上限（max_input 与 output_reserve），
            # 属于「意图」而不是「用量」，按需求排除在检查范围之外。
            continue
        key = path[-1].lower()
        assert "token" not in key, f"产物出现了 token 字段：{'.'.join(path)}"
        assert "usage" not in key, f"产物出现了 usage 字段：{'.'.join(path)}"
        assert "estimate" not in key, f"产物出现了 estimate 字段：{'.'.join(path)}"
        checked += 1

    assert checked > 0
    # 预算只声明上限，没有任何实际用量字段。
    assert "max_input" in payload["budget_declared"]
    assert "max_tokens" not in payload["budget_declared"]


def test_same_input_produces_identical_bundle(
    builder: ContextBuilder,
    router: SemanticRouter,
    decision: RouteDecision,
    empty_turn_spec: LoadedSpec,
) -> None:
    """同一输入两次组装，model_dump(mode=json) 必须完全相等。"""

    decision_again = router.route(
        task=MEASURE_TASK,
        spec=empty_turn_spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-builder",
        on_date=ROUTE_DATE,
    )
    assert decision_again.model_dump(mode="json") == decision.model_dump(mode="json")

    first = builder.build(
        decision=decision,
        spec=empty_turn_spec,
        bundle_id=BUNDLE_ID,
        manifest_id=MANIFEST_ID,
    )
    second = builder.build(
        decision=decision_again,
        spec=empty_turn_spec,
        bundle_id=BUNDLE_ID,
        manifest_id=MANIFEST_ID,
    )

    assert first.model_dump(mode="json") == second.model_dump(mode="json")


def test_missing_stable_section_fails_closed(
    builder: ContextBuilder,
    decision: RouteDecision,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """stable 段在提示词目录中缺失时必须抛 CRITICAL_CONTEXT_MISSING。"""

    missing_spec = _write_variant_spec(
        valid_spec_path,
        tmp_path / "v1.0.0-missing.yaml",
        turn=[],
        stable=["missing_section"],
    )

    with pytest.raises(CEPError) as excinfo:
        builder.build(
            decision=decision,
            spec=missing_spec,
            bundle_id=BUNDLE_ID,
            manifest_id=MANIFEST_ID,
        )

    error = excinfo.value
    assert error.code == CEPErrorCode.CRITICAL_CONTEXT_MISSING
    assert error.details["missing_sections"] == ["missing_section"]
    assert "missing_section" in error.message
    assert "available_sections" in error.details
    assert "task_context" in error.details["available_sections"]
    assert error.allow_continue is False


def test_dropped_source_lands_in_warnings_and_degraded(
    builder: ContextBuilder,
    router: SemanticRouter,
    empty_turn_spec: LoadedSpec,
) -> None:
    """被剔除的非关键来源要进 warnings，其用途要进 degraded。"""

    decision = router.route(
        task=MEASURE_TASK,
        spec=empty_turn_spec,
        granted_scopes=["metric:read:sc", "ontology:read:logistics"],
        route_id="route-degraded",
        on_date=ROUTE_DATE,
    )
    assert decision.dropped_providers == ["rag"]

    bundle = builder.build(
        decision=decision,
        spec=empty_turn_spec,
        bundle_id=BUNDLE_ID,
        manifest_id=MANIFEST_ID,
    )

    assert any(
        "rag" in warning and "scope_denied" in warning for warning in bundle.warnings
    )
    assert bundle.degraded == ["historical_cases_and_sop"]
    # 轮次段为空，因此不该出现轮次说明；warnings 里只剩冲突与剔除留痕。
    assert all("turn 仅含任务上下文" not in warning for warning in bundle.warnings)


def test_measure_constraint_applied_to_query_metric(bundle: ContextBundle) -> None:
    """路由锁定的口径要落到 query_metric 的 constraints 里。"""

    tools = {tool.name: tool for tool in bundle.context.tools}
    metric_tool = tools["query_metric"]

    # 基线约束来自工具目录，口径三键来自路由的 measure_constraints。
    assert metric_tool.constraints["require_source_uri"] is True
    assert metric_tool.constraints["measure"] == "转运时效"
    assert metric_tool.constraints["definition_version"] == "v2.3"
    assert metric_tool.constraints["valid_from"] == "2026-11-01"
    assert metric_tool.authz["scope"] == "metric:read:sc"
    assert metric_tool.authz["readonly"] is True

    # 非指标类工具不得被口径三键污染。
    ontology_tool = tools["query_ontology"]
    assert "definition_version" not in ontology_tool.constraints


def test_injected_ids_are_echoed(bundle: ContextBundle) -> None:
    """bundle_id 与 manifest_id 必须原样出现在产物里，且与注入值一致。"""

    assert bundle.bundle_id == BUNDLE_ID
    assert bundle.manifest_id == MANIFEST_ID

    payload = bundle.model_dump(mode="json")
    assert payload["bundle_id"] == BUNDLE_ID
    assert payload["manifest_id"] == MANIFEST_ID

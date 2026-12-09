"""场景级口径（spec.context.measures）的规则与路由合并测试。

为什么需要这一层测试：改造前口径只能靠任务文本命中指标名推导，多轮对话的
follow-up 句子（例如「那改善建议呢」）里没有指标名，约束集合为空，模型便不带
版本去调指标工具，取回同一指标多个版本的片段，口径脱轨。把口径声明进 Spec 之后，
它变成场景级常量。本文件同时守住两件事：

    - 声明本身能被校验：指标必须存在（V9-1）、锁定版本必须 active（V9-2）、
      同一指标不得重复声明（V9-3）；
    - 声明与任务命中合并时以声明优先：不重复、不丢失、差异留痕。

全部用例使用真实目录资产（config/measures 与 config/specs），派生 Spec 也走真
pydantic 校验，不 mock 校验逻辑——规则失效必须能被测出来。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any

import pytest
import yaml
from pydantic import ValidationError

from cep.catalog import MeasureCatalog, ToolCatalog
from cep.core.errors import CEPError, CEPErrorCode
from cep.router import MEASURE_CONFLICT_NOT_EFFECTIVE, SemanticRouter
from cep.router.router import MEASURE_CONFLICT_SPEC_OVERRIDE
from cep.spec.loader import LoadedSpec, load_spec_file
from cep.spec.models import ContextSpec
from cep.spec.registry import SpecRegistry

#: 四个来源对应的全部能力域 scope。
FULL_SCOPES: list[str] = [
    "metric:read:sc",
    "ontology:read:logistics",
    "rag:read:kb",
]

#: 不含任何指标名的 follow-up 任务文本：真实缺陷形态，正文里没有「转运时效」与「异常率」。
FOLLOW_UP_TASK: str = "那改善建议呢"

#: 只命中转运时效的任务文本，用于验证声明与命中的去重。
DECLARED_TASK: str = "华南区域转运时效下降，帮我看看原因"

#: 路由用例的固定基准日期：转运时效 v2.3（自 2026-11-01 起）与异常率 v3.1
#: （自 2026-09-01 起）在该日均已生效，断言不随运行日期漂移。
ROUTE_DATE: date = date(2026, 12, 7)

#: 历史日期：当日转运时效生效的是 superseded 的 v2.2，异常率的 v3.1 尚未生效。
HISTORICAL_DATE: date = date(2026, 6, 1)


def _write_spec(
    source: Path,
    target: Path,
    *,
    measures: list[dict[str, Any]],
) -> LoadedSpec:
    """基于真实 Spec 派生一份改写 context.measures 的临时 Spec 并装载。

    参数:
        source: 真实 Spec 文件路径。
        target: 临时 Spec 文件路径。
        measures: 新的 context.measures 取值，空列表表示不声明任何场景级口径。

    返回:
        通过真 pydantic 校验的 LoadedSpec。
    """

    raw = yaml.safe_load(source.read_text(encoding="utf-8"))
    raw["spec"]["context"]["measures"] = measures
    target.write_text(
        yaml.safe_dump(raw, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    return load_spec_file(target)


def _spec_dict(measures: list[dict[str, Any]]) -> dict[str, Any]:
    """拼一份满足 V1 至 V8 的最小 Spec 映射，只自定义 measures 段。

    用于校验器用例：这些用例只关心 measures 的结构规则，不需要真实文件。

    参数:
        measures: context.measures 的原始取值。

    返回:
        可直接交给 ContextSpec.model_validate 的字典。
    """

    return {
        "apiVersion": "cep/v3",
        "kind": "ContextSpec",
        "metadata": {
            "name": "timeliness-analysis",
            "version": "1.0.0",
            "owner": "时效分析组",
            "status": "published",
        },
        "spec": {
            "context": {
                "budget": {
                    "max_input": 12000,
                    "output_reserve": 3000,
                    "degrade_order": ["optional_memory"],
                },
                "sources": [
                    {
                        "provider": "metric_platform",
                        "purpose": "metric_definitions",
                        "criticality": "critical",
                    }
                ],
                "measures": measures,
            },
            "rendering": {
                "stable": ["role_and_constraints"],
                "turn": ["task_context"],
                "tools": ["metric_definitions"],
            },
        },
    }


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
def router(
    tool_catalog: ToolCatalog,
    measure_catalog: MeasureCatalog,
) -> SemanticRouter:
    """用真实目录与完整 Provider 注册表装配的路由器。"""

    return SemanticRouter(
        tool_catalog,
        measure_catalog,
        {"metric_platform", "ontology", "rag", "openviking"},
    )


@pytest.fixture()
def spec(registry: SpecRegistry) -> LoadedSpec:
    """已发布的时效分析 Spec，其中已声明转运时效锁定 v2.3。"""

    return registry.require_published("timeliness-analysis")


# ---------------------------------------------------------------------------
# 路由侧：场景级口径与任务命中的双源合并
# ---------------------------------------------------------------------------


def test_follow_up_task_without_measure_name_still_gets_declared_version(
    router: SemanticRouter,
    spec: LoadedSpec,
) -> None:
    """核心回归：任务完全不含指标名时，仍要产出锁定 v2.3 的口径约束。

    这是 P0 改造要修的缺陷形态：follow-up 句子里没有指标名，只靠任务文本推导时
    约束为空，模型视野里没有 v2.3，会不带版本去调指标工具，取回 v2.3 与 v2.2
    两条片段，口径脱轨。声明之后口径成为场景级常量，与任务文本无关。
    """

    decision = router.route(
        task=FOLLOW_UP_TASK,
        spec=spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-follow-up",
        on_date=ROUTE_DATE,
    )

    assert [
        (item.measure, item.definition_version)
        for item in decision.measure_constraints
    ] == [("转运时效", "v2.3")]
    # 只命中声明、没有任务命中时不该凭空产生冲突留痕。
    assert decision.conflicts == []


def test_task_hit_same_measure_does_not_duplicate_constraint(
    router: SemanticRouter,
    spec: LoadedSpec,
) -> None:
    """Spec 声明与任务命中同一指标时不产生重复约束。

    两处都指向 v2.3，属于正常状态：既不能出现两条约束，也不该留一条「差异」冲突。
    """

    decision = router.route(
        task=DECLARED_TASK,
        spec=spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-same-measure",
        on_date=ROUTE_DATE,
    )

    measures = [item.measure for item in decision.measure_constraints]
    assert measures == ["转运时效"]
    assert measures.count("转运时效") == 1
    assert decision.measure_versions == {"转运时效": "v2.3"}
    assert [
        item
        for item in decision.conflicts
        if item.get("type") == MEASURE_CONFLICT_SPEC_OVERRIDE
    ] == []


def test_task_hit_different_version_keeps_declared_and_records_conflict(
    router: SemanticRouter,
    spec: LoadedSpec,
) -> None:
    """任务命中另一版本时保留 Spec 版本，并把差异写进 conflicts 留痕。

    基准日取历史日期：任务命中路径在当天会解析到 superseded 的 v2.2，
    而 Spec 声明锁定 v2.3。合并规则是声明优先，差异不静默丢弃——
    否则「任务措辞还按旧版本理解」这类不一致会一直没人发现。
    """

    decision = router.route(
        task=DECLARED_TASK,
        spec=spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-version-conflict",
        on_date=HISTORICAL_DATE,
    )

    assert [
        (item.measure, item.definition_version)
        for item in decision.measure_constraints
    ] == [("转运时效", "v2.3")]

    overrides = [
        item
        for item in decision.conflicts
        if item.get("type") == MEASURE_CONFLICT_SPEC_OVERRIDE
    ]
    assert overrides == [
        {
            "type": MEASURE_CONFLICT_SPEC_OVERRIDE,
            "measure": "转运时效",
            "declared_version": "v2.3",
            "task_version": "v2.2",
            "on_date": HISTORICAL_DATE.isoformat(),
        }
    ]


def test_declared_constraints_precede_task_hits_in_output_order(
    router: SemanticRouter,
    spec: LoadedSpec,
) -> None:
    """输出顺序固定为声明顺序在前，任务命中的新增指标按原有确定性顺序在后。

    确定性是 Manifest 回放的前提：同一输入在任意机器上必须得到同一顺序。
    """

    decision = router.route(
        task=DECLARED_TASK + "，另外异常率也在上涨",
        spec=spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-order",
        on_date=ROUTE_DATE,
    )

    assert [
        (item.measure, item.definition_version)
        for item in decision.measure_constraints
    ] == [("转运时效", "v2.3"), ("异常率", "v3.1")]


def test_declared_measure_without_version_follows_on_date(
    router: SemanticRouter,
    spec: LoadedSpec,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """省略 definition_version 时按 on_date 取当时生效的版本（历史回放路径）。

    历史日期上生效的是 superseded 的 v2.2，声明不锁版本时必须回放到它，
    而不是永远取 active 的 v2.3。
    """

    undeclared_version_spec = _write_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        measures=[{"measure": "转运时效", "required": True}],
    )

    decision = router.route(
        task=FOLLOW_UP_TASK,
        spec=undeclared_version_spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-declared-no-version",
        on_date=HISTORICAL_DATE,
    )

    assert [
        (item.measure, item.definition_version, item.valid_from)
        for item in decision.measure_constraints
    ] == [("转运时效", "v2.2", date(2026, 5, 1))]


def test_declared_measure_not_effective_at_date_records_conflict_when_optional(
    router: SemanticRouter,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """不锁版本且当天无生效版本时，required=false 只留痕不中断。

    与声明为 required 的用例成对：同一个不可得状态，required 决定它是留痕还是
    关键缺失，这是该字段唯一的行为差异。
    """

    optional_spec = _write_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        measures=[{"measure": "异常率", "required": False}],
    )

    decision = router.route(
        task=FOLLOW_UP_TASK,
        spec=optional_spec,
        granted_scopes=FULL_SCOPES,
        route_id="route-declared-optional",
        on_date=HISTORICAL_DATE,
    )

    assert decision.measure_constraints == []
    assert decision.conflicts == [
        {
            "type": MEASURE_CONFLICT_NOT_EFFECTIVE,
            "measure": "异常率",
            "on_date": HISTORICAL_DATE.isoformat(),
            "available_versions": ["v3.1"],
            "source": "spec",
            "required": False,
        }
    ]
    # 留痕不中断：来源与工具清单照常产出。
    assert len(decision.providers) == 4


def test_declared_required_measure_not_effective_fails_closed(
    router: SemanticRouter,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """声明为 required 的场景级口径不可得时，必须抛 CRITICAL_CONTEXT_MISSING。

    场景级口径是模型视野里唯一的版本锚点：缺了它模型会不带版本调工具并取回多版
    片段，与改造前的缺陷形态一致，因此 required=true 时不得降级继续。
    """

    required_spec = _write_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        measures=[{"measure": "异常率", "required": True}],
    )

    with pytest.raises(CEPError) as excinfo:
        router.route(
            task=FOLLOW_UP_TASK,
            spec=required_spec,
            granted_scopes=FULL_SCOPES,
            route_id="route-declared-required",
            on_date=HISTORICAL_DATE,
        )

    error = excinfo.value
    assert error.code == CEPErrorCode.CRITICAL_CONTEXT_MISSING
    assert error.allow_continue is False
    assert error.details["measure"] == "异常率"
    assert error.details["required"] is True
    assert error.details["on_date"] == HISTORICAL_DATE.isoformat()


# ---------------------------------------------------------------------------
# 校验侧：V9-1 / V9-2 / V9-3
# ---------------------------------------------------------------------------


def test_v9_1_unknown_measure_is_rejected(
    router: SemanticRouter,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """V9-1：声明了度量目录里不存在的指标必须报错，并指明是哪个 measure。"""

    unknown_spec = _write_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        measures=[{"measure": "不存在的指标"}],
    )

    with pytest.raises(CEPError) as excinfo:
        router.route(
            task=FOLLOW_UP_TASK,
            spec=unknown_spec,
            granted_scopes=FULL_SCOPES,
            route_id="route-v9-1",
            on_date=ROUTE_DATE,
        )

    error = excinfo.value
    assert error.code == CEPErrorCode.SPEC_VERSION_INVALID
    assert error.allow_continue is False
    assert error.details["rule"] == "V9-1"
    assert error.details["measure"] == "不存在的指标"
    # 报错必须能定位到具体指标，并给出可用清单，使用者才能直接改对。
    assert "不存在的指标" in error.message
    assert "转运时效" in error.message
    assert "转运时效" in error.details["available_measures"]


def test_v9_2_superseded_version_is_rejected(
    router: SemanticRouter,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """V9-2：指向 superseded 版本必须报错，并提示用 on_date 回放历史版本。"""

    superseded_spec = _write_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        measures=[{"measure": "转运时效", "definition_version": "v2.2"}],
    )

    with pytest.raises(CEPError) as excinfo:
        router.route(
            task=FOLLOW_UP_TASK,
            spec=superseded_spec,
            granted_scopes=FULL_SCOPES,
            route_id="route-v9-2-superseded",
            on_date=ROUTE_DATE,
        )

    error = excinfo.value
    assert error.code == CEPErrorCode.SPEC_VERSION_INVALID
    assert error.details["rule"] == "V9-2"
    assert error.details["definition_version"] == "v2.2"
    assert error.details["status"] == "superseded"
    assert "场景级口径必须锁定当前生效版本" in error.message
    assert "on_date" in error.message


def test_v9_2_unknown_version_is_rejected(
    router: SemanticRouter,
    valid_spec_path: Path,
    tmp_path: Path,
) -> None:
    """V9-2：锁定一个不存在于该指标版本序列的版本号同样必须报错。"""

    unknown_version_spec = _write_spec(
        valid_spec_path,
        tmp_path / "v1.0.0.yaml",
        measures=[{"measure": "转运时效", "definition_version": "v9.9"}],
    )

    with pytest.raises(CEPError) as excinfo:
        router.route(
            task=FOLLOW_UP_TASK,
            spec=unknown_version_spec,
            granted_scopes=FULL_SCOPES,
            route_id="route-v9-2-unknown",
            on_date=ROUTE_DATE,
        )

    error = excinfo.value
    assert error.code == CEPErrorCode.SPEC_VERSION_INVALID
    assert error.details["rule"] == "V9-2"
    assert error.details["definition_version"] == "v9.9"
    assert "v9.9" in error.message
    assert error.details["available_versions"] == ["v2.3", "v2.2"]


def test_v9_3_duplicate_measure_is_rejected() -> None:
    """V9-3：同一 Spec 内重复声明同一指标必须被模型校验拒绝。"""

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(
            _spec_dict(
                [
                    {"measure": "转运时效", "definition_version": "v2.3"},
                    {"measure": "转运时效", "definition_version": "v2.2"},
                ]
            )
        )

    message = str(excinfo.value)
    assert "重复声明的指标" in message
    assert "转运时效" in message


def test_measure_declaration_rejects_unknown_field() -> None:
    """measures 每项都禁止额外字段：拼错的键不会静默失效。"""

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(
            _spec_dict([{"measure": "转运时效", "definition_verion": "v2.3"}])
        )

    assert "definition_verion" in str(excinfo.value)


def test_real_spec_declares_core_measure() -> None:
    """真实 Spec 必须声明本场景唯一关心的核心指标，并锁定当前生效版本。

    这是对 config 的断言：把 measures 段删掉或把版本写成历史版本，这里立刻失败。
    """

    loaded = load_spec_file(
        Path(__file__).resolve().parents[2]
        / "config"
        / "specs"
        / "timeliness-analysis"
        / "v1.0.0.yaml"
    )

    declared = [
        (item.measure, item.definition_version, item.required)
        for item in loaded.spec.spec.context.measures
    ]
    assert declared == [("转运时效", "v2.3", True)]

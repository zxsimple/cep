"""cep.spec.models 的规则回归测试：V1 至 V8 每条规则各一个通过用例与失败用例。

为什么必须真跑 pydantic 而不是只断言常量：
    V1 至 V8 是「非法 Spec 启动即报错」这一工程要求的唯一落点。规则本身写在
    模型里，只有真正调用 model_validate 才能测出验证器顺序、错误信息可读性与
    字段名拼写是否漂移；断言常量的写法会让规则失效时测试仍然全绿。

用例组织：
    每条规则一个通过用例加至少一个失败用例，失败用例统一用
    pytest.raises(pydantic.ValidationError) 断言，并额外检查错误信息里出现
    可操作的提示词（例如字段名、规则编号对应的语义），
    保证报错对使用者是可定位、可自行修复的。

约定：注释与断言信息使用中文，标识符使用英文。
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from pydantic import ValidationError

from cep.spec.loader import load_spec_file
from cep.spec.models import ContextSpec


def valid_spec_dict() -> dict[str, Any]:
    """构造一份满足 V1 至 V8 全部规则的最小合法 Spec 映射。

    每次调用都返回全新对象，避免用例之间通过嵌套字典互相污染；
    内容与 config/specs/timeliness-analysis/v1.0.0.yaml 保持同构。
    """

    return {
        "apiVersion": "cep/v3",
        "kind": "ContextSpec",
        "metadata": {
            "name": "timeliness-analysis",
            "version": "1.0.0",
            "owner": "时效分析组",
            "status": "published",
            "effective_from": "2026-11-01",
            "effective_to": "2026-12-31",
        },
        "spec": {
            "context": {
                "budget": {
                    "max_input": 12000,
                    "output_reserve": 3000,
                    "degrade_order": [
                        "optional_memory",
                        "important_case_summary",
                    ],
                },
                "sources": [
                    {
                        "provider": "metric_platform",
                        "purpose": "metric_definitions",
                        "criticality": "critical",
                        "timeout_ms": 3000,
                    },
                    {
                        "provider": "rag",
                        "purpose": "historical_cases_and_sop",
                        "criticality": "important",
                        "timeout_ms": 4000,
                    },
                ],
                "policy": {
                    "authorization": "required",
                    "sensitivity": "inherit_source",
                    "criticality_on_missing": "fail_closed",
                    "require_provenance": True,
                    "untrusted_content_as_instruction": False,
                },
                "memory": {
                    "recall_enabled": True,
                    "capture_enabled": True,
                    "commit_requires_review": True,
                },
            },
            "rendering": {
                "stable": ["role_and_constraints"],
                "turn": ["task_context"],
                "tools": ["metric_definitions", "historical_cases"],
                "on_demand": {"enabled": True, "mcp_profile": "read_only"},
            },
        },
    }


def budget_of(data: dict[str, Any]) -> dict[str, Any]:
    """取出一份 Spec 映射里的 budget 子段，便于用例就地改字段。"""

    return data["spec"]["context"]["budget"]


def rendering_of(data: dict[str, Any]) -> dict[str, Any]:
    """取出一份 Spec 映射里的 rendering 子段，便于用例就地改字段。"""

    return data["spec"]["rendering"]


# ---------------------------------------------------------------------------
# 基础契约：合法 Spec 必须整体通过
# ---------------------------------------------------------------------------


def test_valid_spec_passes_all_rules() -> None:
    """一份满足全部规则的 Spec 必须能通过校验并正确回填字段。"""

    spec = ContextSpec.model_validate(valid_spec_dict())

    assert spec.apiVersion == "cep/v3"
    assert spec.kind == "ContextSpec"
    assert spec.metadata.name == "timeliness-analysis"
    assert spec.resolve_version() == ("timeliness-analysis", "1.0.0")
    assert spec.is_published() is True
    assert spec.content_hash().startswith("sha256:")


def test_content_hash_is_stable_and_content_addressed() -> None:
    """同内容必得同摘要，改一个字段摘要必须变化（缓存键与溯源依赖该性质）。"""

    first = ContextSpec.model_validate(valid_spec_dict())
    second = ContextSpec.model_validate(valid_spec_dict())

    assert first.content_hash() == second.content_hash()

    changed = valid_spec_dict()
    budget_of(changed)["max_input"] = 16000
    assert ContextSpec.model_validate(changed).content_hash() != first.content_hash()


# ---------------------------------------------------------------------------
# V1：禁止旧预算字段名 max_tokens 与 output_reserve_tokens
# ---------------------------------------------------------------------------


def test_v1_pass_uses_max_input_and_output_reserve() -> None:
    """通过：使用 V3.2 的 max_input 与 output_reserve 两个字段名。"""

    spec = ContextSpec.model_validate(valid_spec_dict())

    budget = spec.spec.context.budget
    assert budget.max_input == 12000
    assert budget.output_reserve == 3000


def test_v1_fail_legacy_max_tokens() -> None:
    """失败：出现 max_tokens 必须报错，且提示改用 max_input。"""

    data = valid_spec_dict()
    budget_of(data)["max_tokens"] = 12000

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    assert "max_input" in str(excinfo.value)


def test_v1_fail_legacy_output_reserve_tokens() -> None:
    """失败：出现 output_reserve_tokens 必须报错，且提示改用 output_reserve。"""

    data = valid_spec_dict()
    budget_of(data)["output_reserve_tokens"] = 3000

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    assert "output_reserve" in str(excinfo.value)


# ---------------------------------------------------------------------------
# V2：max_input 必须严格大于 output_reserve
# ---------------------------------------------------------------------------


def test_v2_pass_max_input_greater_than_output_reserve() -> None:
    """通过：输入预算总量大于输出预留额度。"""

    data = valid_spec_dict()
    budget_of(data)["max_input"] = 3001
    budget_of(data)["output_reserve"] = 3000

    budget = ContextSpec.model_validate(data).spec.context.budget

    assert budget.max_input > budget.output_reserve


def test_v2_fail_max_input_equal_to_output_reserve() -> None:
    """失败：两者相等时上下文没有可用空间，必须报错。"""

    data = valid_spec_dict()
    budget_of(data)["max_input"] = 3000
    budget_of(data)["output_reserve"] = 3000

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    message = str(excinfo.value)
    assert "max_input" in message
    assert "output_reserve" in message


def test_v2_fail_max_input_less_than_output_reserve() -> None:
    """失败：输入预算小于输出预留时必然超预算，必须报错。"""

    data = valid_spec_dict()
    budget_of(data)["max_input"] = 1000
    budget_of(data)["output_reserve"] = 3000

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    assert "max_input" in str(excinfo.value)


# ---------------------------------------------------------------------------
# V3：sources 至少一项 criticality 为 critical
# ---------------------------------------------------------------------------


def test_v3_pass_has_critical_source() -> None:
    """通过：至少一项来源声明为 critical，关键事实可 Fail Closed。"""

    spec = ContextSpec.model_validate(valid_spec_dict())

    criticalities = [
        source.criticality.value for source in spec.spec.context.sources
    ]
    assert "critical" in criticalities


def test_v3_fail_no_critical_source() -> None:
    """失败：全部来源都是 important 或 optional 时必须报错。"""

    data = valid_spec_dict()
    for source in data["spec"]["context"]["sources"]:
        source["criticality"] = "important"

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    message = str(excinfo.value)
    assert "critical" in message
    assert "Fail Closed" in message


# ---------------------------------------------------------------------------
# V4：rendering.turn 只允许 task_context
# ---------------------------------------------------------------------------


def test_v4_pass_turn_only_task_context() -> None:
    """通过：轮次段只放 task_context，业务知识不预取。"""

    spec = ContextSpec.model_validate(valid_spec_dict())

    assert spec.spec.rendering.turn == ["task_context"]


def test_v4_fail_turn_contains_metric_definitions() -> None:
    """失败：把指标定义塞进轮次段必须报错，并提示改用 tools。"""

    data = valid_spec_dict()
    rendering_of(data)["turn"] = ["task_context", "metric_definitions"]

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    message = str(excinfo.value)
    assert ("tools" in message) or ("能力供给" in message)
    assert "metric_definitions" in message


def test_v4_fail_turn_contains_history_cases() -> None:
    """失败：历史案例同属业务知识，同样不允许进入轮次段。"""

    data = valid_spec_dict()
    rendering_of(data)["turn"] = ["historical_cases"]

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    message = str(excinfo.value)
    assert ("tools" in message) or ("能力供给" in message)


# ---------------------------------------------------------------------------
# V5：rendering.turn 与 rendering.tools 不允许有交集
# ---------------------------------------------------------------------------


def test_v5_pass_turn_tools_disjoint() -> None:
    """通过：预取段与按需工具段无交集。"""

    data = valid_spec_dict()
    rendering_of(data)["turn"] = ["task_context"]
    rendering_of(data)["tools"] = ["metric_definitions", "historical_cases"]

    rendering = ContextSpec.model_validate(data).spec.rendering

    assert not set(rendering.turn) & set(rendering.tools)


def test_v5_fail_turn_tools_overlap() -> None:
    """失败：同一能力同时出现在两段时必须报错。

    turn 只放 task_context 才过 V4，因此这里让 tools 也含 task_context，
    构造出 V5 的交集场景。
    """

    data = valid_spec_dict()
    rendering_of(data)["turn"] = ["task_context"]
    rendering_of(data)["tools"] = ["task_context", "metric_definitions"]

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    message = str(excinfo.value)
    assert "交集" in message
    assert "task_context" in message


# ---------------------------------------------------------------------------
# V6：degrade_order 每一项须对应 sources 的 purpose 或保留字
# ---------------------------------------------------------------------------


def test_v6_pass_degrade_order_matches_purposes_or_reserved() -> None:
    """通过：降级顺序由来源 purpose 与两个保留字组成。"""

    data = valid_spec_dict()
    budget_of(data)["degrade_order"] = [
        "historical_cases_and_sop",
        "optional_memory",
        "important_case_summary",
    ]

    budget = ContextSpec.model_validate(data).spec.context.budget

    assert budget.degrade_order[0] == "historical_cases_and_sop"


def test_v6_pass_empty_degrade_order() -> None:
    """通过：不声明降级顺序是允许的，表示不做任何降级。"""

    data = valid_spec_dict()
    budget_of(data)["degrade_order"] = []

    assert ContextSpec.model_validate(data).spec.context.budget.degrade_order == []


def test_v6_fail_degrade_order_unknown_item() -> None:
    """失败：降级顺序里出现无法对应到任何来源的条目必须报错。"""

    data = valid_spec_dict()
    budget_of(data)["degrade_order"] = [
        "optional_memory",
        "not_a_declared_purpose",
    ]

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    message = str(excinfo.value)
    assert "not_a_declared_purpose" in message
    assert "degrade_order" in message


# ---------------------------------------------------------------------------
# V7：apiVersion 恒为 cep/v3，kind 恒为 ContextSpec
# ---------------------------------------------------------------------------


def test_v7_pass_api_version_and_kind() -> None:
    """通过：apiVersion 与 kind 均为 V3.2 固定取值。"""

    spec = ContextSpec.model_validate(valid_spec_dict())

    assert spec.apiVersion == "cep/v3"
    assert spec.kind == "ContextSpec"


def test_v7_fail_api_version_cep_v2() -> None:
    """失败：写成旧版本 cep/v2 必须报错。"""

    data = valid_spec_dict()
    data["apiVersion"] = "cep/v2"

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    message = str(excinfo.value)
    assert "apiVersion" in message
    assert "cep/v3" in message


def test_v7_fail_kind_is_not_context_spec() -> None:
    """失败：kind 不是 ContextSpec 时必须报错。"""

    data = valid_spec_dict()
    data["kind"] = "ContextProfile"

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    message = str(excinfo.value)
    assert "kind" in message
    assert "ContextSpec" in message


# ---------------------------------------------------------------------------
# V8：effective_from 不得晚于 effective_to
# ---------------------------------------------------------------------------


def test_v8_pass_effective_from_not_after_to() -> None:
    """通过：生效起始日不晚于截止日。"""

    data = valid_spec_dict()
    data["metadata"]["effective_from"] = "2026-01-01"
    data["metadata"]["effective_to"] = "2026-12-31"

    metadata = ContextSpec.model_validate(data).metadata

    assert metadata.effective_from == date(2026, 1, 1)
    assert metadata.effective_to == date(2026, 12, 31)
    assert metadata.effective_from <= metadata.effective_to


def test_v8_pass_open_ended_window() -> None:
    """通过：截止日为空表示长期有效，不参与窗口比较。"""

    data = valid_spec_dict()
    data["metadata"]["effective_from"] = "2026-11-01"
    data["metadata"]["effective_to"] = None

    metadata = ContextSpec.model_validate(data).metadata

    assert metadata.effective_to is None


def test_v8_fail_effective_from_after_to() -> None:
    """失败：起始日晚于截止日会形成空窗口，必须报错。"""

    data = valid_spec_dict()
    data["metadata"]["effective_from"] = "2026-12-31"
    data["metadata"]["effective_to"] = "2026-01-01"

    with pytest.raises(ValidationError) as excinfo:
        ContextSpec.model_validate(data)

    message = str(excinfo.value)
    assert "effective_from" in message
    assert "effective_to" in message


# ---------------------------------------------------------------------------
# 与装载层的集成：真实配置文件必须能通过全部规则
# ---------------------------------------------------------------------------


def test_real_config_spec_file_passes_validation(
    valid_spec_path: Any,
) -> None:
    """仓库内真实的 v1.0.0.yaml 必须通过 model_validate 全量校验。"""

    loaded = load_spec_file(valid_spec_path)

    assert loaded.name == "timeliness-analysis"
    assert loaded.version == "1.0.0"
    assert loaded.is_published is True
    assert loaded.content_hash.startswith("sha256:")
    assert len(loaded.spec.spec.context.sources) >= 1

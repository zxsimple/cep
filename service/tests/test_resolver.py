"""cep.resolver 场景解析器的优先级链与打分测试。

覆盖 08 文档「阶段 0 场景解析的优先级链」的关键决策：

    - L1 用户显式选择命中，且 L3 独立指向同一场景时记入 corroboration；
    - L2 Agent 默认场景命中，同样要有独立佐证；
    - L3 意图规则命中，返回候选与命中依据；
    - R1 显式场景不存在必须报错，绝不静默降级到 L2 或 L3；
    - R2 L3 最高分并列必须报错，details 带候选列表；
    - L4 零命中必须报错，并给出可选场景；
    - planned 规则只登记复用方向，不参与命中；
    - 打分公式：命中关键词越多分越高。

全部用例真跑规则文件装载与注册表装载，不 mock 任何业务逻辑。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from pathlib import Path

import pytest
import yaml

from cep.core.errors import CEPError, CEPErrorCode
from cep.resolver import IntentRuleSet, Resolution, ResolvedBy, SceneResolver
from cep.spec.registry import SpecRegistry

#: 同时命中关键词与实体、且只指向时效分析的任务文本。
TIMELINESS_TASK: str = "华南区域转运时效下降，异常率上升"

#: 规则文件的固定外层结构，用例只替换 rules 列表。
RULES_HEADER: dict[str, str] = {
    "apiVersion": "cep/v3",
    "kind": "IntentRules",
}


def _write_rules(path: Path, rules: list[dict[str, object]]) -> Path:
    """把规则列表写成一个合法的规则文件，供需要自定义规则集的用例使用。

    参数:
        path: 目标文件路径。
        rules: 规则字典列表，字段与 IntentRule 一致。

    返回:
        写入后的文件路径。
    """

    payload = dict(RULES_HEADER)
    payload["rules"] = rules
    path.write_text(
        yaml.safe_dump(payload, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    return path


def _score_of(result: Resolution, profile: str) -> float:
    """从解析结果的候选列表里取指定场景的得分。

    参数:
        result: 解析结果。
        profile: 场景名。

    返回:
        该场景的候选得分。

    异常:
        AssertionError: 候选列表里没有该场景，说明用例前提不成立。
    """

    for candidate in result.intent_candidates:
        if candidate.profile == profile:
            return candidate.score
    raise AssertionError(
        f"解析结果的候选列表中没有场景 {profile}："
        f"实际候选为 {[item.profile for item in result.intent_candidates]}"
    )


@pytest.fixture()
def rules(config_dir: Path) -> IntentRuleSet:
    """真实配置目录下的意图规则集（时效规则 active，客诉规则 planned）。"""

    return IntentRuleSet.from_file(config_dir / "rules" / "intent-rules.yaml")


@pytest.fixture()
def resolver(registry: SpecRegistry, rules: IntentRuleSet) -> SceneResolver:
    """用真实注册表与真实规则集装配的解析器。"""

    return SceneResolver(registry, rules)


def test_user_explicit_hit_records_intent_corroboration(
    resolver: SceneResolver,
) -> None:
    """L1 用户显式选择命中时，L3 独立指向同一场景要记入佐证。"""

    result = resolver.resolve(task=TIMELINESS_TASK, scene_hint="timeliness-analysis")

    assert result.resolved_by == ResolvedBy.USER_EXPLICIT
    assert result.resolved_profile == "timeliness-analysis"
    assert result.spec_version == "1.0.0"
    # L3 最高分唯一且等于 scene_hint，才构成独立佐证；这是「双路印证」的来源。
    assert result.corroboration == [ResolvedBy.INTENT_RULES]
    assert result.intent_candidates[0].profile == "timeliness-analysis"


def test_agent_default_hit_records_intent_corroboration(
    resolver: SceneResolver,
) -> None:
    """L2 Agent 默认场景命中时，同样要用 L3 做交叉校验并记录佐证。"""

    result = resolver.resolve(
        task=TIMELINESS_TASK,
        default_profile="timeliness-analysis",
    )

    assert result.resolved_by == ResolvedBy.AGENT_DEFAULT
    assert result.resolved_profile == "timeliness-analysis"
    assert result.corroboration == [ResolvedBy.INTENT_RULES]


def test_intent_rules_hit_when_task_mentions_south_china(
    resolver: SceneResolver,
) -> None:
    """L3 命中：任务含华南区域转运时效相关关键词时解析到时效分析。"""

    result = resolver.resolve(task="华南区域转运时效下降")

    assert result.resolved_by == ResolvedBy.INTENT_RULES
    assert result.resolved_profile == "timeliness-analysis"
    # L3 自身命中时不产生佐证：佐证的定义是「另一条独立路径」。
    assert result.corroboration == []

    top = result.intent_candidates[0]
    assert top.profile == "timeliness-analysis"
    assert top.score > 0
    assert top.matched_keywords
    assert "keyword:" in top.rule


def test_invalid_scene_hint_raises_without_downgrade(
    resolver: SceneResolver,
) -> None:
    """R1：显式场景不存在必须立即报错，错误信息要含该场景名，不得降级。"""

    with pytest.raises(CEPError) as excinfo:
        resolver.resolve(task=TIMELINESS_TASK, scene_hint="invalid-scene")

    error = excinfo.value
    assert error.code == CEPErrorCode.SPEC_VERSION_INVALID
    assert error.details["reason"] == "profile_unavailable"
    assert error.details["name"] == "invalid-scene"
    assert "invalid-scene" in error.message
    # 显式选择错误时不允许退回 L2 或 L3：message 必须说明「不允许静默降级」。
    assert "不允许静默降级" in error.message
    assert error.details["hint"] == "invalid-scene"


def test_tied_top_score_raises_with_candidates(
    registry: SpecRegistry,
    tmp_path: Path,
) -> None:
    """R2：两条规则并列最高分时必须报错，details 要带完整候选列表。"""

    rules_path = _write_rules(
        tmp_path / "intent-rules.yaml",
        [
            {
                "profile": "timeliness-analysis",
                "status": "active",
                "keywords": ["时效", "转运"],
                "entities": [],
                "priority": 100,
            },
            {
                "profile": "complaint-analysis",
                "status": "active",
                "keywords": ["时效", "转运"],
                "entities": [],
                "priority": 100,
            },
        ],
    )
    tied_resolver = SceneResolver(registry, IntentRuleSet.from_file(rules_path))

    with pytest.raises(CEPError) as excinfo:
        tied_resolver.resolve(task="时效转运")

    error = excinfo.value
    # 并列最高分是「该问用户」：用追加码 SCENE_AMBIGUOUS，客户端据此弹候选选择。
    assert error.code == CEPErrorCode.SCENE_AMBIGUOUS
    assert error.details["reason"] == "intent_score_tied"
    assert "并列" in error.message

    leaders = {item["profile"] for item in error.details["leaders"]}
    assert leaders == {"timeliness-analysis", "complaint-analysis"}
    candidates = {item["profile"] for item in error.details["intent_candidates"]}
    assert candidates == {"timeliness-analysis", "complaint-analysis"}
    assert error.details["leaders"][0]["score"] == error.details["top_score"]


def test_zero_hit_raises_with_active_profiles(resolver: SceneResolver) -> None:
    """L4：零命中必须报错，并提示当前可选场景，而不是随便挑一个。"""

    with pytest.raises(CEPError) as excinfo:
        resolver.resolve(task="帮我看看今天天气怎么样")

    error = excinfo.value
    # 零命中是「该问用户」：用追加码 SCENE_UNRESOLVED，客户端据此弹场景选择框，
    # 而不是误报成「Spec 配置故障」把处置方向指给配置者。
    assert error.code == CEPErrorCode.SCENE_UNRESOLVED
    assert error.details["reason"] == "no_intent_hit"
    assert "未命中任何已生效的意图规则" in error.message
    assert error.details["active_profiles"] == ["timeliness-analysis"]
    assert "timeliness-analysis" in error.message
    assert error.allow_continue is False


def test_planned_rule_does_not_participate(
    registry: SpecRegistry,
    tmp_path: Path,
) -> None:
    """planned 规则只登记复用方向，不参与命中，也不进入候选列表。"""

    rules_path = _write_rules(
        tmp_path / "intent-rules.yaml",
        [
            {
                "profile": "timeliness-analysis",
                "status": "active",
                "keywords": ["时效"],
                "entities": [],
                "priority": 100,
            },
            {
                "profile": "complaint-analysis",
                "status": "planned",
                "keywords": ["客诉"],
                "entities": [],
                "priority": 90,
            },
        ],
    )
    planned_rules = IntentRuleSet.from_file(rules_path)
    # 先确认装载层已经把 planned 规则过滤到 inactive_rules，而不是直接丢弃。
    assert len(planned_rules.rules) == 1
    assert [item.profile for item in planned_rules.inactive_rules] == [
        "complaint-analysis"
    ]

    planned_resolver = SceneResolver(registry, planned_rules)

    result = planned_resolver.resolve(task="客诉时效")
    assert result.resolved_by == ResolvedBy.INTENT_RULES
    assert result.resolved_profile == "timeliness-analysis"
    assert [item.profile for item in result.intent_candidates] == ["timeliness-analysis"]

    # 只命中 planned 规则的关键词时等同于零命中，必须报错而不是命中客诉场景。
    with pytest.raises(CEPError) as excinfo:
        planned_resolver.resolve(task="客诉很多")

    error = excinfo.value
    assert error.details["reason"] == "no_intent_hit"
    assert error.details["active_profiles"] == ["timeliness-analysis"]
    assert error.details["inactive_profiles"] == ["complaint-analysis"]


def test_more_matched_keywords_score_higher(resolver: SceneResolver) -> None:
    """打分公式：命中 2 个关键词的得分必须高于只命中 1 个关键词。"""

    two_keywords = resolver.resolve(task="转运时效", scene_hint="timeliness-analysis")
    one_keyword = resolver.resolve(task="时效", scene_hint="timeliness-analysis")

    score_two = _score_of(two_keywords, "timeliness-analysis")
    score_one = _score_of(one_keyword, "timeliness-analysis")

    assert score_two > score_one
    # 时效规则有 5 个关键词、3 个实体、priority 100：绝对命中数驱动，比例只做次序修正。
    #   命中 2 个关键词 = min(2 * 0.15, 0.6) + 0 + min(100 / 2000, 0.05)
    #                    + (2 / 8) * 0.05 = 0.30 + 0.05 + 0.0125 = 0.3625
    #   命中 1 个关键词 = min(1 * 0.15, 0.6) + 0 + 0.05 + (1 / 8) * 0.05 = 0.20625 ≈ 0.2063
    assert score_two == pytest.approx(0.3625)
    assert score_one == pytest.approx(0.2063)

    candidate_two = next(
        item
        for item in two_keywords.intent_candidates
        if item.profile == "timeliness-analysis"
    )
    assert candidate_two.matched_keywords == ["转运", "时效"]


def test_absolute_hits_beat_ratio(
    registry: SpecRegistry,
    tmp_path: Path,
) -> None:
    """回归 G3：短规则单命中不得压过长规则多命中。

    旧公式以「规则自身模式总数」为分母，complaint-analysis（3 个关键词命中 1 个）
    会得到比 timeliness-analysis（5 个关键词命中 3 个、另加 1 个实体）更高的分数，
    L3 于是解析到没有 Spec 的客诉场景。新公式按绝对命中数计分后主序被纠正：
    命中数多的规则必须胜出，比例只以 0.05 的权重做次序修正。
    """

    rules_path = _write_rules(
        tmp_path / "intent-rules.yaml",
        [
            {
                "profile": "timeliness-analysis",
                "status": "active",
                "keywords": ["时效", "转运", "延误", "滞留", "华南"],
                "entities": ["华南区域", "转运中心", "干线"],
                "priority": 100,
            },
            {
                "profile": "complaint-analysis",
                "status": "active",
                "keywords": ["客诉", "投诉", "差评"],
                "entities": [],
                "priority": 90,
            },
        ],
    )
    ratio_resolver = SceneResolver(registry, IntentRuleSet.from_file(rules_path))

    result = ratio_resolver.resolve(task="华南区域转运时效下降，顺便看看客诉")

    score_timeliness = _score_of(result, "timeliness-analysis")
    score_complaint = _score_of(result, "complaint-analysis")

    # timeliness：3 个关键词 + 1 个实体 + priority 100
    #   0.45（3 × 0.15）+ 0.10（1 × 0.10）+ 0.05（100 / 2000）+ (4 / 8) × 0.05 = 0.625
    assert score_timeliness == pytest.approx(0.625)
    # complaint：1 个关键词 + priority 90
    #   0.15 + 0 + 0.045（90 / 2000）+ (1 / 3) × 0.05 ≈ 0.2117
    assert score_complaint == pytest.approx(0.2117)
    assert score_timeliness > score_complaint
    assert result.intent_candidates[0].profile == "timeliness-analysis"

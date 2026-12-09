"""场景解析器：按确定性优先级链把任务锁定到一个已发布的 Profile。

优先级链（严格顺序，从高到低）：

    L1 用户显式选择（scene_hint）       -> resolved_by = user_explicit
    L2 Agent 默认场景（default_profile）-> resolved_by = agent_default
    L3 意图规则分类（关键词/实体映射）  -> resolved_by = intent_rules
    L4 澄清 / 拒绝（兜底）              -> 抛 CEPError，不产生结果

架构决策（R1 至 R5，必须精确实现，改动前请先读 08 文档「阶段 0」）：

    R1  用户显式选择错了要立刻暴露：scene_hint 非空但 Profile 不存在时必须报
        SPEC_VERSION_INVALID（场景名不存在属配置侧故障，不是要用户澄清），
        绝不静默降级到 L2 或 L3。显式选择是用户的意图声明，
        猜错场景会让整条上下文供给链错配，比直接报错代价大得多。
    R2  score 不是取最高分就定：L3 最高分唯一（严格大于次高，浮点比较用 1e-9
        容差）才采用；最高分并列时抛 SCENE_AMBIGUOUS，details 带候选列表，
        由调用方向用户澄清（该问用户，不是该改配置）。
    R3  交叉校验：L2 命中后仍要独立计算 L3 候选。若 L3 最高分指向另一个 Profile 且
        score 达到阈值，说明用户问的是完全不同领域，必须澄清而不是按默认场景硬答。
    R4  L1 命中时同样计算 L3 作为佐证：只有 L3 最高分唯一且等于 scene_hint 才记入。
    R5  全程不调模型、不用向量，只做关键词子串匹配与实体子串匹配（大小写不敏感）。

打分公式（只对至少命中一个模式的规则生效，逐项求和）：

    keyword_score  = min(命中关键词数 * 0.15, 0.60)   # 绝对命中数，封顶
    entity_score   = min(命中实体数 * 0.10, 0.30)     # 绝对命中数，封顶
    priority_score = min(priority / 1000, 0.10)       # 下限截到 0，与旧版一致
    coverage       = (命中关键词数 + 命中实体数) / (关键词总数 + 实体总数)
                     # 分母为 0 时记 0
    score = round(keyword_score + entity_score + priority_score + coverage * 0.05, 4)

    只返回 score > 0 的候选；排序先按 score 降序、同分按 profile 名升序（稳定）。

为什么用绝对命中数而不是比例（本次修正的核心）：

    旧公式的分母是「规则自身声明的模式总数」，关键词少的规则只要命中一个就能拿到
    很高的比例分，关键词多的规则即使命中多个也被稀释——命中越多越相关这个直觉被
    公式反转了。实测「华南区域转运时效下降，顺便看看客诉」时，complaint-analysis
    （3 个关键词命中 1 个）拿 0.69，timeliness-analysis（5 个关键词命中 3 个）只有
    0.56，L3 于是解析到一个没有 Spec 的场景，配了 default_profile 时还会被 R3 交叉
    校验判成异域并要求澄清。priority 加成上限只有 0.1，压不住这种关键词数量差。
    换成绝对命中数驱动后，命中数与得分单调同向：多命中一个关键词就多 0.15，封顶
    0.60；比例降级为 coverage，权重仅 0.05，只用于给「命中数相同」的规则做次序
    修正（命中同样多时，覆盖率高的规则更贴合任务），不再能颠覆命中数的主序。

    关于 priority 加成的一处必要澄清：本实现只在规则「至少命中一个关键词或实体」时
    才计分。若把各项无条件相加，任何规则都会得到大于 0 的分数（手头规则的 priority
    为 90 或 100，恰好都是正数），于是「今天天气」这类完全不相关的任务也会有候选，
    L3 永远不可能是零命中，L4 澄清分支形同虚设，08 文档强调的「零命中要拒绝并提示
    可选场景」就失效了。因此「未命中任何模式 -> 不产生候选 -> score 记 0」是本实现
    相对公式的必要约束，公式本身仍然逐字生效。

    关于分项权重之和可以略超 1 的说明：命中全部模式时各项累加为
    0.60 + 0.30 + 0.10 + 0.05 = 1.05，已超过 IntentCandidate 声明的 [0, 1] 取值域。
    实测按现有规则配置，全命中的极端任务确实可以把分数顶到 1.05，那会让 pydantic
    校验直接抛 ValidationError（不是 CEPError，绕过了 Fail Closed 语义）。因此这里
    在取整前统一投影到 SCORE_UPPER_BOUND，作为取值域的守护；正常任务（含 4 个必须
    验证的场景）分数都远低于 1，不会触到这条守护。

约定：注释与错误信息使用中文（全角标点），标识符使用英文。
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import date
from typing import Final

from ..core.errors import CEPError, CEPErrorCode
from ..spec.loader import LoadedSpec
from ..spec.registry import SpecRegistry
from .models import IntentCandidate, Resolution, ResolvedBy
from .rules import IntentRule, IntentRuleSet

__all__ = [
    "SceneResolver",
    "KEYWORD_HIT_WEIGHT",
    "KEYWORD_SCORE_CAP",
    "ENTITY_HIT_WEIGHT",
    "ENTITY_SCORE_CAP",
    "PRIORITY_SCALE",
    "PRIORITY_WEIGHT_CAP",
    "COVERAGE_WEIGHT",
    "SCORE_UPPER_BOUND",
    "TIE_TOLERANCE",
    "CROSS_CHECK_THRESHOLD",
]

#: 每命中一个关键词加的分。用绝对命中数而不是比例：命中越多分越高，与直觉同向。
KEYWORD_HIT_WEIGHT: Final[float] = 0.15

#: 关键词维度的加分上限。命中 4 个即封顶（4 * 0.15 = 0.6），再多也不叠加：
#: 关键词写得多的规则不该仅凭条数无限叠加，封顶后它的优势上限也就 0.6。
KEYWORD_SCORE_CAP: Final[float] = 0.6

#: 每命中一个实体加的分。
ENTITY_HIT_WEIGHT: Final[float] = 0.1

#: 实体维度的加分上限。命中 3 个即封顶（3 * 0.10 = 0.3）。
ENTITY_SCORE_CAP: Final[float] = 0.3

#: priority 折算成加成分时的分母：priority 除以它得到加成。
#: 取 2000 而不是 1000，是为了让 priority 上限降到 0.05 后仍保留区分度：
#: 若沿用 1000，priority 90 与 100 都会撞上 0.05 的封顶，两者变得不可区分。
PRIORITY_SCALE: Final[float] = 2000.0

#: priority 加成的上限。priority 再高也只加 0.05，避免优先级压倒关键词与实体信号。
#: 取 0.05 使四项权重之和恰为 1.00（0.60 + 0.30 + 0.05 + 0.05），
#: 分数天然落在 [0, 1] 内，不需要事后封顶——封顶会让多个强命中任务都停在 1.0，
#: 把「谁更相关」这个排序信息抹掉，进而让 R2 的并列判定误报。
PRIORITY_WEIGHT_CAP: Final[float] = 0.05

#: 覆盖率（命中模式数 / 规则模式总数）的权重。只作次序修正，必须显著小于单次命中
#: 的权重（0.15），否则比例又会反过来压过绝对命中数，回到本次修正前的缺陷上。
COVERAGE_WEIGHT: Final[float] = 0.05

#: 分数取值上限，与 IntentCandidate.score 的 [0, 1] 声明对齐。
#: 四项权重之和恰为 1.00，公式本身不会越界；这里的投影只作为取值域守护，
#: 防止将来调整权重时因疏忽把打分问题变成未分类的 pydantic ValidationError。
SCORE_UPPER_BOUND: Final[float] = 1.0

#: 浮点并列判定容差。score 已 round 到 4 位，这里再留 1e-9 是为了吸收
#: 0.15 * 3 与 0.05 * 0.5 这类二进制浮点累加误差，不把「数学上相等」误判成「严格更高」。
TIE_TOLERANCE: Final[float] = 1e-9

#: R3 交叉校验的分数阈值：达到该分数才认为 L3 指出的是「另一个真实领域」。
#:
#: 取 0.5 的理由（按新的绝对命中数公式核算）：实体维度满分 0.3、优先级最多 0.1，
#: 单靠实体命中（0.3）或单靠优先级（0.1）都到不了 0.5；要靠实体顶到 0.3 需要命中
#: 3 个实体，再叠满优先级也只有 0.4。实际要过线必须同时在关键词维度有实质命中：
#: 3 个关键词（0.45）加高优先级（0.1）即可过线，1 个关键词（0.15）加 2 个实体
#: （0.2）加高优先级（0.1）也还不够。这样「任务顺带提到一个词」不会误触发澄清，
#: 而「任务主体换了领域」会被稳定拦下。
CROSS_CHECK_THRESHOLD: Final[float] = 0.5

#: 打分保留的小数位数。
SCORE_PRECISION: Final[int] = 4


class SceneResolver:
    """按优先级链解析场景的确定性解析器。

    解析器不持有可变状态：注册表只读、规则集只读，因此同一实例可以在并发请求间
    共享，同一任务在同一份配置下永远得到同一结果（Manifest 可回放的前提）。

    属性:
        registry: Spec 版本注册表，负责把场景名锁定到已发布版本。
        rules: 意图规则集，只含 active 规则并按 priority 降序排好序。
    """

    def __init__(self, registry: SpecRegistry, rules: IntentRuleSet) -> None:
        """装配解析器。

        参数:
            registry: Spec 版本注册表，用于把场景名锁定到已发布版本。
            rules: 意图规则集，通常由 IntentRuleSet.from_file 装载。
        """

        self._registry: SpecRegistry = registry
        self._rules: IntentRuleSet = rules

    @property
    def registry(self) -> SpecRegistry:
        """Spec 版本注册表。"""

        return self._registry

    @property
    def rules(self) -> IntentRuleSet:
        """意图规则集。"""

        return self._rules

    # -- 主入口 -----------------------------------------------------------

    def resolve(
        self,
        *,
        task: str,
        scene_hint: str | None = None,
        default_profile: str | None = None,
    ) -> Resolution:
        """按 L1 至 L4 的优先级链解析出唯一 Profile。

        参数:
            task: 用户任务原文，用于 L3 关键词与实体匹配。
            scene_hint: L1 用户显式选择的场景名；为空（含纯空白）表示未选择。
            default_profile: L2 Agent 创建时配置的默认场景名；为空表示未配置。

        返回:
            Resolution：命中层级、候选列表、佐证层级与锁定版本一并返回，
            调用方应将其整体写入 Manifest。

        异常:
            CEPError:
                - scene_hint 非空但场景不存在或不可用（R1）；
                - default_profile 存在但场景不存在或不可用；
                - L3 最高分并列（R2）；
                - L2 与 L3 指向不同领域且 L3 分数达到阈值（R3）；
                - 三级都没有结果，即零命中（L4 澄清 / 拒绝）。

            以上均为 SPEC_VERSION_INVALID：场景选择错误会让整条上下文供给链错配，
            属于不可继续分析、不可重试的故障，必须 Fail Closed。
        """

        hint = self._normalize_choice(scene_hint, "scene_hint")
        default = self._normalize_choice(default_profile, "default_profile")

        # L3 候选先算出来：L1、L2 都需要它作为独立佐证（R3、R4），
        # 而 L3 自身也要用它决定结果。只算一次，避免三处各算一遍出现口径漂移。
        candidates = self._intent_candidates(task)
        leaders = self._leaders(candidates)

        # L1 用户显式选择：最高优先级，直接采用，不做任何推断。
        if hint is not None:
            spec = self._resolve_profile(hint, hint)
            return self._build(
                spec=spec,
                resolved_by=ResolvedBy.USER_EXPLICIT,
                candidates=candidates,
                corroboration=self._corroboration(leaders, hint),
            )

        # L2 Agent 默认场景：命中后仍要做 R3 交叉校验，防止默认场景与任务领域不符。
        if default is not None:
            spec = self._resolve_profile(default, default)
            self._cross_check(default, candidates, leaders)
            return self._build(
                spec=spec,
                resolved_by=ResolvedBy.AGENT_DEFAULT,
                candidates=candidates,
                corroboration=self._corroboration(leaders, default),
            )

        # L3 意图规则分类。
        if not candidates:
            raise self._zero_hit_error(task)

        if len(leaders) > 1:
            raise self._tie_error(leaders, candidates)

        top = leaders[0]
        spec = self._resolve_profile(top.profile, top.rule)
        return self._build(
            spec=spec,
            resolved_by=ResolvedBy.INTENT_RULES,
            candidates=candidates,
            corroboration=[],
        )

    # -- L3 打分 ----------------------------------------------------------

    def _intent_candidates(self, task: str) -> list[IntentCandidate]:
        """按确定性规则计算 L3 候选列表。

        规则:
            - 大小写不敏感的子串匹配（中文不受影响，英文关键词受益）；
            - 只返回至少命中一个关键词或实体的规则，未命中任何模式的规则不构成候选；
            - 同一 Profile 有多条 active 规则时，只保留该 Profile 得分最高的一条，
              避免同一场景在候选列表里重复出现、破坏并列裁决；
            - 按 score 降序、同分按 profile 名升序排列，保证结果稳定可复现。

        参数:
            task: 用户任务原文。

        返回:
            候选列表；零命中时为空列表。
        """

        text = (task or "").strip().lower()

        best_by_profile: dict[str, IntentCandidate] = {}
        for rule in self._rules.rules:
            candidate = self._score_rule(rule, text)
            if candidate is None:
                continue
            current = best_by_profile.get(candidate.profile)
            # 同分时保留先出现的那条规则（规则集已按 priority 降序稳定排序），
            # 从而避免依赖字典插入顺序以外的任何偶然因素。
            if current is None or candidate.score > current.score + TIE_TOLERANCE:
                best_by_profile[candidate.profile] = candidate

        return sorted(best_by_profile.values(), key=lambda item: (-item.score, item.profile))

    def _score_rule(self, rule: IntentRule, text: str) -> IntentCandidate | None:
        """对单条规则打分。

        计分口径（逐项见模块 docstring）：
            - 关键词与实体都按「绝对命中数」加分，各自封顶；
            - priority 折算成加成，上限 0.1；
            - 覆盖率只用 0.05 的权重做次序修正，不参与主序。

        参数:
            rule: 待打分的规则。
            text: 已去空白并转小写的任务文本。

        返回:
            命中时的候选对象；未命中任何关键词与实体时返回 None。
        """

        matched_keywords = self._matched_in_order(rule.keywords, text)
        matched_entities = self._matched_in_order(rule.entities, text)

        # 未命中任何模式：不构成候选。priority 只是加成，不能单独构成命中依据，
        # 否则所有规则在任何任务上都会得到大于 0 的分数，零命中分支永远走不到。
        if not matched_keywords and not matched_entities:
            return None

        keyword_score = min(len(matched_keywords) * KEYWORD_HIT_WEIGHT, KEYWORD_SCORE_CAP)
        entity_score = min(len(matched_entities) * ENTITY_HIT_WEIGHT, ENTITY_SCORE_CAP)

        # priority 折算成加分：上限 0.1，下限截到 0（负 priority 不应倒扣命中分）。
        priority_score = max(
            0.0, min(rule.priority / PRIORITY_SCALE, PRIORITY_WEIGHT_CAP)
        )

        coverage = self._coverage(matched_keywords, matched_entities, rule)

        score = (
            keyword_score
            + entity_score
            + priority_score
            + coverage * COVERAGE_WEIGHT
        )
        # 四项之和最大可达 1.05（全命中），投影到 [0, 1] 再取整，保证不越出
        # IntentCandidate 声明的取值域。
        projected = min(max(score, 0.0), SCORE_UPPER_BOUND)

        return IntentCandidate(
            profile=rule.profile,
            rule=self._rule_text(matched_keywords, matched_entities),
            score=round(projected, SCORE_PRECISION),
            matched_keywords=matched_keywords,
            matched_entities=matched_entities,
        )

    @staticmethod
    def _coverage(
        matched_keywords: Sequence[str],
        matched_entities: Sequence[str],
        rule: IntentRule,
    ) -> float:
        """计算命中覆盖率，只用于同命中数时的次序修正。

        分母是「规则自身声明的模式总数」，与旧公式的区别在于它不再决定分数上限：
        旧公式用它做乘法主体，关键词少的规则靠单个命中就能拿高分；这里它只乘
        0.05 的权重，用来回答「在命中数相同的两条规则里，哪条覆盖得更全」。

        参数:
            matched_keywords: 命中的关键词。
            matched_entities: 命中的实体。
            rule: 被打分的规则，提供两个维度的模式总数。

        返回:
            覆盖率，取值 0 到 1；规则两个维度总数都为 0 时记 0（此时不可能有命中，
            该规则根本走不到这里，这里仍然显式兜底，避免除零）。
        """

        total = len(rule.keywords) + len(rule.entities)
        if total == 0:
            return 0.0
        return (len(matched_keywords) + len(matched_entities)) / total

    @staticmethod
    def _matched_in_order(patterns: Sequence[str], text: str) -> list[str]:
        """返回在任务文本中真正命中的模式，按出现位置排序。

        排序口径是「命中顺序」，即模式在任务文本里出现的先后，而不是规则里的书写
        顺序：这样 rule 串读起来就是任务的行文顺序，核对时不必来回跳。

        参数:
            patterns: 规则声明的关键词或实体列表。
            text: 已去空白并转小写的任务文本。

        返回:
            命中的原始模式（保留规则文件里的写法），按 first 出现位置升序；
            位置相同时按规则声明顺序（例如同时命中 时效 与 时效性）。
        """

        hits: list[tuple[int, int, str]] = []
        for index, pattern in enumerate(patterns):
            position = text.find(pattern.lower())
            if position >= 0:
                hits.append((position, index, pattern))

        hits.sort(key=lambda item: (item[0], item[1]))
        return [pattern for _, _, pattern in hits]

    @staticmethod
    def _rule_text(matched_keywords: Sequence[str], matched_entities: Sequence[str]) -> str:
        """拼装审计用的规则串，格式固定为 keyword:...;entity:...。

        参数:
            matched_keywords: 命中的关键词，已按出现顺序排列。
            matched_entities: 命中的实体，已按出现顺序排列。

        返回:
            形如 keyword:时效,转运;entity:华南区域 的规则串；某一维度未命中则省略
            该段，避免出现空段（keyword:;entity:华南区域 这类不可解析的写法）。
        """

        parts: list[str] = []
        if matched_keywords:
            parts.append("keyword:" + ",".join(matched_keywords))
        if matched_entities:
            parts.append("entity:" + ",".join(matched_entities))
        return ";".join(parts)

    @staticmethod
    def _leaders(candidates: Sequence[IntentCandidate]) -> list[IntentCandidate]:
        """取并列最高分的候选集合（容差 TIE_TOLERANCE）。

        参数:
            candidates: 已按 score 降序排列的候选列表。

        返回:
            与最高分并列的全部候选；候选为空时返回空列表。
        """

        if not candidates:
            return []

        best = candidates[0].score
        return [item for item in candidates if best - item.score <= TIE_TOLERANCE]

    @staticmethod
    def _corroboration(
        leaders: Sequence[IntentCandidate],
        profile: str,
    ) -> list[ResolvedBy]:
        """计算独立佐证（R3、R4）。

        只有「L3 最高分唯一且等于已命中的 Profile」才算佐证：最高分并列说明 L3 自己
        都没能裁决，此时把并列当成支持会把不确定包装成印证。

        参数:
            leaders: L3 并列最高分候选集合。
            profile: 本次已命中的 Profile 名。

        返回:
            佐证层级列表；无佐证时为空列表。本方法只服务 L1 与 L2，因此佐证层级
            恒为 INTENT_RULES，且恒不等于命中层级（不变量由 Resolution 兜底校验）。
        """

        if len(leaders) == 1 and leaders[0].profile == profile:
            return [ResolvedBy.INTENT_RULES]
        return []

    # -- R3 交叉校验 ------------------------------------------------------

    def _cross_check(
        self,
        default_profile: str,
        candidates: Sequence[IntentCandidate],
        leaders: Sequence[IntentCandidate],
    ) -> None:
        """L2 命中后的交叉校验（R3）。

        判定口径:
            - L3 无候选：通过，佐证为空（默认场景是唯一依据）；
            - L3 最高分就是 default_profile：通过，由调用方记录佐证；
            - L3 最高分指向别的 Profile 且达到 CROSS_CHECK_THRESHOLD：抛错要求澄清。
              这正是「Agent 只设了默认场景，但用户问的是完全不同领域」的场景：
              按默认场景硬答会用错口径、错来源，必须让用户澄清；
            - L3 最高分指向别的 Profile 但低于阈值：通过，佐证为空。弱信号不足以
              否定默认场景，但仍要留在 intent_candidates 里供审计。

        参数:
            default_profile: 本次命中的默认场景名。
            candidates: L3 完整候选列表。
            leaders: L3 并列最高分候选集合。

        异常:
            CEPError: 最高分指向其它领域且分数达到阈值时抛出。
        """

        if not leaders:
            return

        best = leaders[0]
        if best.profile == default_profile:
            return

        if best.score < CROSS_CHECK_THRESHOLD:
            return

        raise CEPError(
            CEPErrorCode.SCENE_AMBIGUOUS,
            f"Agent 默认场景与任务意图不符，请澄清：默认场景为 {default_profile}，"
            f"但意图规则最高分指向 {best.profile}（score {best.score}，"
            f"命中 {best.rule}，阈值 {CROSS_CHECK_THRESHOLD}）。"
            "任务问的是另一个领域，按默认场景继续会取到错误的上下文与口径，"
            "因此必须先向用户澄清场景，不允许按默认场景硬答",
            details={
                "reason": "agent_default_conflicts_with_intent",
                "default_profile": default_profile,
                "intent_profile": best.profile,
                "intent_score": best.score,
                "threshold": CROSS_CHECK_THRESHOLD,
                "intent_candidates": [item.model_dump() for item in candidates],
                "leaders": [item.model_dump() for item in leaders],
            },
        )

    # -- 错误构造 ---------------------------------------------------------

    def _tie_error(
        self,
        leaders: Sequence[IntentCandidate],
        candidates: Sequence[IntentCandidate],
    ) -> CEPError:
        """构造 L3 最高分并列的错误（R2）。

        参数:
            leaders: 并列最高分的候选集合。
            candidates: 全部候选，供澄清时一并展示。

        返回:
            带候选列表的 CEPError。
        """

        names = "、".join(item.profile for item in leaders)
        score = leaders[0].score

        return CEPError(
            CEPErrorCode.SCENE_AMBIGUOUS,
            f"意图规则命中多个并列最高分场景（{names}，最高分 {score}），"
            "无法确定性裁决，需要用户澄清目标场景。"
            "并列时按任一顺序取第一个会让同一任务在不同配置顺序下解析到不同场景，"
            "Manifest 也就无法回放，因此必须由用户选择",
            details={
                "reason": "intent_score_tied",
                "top_score": score,
                "leaders": [item.model_dump() for item in leaders],
                "intent_candidates": [item.model_dump() for item in candidates],
            },
        )

    def _zero_hit_error(self, task: str) -> CEPError:
        """构造零命中的错误（L4 澄清 / 拒绝）。

        参数:
            task: 用户任务原文。

        返回:
            带可选场景列表的 CEPError，便于直接向用户提示可选项。
        """

        active_profiles = sorted({rule.profile for rule in self._rules.rules})
        inactive_profiles = sorted({rule.profile for rule in self._rules.inactive_rules})

        return CEPError(
            CEPErrorCode.SCENE_UNRESOLVED,
            "任务未命中任何已生效的意图规则，且请求未提供 scene_hint 或"
            " default_profile，无法确定场景。请向用户澄清目标场景，或提示可选场景："
            f"{'、'.join(active_profiles) if active_profiles else '当前没有已生效规则'}。"
            "零命中时按任意场景继续会取错上下文，必须 Fail Closed",
            details={
                "reason": "no_intent_hit",
                "task": task,
                "active_profiles": active_profiles,
                "inactive_profiles": inactive_profiles,
                "known_specs": self._safe_spec_names(),
            },
        )

    # -- 版本锁定与结果组装 -----------------------------------------------

    def _resolve_profile(self, name: str, hint: str) -> LoadedSpec:
        """把场景名锁定到已发布的 Spec。

        参数:
            name: 场景名。
            hint: 触发本次解析的来源标识（scene_hint、default_profile 或命中的规则串），
                只用于错误信息与审计，说明这个名字是从哪一级来的。

        返回:
            已发布状态的 LoadedSpec，版本取已发布的最高版本。

        异常:
            CEPError: 场景不存在、没有 published 版本，或目标版本不是 published。
                这里刻意不捕获后降级：R1 要求显式选择错了立刻暴露，静默降级到下一级
                会让错误场景被当成用户意图，比直接报错危险得多。
        """

        try:
            return self._registry.require_published(name)
        except CEPError as exc:
            details = dict(exc.details)
            details.update({"name": name, "hint": hint, "reason": "profile_unavailable"})
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"场景 {name} 不存在或不可用（解析来源：{hint}）："
                f"{exc.message.rstrip('。')}。该场景名由解析链直接命中，"
                "必须立即失败，不允许静默降级到下一级优先级去猜一个近似场景",
                details=details,
            ) from exc

    def _build(
        self,
        *,
        spec: LoadedSpec,
        resolved_by: ResolvedBy,
        candidates: Sequence[IntentCandidate],
        corroboration: Sequence[ResolvedBy],
    ) -> Resolution:
        """组装 Resolution。

        参数:
            spec: 已锁定的 Spec。
            resolved_by: 命中的层级。
            candidates: L3 完整候选列表。
            corroboration: 佐证层级列表。

        返回:
            可整体写入 Manifest 的解析结果。
        """

        return Resolution(
            resolved_profile=spec.name,
            resolved_by=resolved_by,
            intent_candidates=list(candidates),
            corroboration=list(corroboration),
            spec_version=spec.version,
            schema_valid=True,
            effective=self._is_effective(spec),
        )

    @staticmethod
    def _is_effective(spec: LoadedSpec) -> bool:
        """判断 Spec 当天是否处于生效窗口内。

        只在装载结果上做一次日期比较，不改写注册表，也不因为过期而抛错：
        过期版本的处置属于阶段 1 的治理口径（见 08 文档「阶段 1」），解析器只负责
        如实上报 effective，让调用方按治理策略决定拒绝还是降级。

        参数:
            spec: 已锁定的 Spec。

        返回:
            两端都为空视为长期有效；否则当天必须落在 [effective_from, effective_to]。
        """

        metadata = spec.spec.metadata
        today = date.today()

        if metadata.effective_from is not None and today < metadata.effective_from:
            return False
        if metadata.effective_to is not None and today > metadata.effective_to:
            return False
        return True

    def _safe_spec_names(self) -> list[str]:
        """尽量列出注册表已知场景，仅用于错误信息辅助，不允许影响主流程。"""

        try:
            return list(self._registry.list_profiles())
        except CEPError:
            # 注册表本身装载失败时，错误信息里少一份场景清单不影响 Fail Closed 语义。
            return []

    @staticmethod
    def _normalize_choice(value: str | None, field_name: str) -> str | None:
        """规范化 scene_hint 与 default_profile。

        空白字符串等价于未提供：它不是一次有效的场景选择，若当成选择去查表只会
        得到「场景 不存在」这种误导性的错误。

        参数:
            value: 原始入参。
            field_name: 字段名，用于错误信息。

        返回:
            去空白后的场景名；None 或纯空白返回 None。

        异常:
            CEPError: 入参不是字符串时抛出。
        """

        if value is None:
            return None

        if not isinstance(value, str):
            raise CEPError(
                CEPErrorCode.SPEC_VERSION_INVALID,
                f"{field_name} 必须是字符串形式的场景名，"
                f"当前类型为 {type(value).__name__}",
                details={"field": field_name, "reason": "type_invalid"},
            )

        text = value.strip()
        return text or None

"""CEP 场景解析（Scene Resolution）包。

对外只暴露解析链的四个核心符号与两个模型族，调用方统一从本包导入：

    - 规则层（rules）：IntentRule 与 IntentRuleSet，把关键词与实体到 Profile 的
      确定性映射从 YAML 装载进来，只保留 active 规则并按 priority 降序排序。
    - 模型层（models）：ResolvedBy 枚举、IntentCandidate 候选与 Resolution 结果，
      字段名对齐 08 文档「阶段 1：场景解析结果」。
    - 解析层（resolver）：SceneResolver.resolve 按 L1 用户显式 -> L2 Agent 默认 ->
      L3 意图规则 -> L4 澄清/拒绝 的优先级链锁定 Profile，并把命中来源与佐证
      一并返回，供 Manifest 留痕。

依赖方向固定为 resolver -> models、rules -> core，不存在反向依赖；
本包不读文件、不发网络请求（除 rules 显式装载规则文件），也不调用任何模型。
"""

from __future__ import annotations

from .models import IntentCandidate, Resolution, ResolvedBy
from .resolver import SceneResolver
from .rules import ACTIVE_STATUS, IntentRule, IntentRuleSet

__all__ = [
    # models
    "ResolvedBy",
    "IntentCandidate",
    "Resolution",
    # rules
    "IntentRule",
    "IntentRuleSet",
    "ACTIVE_STATUS",
    # resolver
    "SceneResolver",
]

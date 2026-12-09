---
name: fixture-skill
description: 测试用的技能正文，用于验证 frontmatter 会被剥掉、正文会注入稳定段。
---

# 测试技能：口径取数纪律

## 1. 何时使用

当任务问「某区域时效为什么下降」时使用本技能。

## 2. 取数顺序

1. 先调 query_metric 拿口径版本。
2. 再调 query_ontology 对齐实体。
3. 最后调 search_kb 找 SOP。

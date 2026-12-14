/**
 * 系统提示词（system-prompt）：宿主侧只剩「把 SDK 拼好的整段交出去」。
 *
 * 稳定段顺序、工具段逐行格式、空内容段跳过、多口径清单何时展开、取证要求何时出现，
 * 都是 DECISIONS D7 要求「分段与整段由同一份数据生成」的内容，实现只有一处：SDK 的
 * prompt-builder。宿主再拼一遍必然漂移，而漂移的表现是「同一份 Profile 在支持分段的
 * 宿主与只收整段的宿主上行为不同」——不会报错，只会让结论不同。
 *
 * 本模块因此只保留三个门面函数：整段（composeSystemPrompt）、只有稳定段
 * （buildSystemPrompt）、只切工具段（buildToolPolicySection）。三者都不产出新内容。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { TOOL_SECTION_TITLE, normalizeStableSections, renderStableSections, renderToolSection } from './sdk.js'

/**
 * 仅拼稳定段（保留给只想要前缀的调用方与既有用例）。
 *
 * 参数: profile、options.includeSectionSource（缺省 false——来源标注会污染提示词前缀，
 * 破坏宿主的前缀缓存命中）。
 * 返回: string；没有任何可用稳定段时为空串。
 */
export function buildSystemPrompt(profile, options) {
  return renderStableSections(normalizeStableSections(profile), options)
}

/**
 * 从整段提示词里切出工具段（保留给诊断与既有用例）。
 *
 * 参数: profile（保留在签名里，兼容旧调用方）、plan（含 systemPrompt 时以它为准）。
 * 返回: string；计划里没有工具段时退回 SDK 的「本场景未声明任何工具」说明。
 */
export function buildToolPolicySection(profile, plan) {
  if (plan === null || plan === undefined) return ''
  const prompt = typeof plan.systemPrompt === 'string' ? plan.systemPrompt : ''
  const index = prompt.indexOf(TOOL_SECTION_TITLE)
  return index < 0 ? renderToolSection([]) : prompt.slice(index).trim()
}

/**
 * 组装本运行时实际下发给 SDK 的 system prompt。
 *
 * 计划里已经是最终形态（稳定段 → 工具段 → Skill 段，其中 Skill 正文在挂载期由
 * DECISIONS D1 注入），这里不再追加任何内容，否则同一段纪律会被念两遍。
 * @param {object} profile 校验过的 Profile（计划缺失时回落到只含稳定段的提示词）。
 * @param {object} plan 挂载计划。
 * @returns {string}
 */
export function composeSystemPrompt(profile, plan) {
  if (plan !== null && plan !== undefined && typeof plan.systemPrompt === 'string') return plan.systemPrompt
  return buildSystemPrompt(profile)
}

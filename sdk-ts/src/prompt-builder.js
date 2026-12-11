/**
 * 提示词组装（prompt-builder）：稳定段与工具段的唯一渲染口径。
 *
 * 【为什么单独成文件】
 * DECISIONS D7 判定 MountPlan 必须同时给出 systemPrompt（整段）与 stableSections
 * （分段）。两者如果由两处代码各拼一遍，迟早漂移，而漂移的表现是「同一份 Profile
 * 在支持分段的宿主与只收整段的宿主上行为不同」——这种差异不会报错，只会让结论不同。
 * 因此本文件是唯一渲染点：分段与整段由同一份数据、同一段代码产出。
 *
 * 【空内容段为什么整段跳过】
 * 留一个空标题会让模型以为「这一段本来该有内容但丢了」，而实际是配置里就没写。
 * 两种情况的处置完全不同，因此宁可让这段彻底不出现。
 *
 * 【无工具时为什么也必须出段】
 * 空串会让模型以为工具说明丢了，从而用通用能力替代取数，产出一份看起来正常、
 * 实际不可审计的结论。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { isPlainObject } from './errors.js'

/** 工具段标题：固定文本，契约的一部分。 */
export const TOOL_SECTION_TITLE = '## 可用工具与口径'

/** 有工具时的引导语。 */
export const TOOL_LIST_INTRO =
  '只可使用下列工具；未列出的工具（含宿主自带的 Bash、Read、Write 等）对本场景一律不可用。'

/** 没有任何工具时的回落说明：必须明确到「没有取数能力」，不能留空。 */
export const NO_TOOLS_TEXT =
  '本场景未声明任何工具：没有任何取数能力可用。不得假设存在工具，也不得以通用能力替代取数；缺少数据时必须说明缺少取数通道。'

/** 多口径清单的引导语。 */
export const MEASURE_LIST_INTRO = '本场景还固化了这些口径版本，按问题涉及的指标取用：'

/** 取证要求：只由 require_source_uri 为 true 触发。 */
export const SOURCE_URI_REQUIREMENT = '回答用到的每个事实都必须带 source_uri，否则视为未取证。'

/** 稳定段缺名时的回落名。 */
export const UNNAMED_SECTION = 'unnamed'

/** 逐行渲染的单个口径常量键，顺序即契约顺序。 */
const CONSTRAINT_LINE_KEYS = Object.freeze(['measure', 'definition_version', 'valid_from'])

/** 多口径清单里每项参与拼行的键，顺序即契约顺序。 */
const MEASURE_ITEM_KEYS = Object.freeze(['measure', 'definition_version', 'valid_from'])

/**
 * 把 Profile.stable_sections 归一化成保留分段结构的数组。
 *
 * 规则：非对象项跳过；正文去首尾空白后为空则整段跳过；段名为空回落 unnamed；
 * source 为空串或缺失时不输出该键（schema 允许省略）。
 *
 * @param {unknown} profile Profile 对象。
 * @returns {Array<{section: string, content: string, source?: string}>} 稳定段数组。
 */
export function normalizeStableSections(profile) {
  const sections = isPlainObject(profile) && Array.isArray(profile.stable_sections)
    ? profile.stable_sections
    : []
  const result = []
  for (const item of sections) {
    if (isPlainObject(item) === false) continue
    const content = typeof item.content === 'string' ? item.content.trim() : ''
    if (content === '') continue
    const rawName = typeof item.section === 'string' ? item.section.trim() : ''
    const section = rawName === '' ? UNNAMED_SECTION : rawName
    const entry = { section, content }
    const source = typeof item.source === 'string' ? item.source.trim() : ''
    if (source !== '') entry.source = source
    result.push(entry)
  }
  return result
}

/**
 * 渲染稳定段（段间空行，标题为 ## 段名）。
 *
 * includeSectionSource 为 true 且该段有来源时，标题追加「（来源 <source>）」。
 * 缺省关闭：来源标注会污染提示词前缀，破坏宿主的前缀缓存命中。
 *
 * @param {Array<{section: string, content: string, source?: string}>} sections 稳定段数组。
 * @param {object} [options] 选项，读 includeSectionSource。
 * @returns {string} 渲染结果，没有稳定段时为空串。
 */
export function renderStableSections(sections, options) {
  const list = Array.isArray(sections) ? sections : []
  const settings = isPlainObject(options) ? options : {}
  const includeSource = settings.includeSectionSource === true
  const blocks = []
  for (const section of list) {
    if (isPlainObject(section) === false) continue
    const name = typeof section.section === 'string' && section.section.trim() !== ''
      ? section.section.trim()
      : UNNAMED_SECTION
    const content = typeof section.content === 'string' ? section.content.trim() : ''
    if (content === '') continue
    const source = typeof section.source === 'string' ? section.source.trim() : ''
    const title = includeSource && source !== ''
      ? '## ' + name + '（来源 ' + source + '）'
      : '## ' + name
    blocks.push(title + '\n' + content)
  }
  return blocks.join('\n\n')
}

/**
 * 渲染单个工具块。
 *
 * 行序是契约的一部分：名称与说明、口径常量、多口径清单、取证要求、接入点。
 * @param {object} tool 工具渲染描述 {name, channel, description, constraints, serverName}。
 * @returns {string} 该工具的文本块。
 */
export function renderToolBlock(tool) {
  const item = isPlainObject(tool) ? tool : {}
  const name = typeof item.name === 'string' ? item.name.trim() : ''
  const channel = typeof item.channel === 'string' ? item.channel.trim() : ''
  const description = typeof item.description === 'string' ? item.description.trim() : ''
  const constraints = isPlainObject(item.constraints) ? item.constraints : {}

  const lines = [
    '- ' + name + '（通道 ' + channel + '）：' + (description === '' ? '未提供说明' : description)
  ]

  for (const key of CONSTRAINT_LINE_KEYS) {
    const value = constraints[key]
    if (typeof value === 'string' && value.trim() !== '') {
      lines.push('  ' + key + '：' + value.trim())
    }
  }

  const measureItems = renderMeasureList(constraints.measures)
  if (measureItems.length > 0) {
    lines.push('  ' + MEASURE_LIST_INTRO)
    for (const measureItem of measureItems) lines.push(measureItem)
  }

  if (constraints.require_source_uri === true) {
    lines.push('  ' + SOURCE_URI_REQUIREMENT)
  }

  const serverName = typeof item.serverName === 'string' ? item.serverName.trim() : ''
  if (channel === 'mcp' && serverName !== '') {
    lines.push('  接入点：' + serverName + '（MCP）')
  }

  return lines.join('\n')
}

/**
 * 渲染多口径清单，只在多于一条时展开。
 *
 * 单条时不展开，因为它已经由 measure / definition_version 行承载，
 * 展开会让同一口径在提示词里出现两遍。
 * @param {unknown} measures constraints.measures。
 * @returns {string[]} 每项一行（含缩进），不展开时为空数组。
 */
export function renderMeasureList(measures) {
  const list = Array.isArray(measures) ? measures : []
  if (list.length <= 1) return []
  const items = []
  for (const measure of list) {
    if (isPlainObject(measure) === false) continue
    const parts = []
    for (const key of MEASURE_ITEM_KEYS) {
      const value = measure[key]
      if (typeof value === 'string' && value.trim() !== '') parts.push(value.trim())
    }
    if (parts.length > 0) items.push('  - ' + parts.join(' / '))
  }
  return items
}

/**
 * 渲染工具段（标题 + 引导语 + 工具块，或整段回落为「没有取数能力」）。
 *
 * 工具按传入顺序渲染，不排序：声明顺序是业务可读性的一部分，排序会打乱
 * 「先查指标、再查本体、最后检索知识库」的阅读顺序。
 * @param {object[]} tools 工具渲染描述数组，调用方已剔除不认识的 channel 与空名工具。
 * @returns {string} 工具段文本。
 */
export function renderToolSection(tools) {
  const list = Array.isArray(tools) ? tools : []
  if (list.length === 0) return TOOL_SECTION_TITLE + '\n' + NO_TOOLS_TEXT
  const blocks = list.map((tool) => renderToolBlock(tool))
  return TOOL_SECTION_TITLE + '\n' + TOOL_LIST_INTRO + '\n\n' + blocks.join('\n\n')
}

/**
 * 拼出整段 systemPrompt 与分段结构（同一份数据、同一次渲染）。
 * @param {object} input {sections, tools, includeSectionSource}。
 * @returns {{systemPrompt: string, stableSections: object[]}} 提示词产物。
 */
export function buildPrompt(input) {
  const source = isPlainObject(input) ? input : {}
  const stableSections = Array.isArray(source.sections) ? source.sections : []
  const options = { includeSectionSource: source.includeSectionSource === true }
  const stableText = renderStableSections(stableSections, options)
  const toolText = renderToolSection(source.tools)
  const systemPrompt = stableText === '' ? toolText : stableText + '\n\n' + toolText
  return { systemPrompt, stableSections, stableText, toolText }
}

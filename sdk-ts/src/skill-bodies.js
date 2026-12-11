/**
 * Skill 正文装载（skill-bodies）：把 MountPlan.skills 指向的文件读成可注入的正文。
 *
 * 【为什么这一步不进 buildMountPlan】
 * DECISIONS D1 裁决 Skill 正文必须注入 systemPrompt，但 buildMountPlan 是纯函数，
 * 不能读盘。因此接入计划只带 {name, path, providerKey}，读正文由本函数完成，
 * 两个宿主适配器都调它。这样注入行为由 SDK 统一，而不是各写一遍。
 *
 * 【为什么去 frontmatter】
 * SKILL.md 的 YAML frontmatter 是给宿主做元数据索引的，不是给模型看的正文。
 * 原样注入会让模型把 name、description 当方法论的一部分读，浪费上下文且容易误读。
 *
 * 【为什么文件缺失不抛错】
 * 缺一份 Skill 只是少一段行为指引，不应该让整个场景起不来；但必须报告出来，
 * 由适配器播报——静默跳过的表现是「配置里明明写了，模型却不知道」，人只会去怀疑模型。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { readFileSync } from 'node:fs'

import { isPlainObject } from './errors.js'

/**
 * 去掉 Markdown 文件开头的 YAML frontmatter。
 * @param {string} text 文件原文。
 * @returns {string} 去掉 frontmatter 后的正文（去首尾空白）。
 */
export function stripFrontmatter(text) {
  const source = typeof text === 'string' ? text.replace(/^\uFEFF/, '') : ''
  if (source.startsWith('---\n') === false && source.startsWith('---\r\n') === false) {
    return source.trim()
  }
  const lines = source.split('\n')
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      return lines.slice(index + 1).join('\n').trim()
    }
  }
  // 没有闭合分隔线：整份内容按正文处理，不吞掉文件。
  return source.trim()
}

/**
 * 装载接入计划里全部 Skill 的正文。
 *
 * @param {unknown} plan MountPlan（只读 skills 字段）。
 * @param {object} [options] {logger}。
 * @returns {{bodies: Array<{name: string, path: string, providerKey: string, content: string, missing: boolean}>, warnings: string[]}} 装载结果。
 */
export function loadSkillBodies(plan, options) {
  const settings = isPlainObject(options) ? options : {}
  const logger = settings.logger
  const skills = isPlainObject(plan) && Array.isArray(plan.skills) ? plan.skills : []
  const bodies = []
  const warnings = []

  for (const skill of skills) {
    if (isPlainObject(skill) === false) continue
    const name = typeof skill.name === 'string' ? skill.name : ''
    const path = typeof skill.path === 'string' ? skill.path : ''
    const providerKey = typeof skill.providerKey === 'string' ? skill.providerKey : ''
    if (path === '') {
      warnings.push('Skill ' + name + ' 没有声明文件路径，正文无法注入：这条能力在模型侧等于不存在。')
      bodies.push({ name, path, providerKey, content: '', missing: true })
      continue
    }
    let content = ''
    let missing = false
    try {
      content = stripFrontmatter(readFileSync(path, 'utf8'))
    } catch (cause) {
      missing = true
      warnings.push(
        'Skill ' + name + ' 的正文读取失败（' + path + '）：' + String(cause) + '。' +
          '宿主侧将缺少这段行为指引，请检查路径是否随代码一起发布。'
      )
      if (isPlainObject(logger) && typeof logger.warn === 'function') {
        logger.warn('Skill 正文读取失败：' + name + '（' + path + '）')
      }
    }
    if (missing === false && content === '') {
      warnings.push('Skill ' + name + ' 的正文为空（' + path + '）：注入空内容不会改变模型行为，请检查文件是否只写了 frontmatter。')
    }
    bodies.push({ name, path, providerKey, content, missing })
  }

  return { bodies, warnings }
}

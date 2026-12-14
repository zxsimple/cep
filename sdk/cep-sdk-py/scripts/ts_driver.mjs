#!/usr/bin/env node
/**
 * TS 侧差分驱动器（ts_driver.mjs）：给 Python 差分脚本提供「同一份输入算出什么」的答案。
 *
 * 【为什么单独一个 driver，而不是让 Python 直接调 node 一行脚本】
 * 差分要覆盖三种输入（规范化语料、随机语料、真实 Profile 的接入计划），每种都需要
 * 读文件、批量算、一次性回传结果。写在内联脚本里一长串转义会让人不敢改；单独成文件
 * 之后，Python 侧只负责准备输入与比对，逻辑两侧各有一份、互不借用。
 *
 * 【入参形态】
 *   node ts_driver.mjs <request.json>
 *   request.mode = canonical：读 valuesPath 指向的 JSON 数组，逐项算规范化文本与摘要；
 *   request.mode = plan：读 casesPath 指向的数组（每项含 profile 与 options），
 *     逐项算 buildMountPlan 的规范化文本与摘要；实现抛错时回 {error: {name}}；
 *   request.mode = helpers：读 casesPath 指向的数组（每项含 fn 与调用参数），
 *     逐项算三个适配器助手的返回值并渲染成规范化文本与摘要。三个助手两侧同名同义，
 *     因此差分不需要额外翻译层。
 *   request.mode = scene：读 casesPath 指向的数组（每项含 fn 与调用参数），
 *     逐项算场景解析四个函数的结果。抛错时回 {error: {name, message, code,
 *     availableScenes}}——错误文案也是契约的一部分，只比名字会漏掉「两种语言各自
 *     编一句提示」这种漂移。
 *
 * 输出到标准输出：一个 JSON 对象 {results: [...]}。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(SCRIPT_DIR, '..')
// 目录收进 sdk/py 之后多了一层：PACKAGE_ROOT 是 sdk/py，仓库根要退两级。
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')

const { canonicalJson, sha256Hex } = await import(resolve(REPO_ROOT, 'sdk', 'cep-sdk-ts', 'canonical.js'))
const {
  buildMountPlan,
  isToolAllowed,
  toolArgumentView,
  extractToolResultText,
  normalizeIntentRules,
  matchIntent,
  resolveScene,
  intentRulesOf
} = await import(resolve(REPO_ROOT, 'sdk', 'cep-sdk-ts', 'index.js'))

/**
 * 适配器助手的分派表：函数名与调用方式。取文本包成 {text}，与 Python 侧同构。
 * @type {Record<string, (item: any) => any>}
 */
const HELPER_CALLS = {
  isToolAllowed: (item) => isToolAllowed(item.plan, item.toolName),
  toolArgumentView: (item) => toolArgumentView(item.plan, item.toolName),
  extractToolResultText: (item) => ({ text: extractToolResultText(item.value) })
}

/**
 * 场景解析的分派表：与 Python 侧同名同义。matchIntent 与 intentRulesOf 的返回值
 * 分别包成 {candidate} 与 {rules}，让「零命中」与「空规则」也能被规范化文本表达
 * （null 与 [] 在规范化 JSON 里是不同的值，包装后两侧比较的是同一层语义）。
 * @type {Record<string, (item: any) => any>}
 */
const SCENE_CALLS = {
  normalizeIntentRules: (item) => normalizeIntentRules(item.rules),
  matchIntent: (item) => ({ candidate: matchIntent(item.task, item.rules) }),
  resolveScene: (item) =>
    resolveScene({
      task: item.task,
      rules: item.rules,
      lastScene: item.lastScene,
      defaultScene: item.defaultScene
    }),
  intentRulesOf: (item) => ({ rules: intentRulesOf(item.profile) })
}

/**
 * 把一次抛错渲染成可比对的形状。
 * @param {unknown} error 捕获到的异常。
 * @returns {object} 含 name、message、code、availableScenes 的对象。
 */
function renderError(error) {
  const name = String(error && error.name === undefined ? 'Error' : error.name)
  const message = String(error && error.message === undefined ? error : error.message)
  const code = error && typeof error.code === 'string' ? error.code : null
  const scenes = error && Array.isArray(error.availableScenes) ? error.availableScenes.slice() : []
  return { error: { name, message, code, availableScenes: scenes } }
}

/**
 * 把一项结果渲染成「规范化文本加摘要」。
 * @param {unknown} value 任意 JSON 值。
 * @returns {{canonical: string, digest: string}} 结果。
 */
function render(value) {
  const canonical = canonicalJson(value)
  return { canonical, digest: 'sha256:' + sha256Hex(canonical) }
}

const requestPath = process.argv[2]
if (requestPath === undefined) {
  process.stderr.write('[用法错误] 需要一个请求文件路径。\n')
  process.exit(2)
}

const request = JSON.parse(readFileSync(requestPath, 'utf8'))
let results = []

if (request.mode === 'canonical') {
  const values = JSON.parse(readFileSync(request.valuesPath, 'utf8'))
  results = values.map((value) => render(value))
} else if (request.mode === 'plan') {
  const items = JSON.parse(readFileSync(request.casesPath, 'utf8'))
  results = items.map((item) => {
    try {
      return render(buildMountPlan(item.profile, item.options === undefined ? {} : item.options))
    } catch (error) {
      return { error: { name: String(error && error.name === undefined ? 'Error' : error.name) } }
    }
  })
} else if (request.mode === 'helpers') {
  const items = JSON.parse(readFileSync(request.casesPath, 'utf8'))
  results = items.map((item) => {
    try {
      const call = HELPER_CALLS[item.fn]
      if (call === undefined) throw new Error('未知的助手名：' + String(item.fn))
      return render(call(item))
    } catch (error) {
      return { error: { name: String(error && error.name === undefined ? 'Error' : error.name) } }
    }
  })
} else if (request.mode === 'scene') {
  const items = JSON.parse(readFileSync(request.casesPath, 'utf8'))
  results = items.map((item) => {
    try {
      const call = SCENE_CALLS[item.fn]
      if (call === undefined) throw new Error('未知的场景解析函数名：' + String(item.fn))
      return render(call(item))
    } catch (error) {
      // 场景解析的抛错是契约的一部分（错误类型、错误码、错误文案），必须整体回传。
      return render(renderError(error))
    }
  })
} else {
  process.stderr.write('[用法错误] 不认识的 mode：' + String(request.mode) + '\n')
  process.exit(2)
}

process.stdout.write(JSON.stringify({ results }))

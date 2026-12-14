#!/usr/bin/env node
/**
 * 契约用例 harness：把 sdk/spec/cases 下的用例真正跑起来。
 *
 * 【为什么必须按 target 分派，而不是按 group 名】
 * group 是「用例主题」，target 是「被测函数」。两者将来会分叉：例如新增一组测
 * loadSkillBodies 的用例，主题可能仍归在 prompt-assembly 下。靠 group 名推断的
 * harness 会在那天静默跑错函数，而错跑出来的结果往往还是「通过」的——比直接报错
 * 难查得多。因此本脚本只认每组顶层的 target 字段。
 *
 * 【expect 是子集断言】
 * expect 里出现的每个字段都必须与实现输出深度相等；未出现的字段不参与比较。
 * 数组按长度与顺序逐项比较；对象逐键比较，实现多出来的键不参与判定。
 *
 * 【expect.error 有两种含义】
 * 账本记录本身就有顶层 error 字段，因此「含 error 即抛错」只对两种形态成立：
 * error 带 messageIncludes，或 expect 只有 error 一个键且 error.type 是错误类型名。
 * 其余情况（error 为 null、或带 code/kind/message 的业务对象）按普通字段比对。
 * 期望抛错时 error.type 必须与错误名相等，messageIncludes 每个子串都必须出现；
 * error.code 写了就逐字相等（错误码是跨包识别依据，不靠 instanceof）。
 *
 * 【用例级 target 优先】
 * 个别用例的主题与探测函数不同（例如 argument-merge 组里那条断言 plan.toolArguments
 * 的用例必须调 buildMountPlan），这类用例自带 target 字段，以用例级为准。
 *
 * 【两处 harness 专有断言】
 *   - systemPromptContainsInOrder：若干子串按给定顺序出现在 systemPrompt 里。
 *     它锁的是「stableSections 与 systemPrompt 顺序一致」这件事，不是 MountPlan 字段。
 *   - mergeToolArguments 的 warnings：函数本身只返回 args，告警写进调用方给的
 *     ctx.warnings 数组。harness 负责准备数组并把它读出来参与比对。
 *
 * 用法:
 *   node scripts/run-cases.mjs                 跑全部用例
 *   node scripts/run-cases.mjs --group allowlist   只跑某组
 *
 * 退出码：全过 0；有失败 1；用法或契约文件本身有问题 2。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildMountPlan,
  mergeToolArguments,
  filterArguments,
  stripDeclarativeKeys,
  buildAllowlist,
  buildLedgerRecord,
  validateProfile,
  isToolAllowed,
  toolArgumentView,
  extractToolResultText,
  normalizeIntentRules,
  matchIntent,
  resolveScene,
  intentRulesOf
} from '../src/index.js'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(SCRIPT_DIR, '..')
// 目录收进 sdk/ts 之后多了一层：脚本在 sdk/ts/scripts，仓库根要退三级。
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')
const CASES_DIR = join(REPO_ROOT, 'sdk', 'spec', 'cases')

/**
 * target 到调用方式的映射。
 * 每个分派器接收 (input, baseProfile) 并返回实现输出。
 */
const TARGETS = {
  buildMountPlan: (input, baseProfile) => {
    const profile = mergeProfile(baseProfile, input)
    return buildMountPlan(profile, input.options === undefined ? {} : input.options)
  },
  mergeToolArguments: (input) => {
    const ctx = { ...(input.ctx === undefined ? {} : input.ctx) }
    ctx.warnings = []
    const args = mergeToolArguments(input.tool, input.callArgs, ctx)
    return { args, warnings: ctx.warnings }
  },
  filterArguments: (input) => filterArguments(input.inputSchema, input.constraints),
  stripDeclarativeKeys: (input) => stripDeclarativeKeys(input.constraints),
  buildAllowlist: (input) => ({ allowedTools: buildAllowlist(input.plan) }),
  buildLedgerRecord: (input) => buildLedgerRecord(input),
  // 校验类函数没有返回值，成功时用 ok:true 表达。失败走统一的 error 断言。
  validateProfile: (input) => {
    validateProfile(input.profile, input.scene === undefined ? 'timeliness-analysis' : input.scene)
    return { ok: true }
  },
  // 适配器助手：三个函数共用一个用例文件，靠用例级 target 分派。
  // 取文本的分派包成 {text}，这样 expect 能直接写「取到的是哪段文本」，而不是只断言长度。
  isToolAllowed: (input) => isToolAllowed(input.plan, input.toolName),
  toolArgumentView: (input) => toolArgumentView(input.plan, input.toolName),
  extractToolResultText: (input) => ({ text: extractToolResultText(input.value) }),
  // 场景解析：四个函数共用一个用例文件，同样靠用例级 target 分派。
  // 零命中时 matchIntent 返回 null，包成 {candidate: null} 才能用子集断言表达
  // 「这里就该是空的」——直接拿 null 与 expect 对象比只会得到一句「期望对象」。
  normalizeIntentRules: (input) => normalizeIntentRules(input.rules),
  matchIntent: (input) => ({ candidate: matchIntent(input.task, input.rules) }),
  resolveScene: (input) =>
    resolveScene({
      task: input.task,
      rules: input.rules,
      lastScene: input.lastScene,
      defaultScene: input.defaultScene
    }),
  intentRulesOf: (input) => ({ rules: intentRulesOf(input.profile) })
}

/** 命令行参数解析结果。 */
const options = { group: null, help: false }

/**
 * 打印用法。
 * @returns {void}
 */
function printUsage() {
  process.stdout.write(
    '用法：node scripts/run-cases.mjs [--group <组名>]\n' +
      '  --group <组名>  只跑某一组（组名取用例文件顶层的 group 字段，或文件名不带扩展名）\n'
  )
}

/**
 * 解析命令行参数。
 * @param {string[]} argv 参数数组（不含 node 与脚本名）。
 * @returns {void}
 */
function parseArgs(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (item === '--help' || item === '-h') {
      options.help = true
      continue
    }
    if (item === '--group') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        process.stderr.write('[用法错误] --group 后面必须跟一个组名。\n')
        process.exit(2)
      }
      options.group = value
      index += 1
      continue
    }
    process.stderr.write('[用法错误] 不认识的参数：' + item + '\n')
    process.exit(2)
  }
}

/**
 * 顶层浅合并：baseProfile 与 input.profile（或 input.profileDelta）按顶层键合并，
 * 同名字段整体替换，数组不递归合并。
 * @param {object} baseProfile 用例组声明的基线 Profile。
 * @param {object} input 用例输入。
 * @returns {object} 合并后的 Profile。
 */
function mergeProfile(baseProfile, input) {
  const base = isPlainObject(baseProfile) ? baseProfile : {}
  const delta = isPlainObject(input.profile)
    ? input.profile
    : isPlainObject(input.profileDelta)
      ? input.profileDelta
      : null
  if (delta === null) return base
  return { ...base, ...delta }
}

/**
 * 判断一个值是不是普通对象。
 * @param {unknown} value 待判定的值。
 * @returns {boolean} 是普通对象时返回 true。
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Array.isArray(value) === false
}

/**
 * 逐字段比较 expect（子集语义），把差异收集成可读列表。
 * @param {unknown} expected 期望值。
 * @param {unknown} actual 实际值。
 * @param {string} path 当前路径（用于差异定位）。
 * @param {string[]} diffs 差异收集数组。
 * @returns {void}
 */
function compareSubset(expected, actual, path, diffs) {
  if (Array.isArray(expected)) {
    if (Array.isArray(actual) === false) {
      diffs.push(path + '：期望数组，实际是 ' + describeType(actual))
      return
    }
    if (expected.length !== actual.length) {
      diffs.push(
        path + '：期望数组长度 ' + String(expected.length) + '，实际 ' + String(actual.length) +
          '（实际值：' + JSON.stringify(actual) + '）'
      )
      return
    }
    for (let index = 0; index < expected.length; index += 1) {
      compareSubset(expected[index], actual[index], path + '[' + String(index) + ']', diffs)
    }
    return
  }

  if (isPlainObject(expected)) {
    if (isPlainObject(actual) === false) {
      diffs.push(path + '：期望对象，实际是 ' + describeType(actual))
      return
    }
    for (const key of Object.keys(expected)) {
      if (Object.hasOwn(actual, key) === false) {
        diffs.push(path + '.' + key + '：缺少该字段（期望 ' + JSON.stringify(expected[key]) + '）')
        continue
      }
      compareSubset(expected[key], actual[key], path + '.' + key, diffs)
    }
    return
  }

  if (expected === actual) return
  if (typeof expected === 'number' && typeof actual === 'number' && Number.isNaN(expected) && Number.isNaN(actual)) {
    return
  }
  diffs.push(path + '：期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual))
}

/**
 * 渲染一个值的类型说明。
 * @param {unknown} value 值。
 * @returns {string} 类型说明。
 */
function describeType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  return typeof value
}

/**
 * 按 expect.error 的语义比对一次抛错。
 * @param {object} expectError 期望的错误描述。
 * @param {unknown} error 捕获到的异常。
 * @param {string[]} diffs 差异收集数组。
 * @returns {void}
 */
function compareError(expectError, error, diffs) {
  const name = isPlainObject(error) || error instanceof Error ? String(error.name) : typeof error
  if (typeof expectError.type === 'string' && name !== expectError.type) {
    diffs.push('error.type：期望 ' + expectError.type + '，实际 ' + name + '（' + String(error) + '）')
  }
  // 错误码是跨包识别的依据（不靠 instanceof）：expect 写了 code 就必须逐字相等。
  // 只有写了才比，既有用例不受影响。
  if (typeof expectError.code === 'string') {
    const code = isPlainObject(error) || error instanceof Error ? error.code : undefined
    if (code !== expectError.code) {
      diffs.push('error.code：期望 ' + JSON.stringify(expectError.code) + '，实际 ' + JSON.stringify(code))
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  const includes = Array.isArray(expectError.messageIncludes) ? expectError.messageIncludes : []
  for (const fragment of includes) {
    if (typeof fragment !== 'string') continue
    if (message.includes(fragment) === false) {
      diffs.push('error.message：缺少片段 ' + JSON.stringify(fragment) + '（实际信息：' + message + '）')
    }
  }
}

/**
 * 判定一次 expect 是「期望抛错」还是「记录里的 error 字段」。
 *
 * 契约原文是「expect 若含 error 键，表示期望抛错」。这句话与账本用例直接冲突：
 * 账本记录的顶层就有一个 error 字段（success 时为 null，degraded 时为对象）。
 * 只按「有没有 error 键」判定，会把每一条成功的账本用例都判成「期望抛错」。
 *
 * 因此这里用两个可观察特征区分，两者都不改用例语义：
 *   1. 期望抛错一定带 messageIncludes（契约要求逐个子串断言）；
 *   2. 或者 expect 只有 error 一个键、且 error.type 是错误类型名。
 * 账本的 error 是业务对象（code / kind / message），既没有 messageIncludes，
 * 也不会独占 expect。
 * @param {object} expectValue 用例的 expect。
 * @returns {boolean} 期望抛错时返回 true。
 */
function expectsThrownError(expectValue) {
  if (Object.hasOwn(expectValue, 'error') === false) return false
  const expected = expectValue.error
  if (isPlainObject(expected) === false) return false
  if (Array.isArray(expected.messageIncludes)) return true
  return Object.keys(expectValue).length === 1 && typeof expected.type === 'string'
}

/**
 * 解析一条用例实际要测的函数：用例级 target 优先，其次组级 target。
 * @param {object} group 用例组。
 * @param {object} testCase 用例。
 * @returns {string} 被测函数名。
 */
function resolveTarget(group, testCase) {
  if (typeof testCase.target !== 'string' || testCase.target === '') return group.target
  if (typeof TARGETS[testCase.target] !== 'function') {
    process.stderr.write(
      '[契约文件错误] ' + group.file + ' 的用例 ' + String(testCase.id) + ' 指定了未知 target ' +
        JSON.stringify(testCase.target) + '。已支持：' + Object.keys(TARGETS).join('、') + '\n'
    )
    process.exit(2)
  }
  return testCase.target
}

/**
 * 执行一条用例并返回差异列表（空数组表示通过）。
 * @param {string} target 被测函数名。
 * @param {object} testCase 用例对象。
 * @param {object} baseProfile 组基线 Profile。
 * @returns {{diffs: string[], output: unknown}} 结果。
 */
function runCase(target, testCase, baseProfile) {
  const dispatcher = TARGETS[target]
  const input = isPlainObject(testCase.input) ? testCase.input : {}
  const expectValue = isPlainObject(testCase.expect) ? testCase.expect : {}

  let output
  let thrown = null
  try {
    output = dispatcher(input, baseProfile)
  } catch (error) {
    thrown = error
  }

  const diffs = []
  if (expectsThrownError(expectValue)) {
    if (thrown === null) {
      diffs.push('error：期望抛错，但实现正常返回（实际输出：' + JSON.stringify(output) + '）')
    } else {
      compareError(expectValue.error, thrown, diffs)
    }
    return { diffs, output }
  }

  if (thrown !== null) {
    diffs.push('未期望抛错，但实现抛出了 ' + String(thrown && thrown.name) + '：' + String(thrown && thrown.message))
    return { diffs, output: null }
  }

  for (const key of Object.keys(expectValue)) {
    if (key === 'systemPromptContainsInOrder') continue
    if (Object.hasOwn(output, key) === false) {
      diffs.push(key + '：实现输出里没有这个字段（实际输出字段：' + Object.keys(output).join('、') + '）')
      continue
    }
    compareSubset(expectValue[key], output[key], key, diffs)
  }

  const ordered = expectValue.systemPromptContainsInOrder
  if (Array.isArray(ordered)) {
    const prompt = typeof output.systemPrompt === 'string' ? output.systemPrompt : ''
    let cursor = 0
    for (const fragment of ordered) {
      const found = prompt.indexOf(fragment, cursor)
      if (found < 0) {
        diffs.push(
          'systemPromptContainsInOrder：子串 ' + JSON.stringify(fragment) +
            ' 没有按顺序出现在 systemPrompt 里'
        )
        break
      }
      cursor = found + fragment.length
    }
  }

  return { diffs, output }
}

/**
 * 读全部用例文件。
 * @returns {Array<{file: string, group: string, target: string, baseProfile: object, cases: object[]}>} 用例组。
 */
function loadGroups() {
  const files = readdirSync(CASES_DIR).filter((name) => name.endsWith('.json')).sort()
  const groups = []
  for (const file of files) {
    const raw = readFileSync(join(CASES_DIR, file), 'utf8')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (cause) {
      process.stderr.write('[契约文件错误] ' + file + ' 不是合法 JSON：' + String(cause) + '\n')
      process.exit(2)
    }
    if (isPlainObject(parsed) === false || Array.isArray(parsed.cases) === false) {
      process.stderr.write('[契约文件错误] ' + file + ' 缺少 cases 数组。\n')
      process.exit(2)
    }
    const target = typeof parsed.target === 'string' ? parsed.target : ''
    if (typeof TARGETS[target] !== 'function') {
      process.stderr.write(
        '[契约文件错误] ' + file + ' 的 target 是 ' +
          JSON.stringify(parsed.target) +
          '，本 harness 不认识。已支持：' + Object.keys(TARGETS).join('、') +
          '。请按靶函数补齐分派，不要退回按 group 名推断。\n'
      )
      process.exit(2)
    }
    // 逐条检查用例形态。这里必须硬性拒绝「空 expect」：
    // 比对用的是子集语义（expect 里出现哪些键就比哪些），空对象永远匹配——
    // 一条 expect: {} 的用例会恒 PASS，看起来是绿的，实际什么都没验证。
    // 这是最廉价也最隐蔽的假绿：写错键名、复制粘贴漏改，都会落到空 expect 上。
    for (const item of parsed.cases) {
      const caseId = isPlainObject(item) && typeof item.id === 'string' ? item.id : '(缺 id)'
      if (isPlainObject(item) === false) {
        process.stderr.write('[契约文件错误] ' + file + ' 里有非对象的用例条目。\n')
        process.exit(2)
      }
      if (isPlainObject(item.expect) === false) {
        process.stderr.write(
          '[契约文件错误] ' + file + ' 的用例 ' + caseId + ' 缺少 expect 对象。\n'
        )
        process.exit(2)
      }
      if (Object.keys(item.expect).length === 0) {
        process.stderr.write(
          '[契约文件错误] ' + file + ' 的用例 ' + caseId +
            ' 的 expect 是空对象。空 expect 在子集比对下永远通过，' +
            '等于一条什么都没验证的用例。请写出至少一个待断言的键，' +
            '或删掉这条用例。\n'
        )
        process.exit(2)
      }
    }

    groups.push({
      file,
      group: typeof parsed.group === 'string' ? parsed.group : file.replace(/\.json$/, ''),
      target,
      baseProfile: isPlainObject(parsed.baseProfile) ? parsed.baseProfile : {},
      cases: parsed.cases
    })
  }
  return groups
}

/**
 * 主流程。
 * @returns {void}
 */
function main() {
  parseArgs(process.argv.slice(2))
  if (options.help) {
    printUsage()
    return
  }

  const allGroups = loadGroups()
  const knownGroups = new Set()
  for (const group of allGroups) {
    knownGroups.add(group.group)
    knownGroups.add(group.file.replace(/\.json$/, ''))
  }
  if (options.group !== null && knownGroups.has(options.group) === false) {
    process.stderr.write(
      '[用法错误] 没有名为 ' + JSON.stringify(options.group) + ' 的用例组。可用的组：' +
        allGroups.map((item) => item.group).join('、') + '\n'
    )
    process.exit(2)
  }

  const groups = allGroups.filter((item) => options.group === null || item.group === options.group || item.file.replace(/\.json$/, '') === options.group)
  const startedAt = Date.now()
  let passed = 0
  let failed = 0
  const failures = []
  const groupStats = []

  process.stdout.write('契约用例：' + String(groups.length) + ' 组，共 ' +
    String(groups.reduce((sum, item) => sum + item.cases.length, 0)) + ' 条\n')

  for (const group of groups) {
    let groupPassed = 0
    let groupFailed = 0
    for (const testCase of group.cases) {
      const id = typeof testCase.id === 'string' ? testCase.id : '(缺少 id)'
      const { diffs } = runCase(resolveTarget(group, testCase), testCase, group.baseProfile)
      if (diffs.length === 0) {
        passed += 1
        groupPassed += 1
        process.stdout.write('PASS  ' + group.group + '/' + id + '\n')
      } else {
        failed += 1
        groupFailed += 1
        failures.push({ group: group.group, id, diffs })
        process.stdout.write('FAIL  ' + group.group + '/' + id + '\n')
      }
    }
    groupStats.push({ group: group.group, target: group.target, passed: groupPassed, failed: groupFailed })
  }

  if (failures.length > 0) {
    process.stdout.write('\n失败明细：\n')
    for (const failure of failures) {
      process.stdout.write('  ✗ ' + failure.group + '/' + failure.id + '\n')
      for (const diff of failure.diffs) process.stdout.write('      - ' + diff + '\n')
    }
  }

  const elapsed = Date.now() - startedAt
  process.stdout.write('\n分组汇总：\n')
  for (const stat of groupStats) {
    process.stdout.write(
      '  ' + stat.group + '（target ' + stat.target + '）：通过 ' + String(stat.passed) +
        '，失败 ' + String(stat.failed) + '\n'
    )
  }
  process.stdout.write(
    '\n总计：通过 ' + String(passed) + '，失败 ' + String(failed) +
      '，耗时 ' + String(elapsed) + ' ms\n'
  )

  if (failed > 0) {
    process.exit(1)
  }
}

main()

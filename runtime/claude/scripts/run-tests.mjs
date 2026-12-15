// Claude Runtime 的测试运行器：把 node --test 的退出码与用例数守卫合起来判定。
//
// 为什么需要它（与 runtime/scripts/run-tests.mjs 同一套理由）：
//   make claude-test 原先直接写 node --test test/*.test.mjs，只看退出码。
//   退出码只能回答「跑到的用例有没有挂」，回答不了「该跑的文件有没有被 glob 到」。
//   一旦文件名或后缀变化导致某个测试文件没被发现，整条命令照样 exit 0——
//   防假绿的设施自己造出了假绿，这比没有守卫更危险，因为它给出的是确定性的通过。
//
// 本脚本用 spawn 拿真实退出码（不经管道，避免退出码被最后一个命令覆盖），
// 再判定用例总数是否达到下限，两条都过才算通过。
//
// 用法：
//   node scripts/run-tests.mjs
//   CEP_CLAUDE_MIN_TESTS=30 node scripts/run-tests.mjs
//
// 约定：注释与错误信息使用中文（全角标点），标识符使用英文；本文件不使用反引号。

import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 测试文件的 glob 口径：默认从本文件位置推导（scripts/ 的上一级是包根），
// 不依赖调用方的 cwd——路径写死或依赖 cwd 都会在换目录执行时静默跑空。
// 需要换一份测试集时用环境变量覆盖。
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_GLOB = join(resolve(SCRIPT_DIR, '..'), 'test', '*.test.mjs')
const GLOB = process.env.CEP_CLAUDE_TEST_GLOB ?? DEFAULT_GLOB

// 用例数下限：Profile 挂载与接入计划 16 例、运行时与账本 11 例、公共门面 3 例、
// 消息摘要 8 例、既有两条边界（Skill 正文注入、声明性键过滤）各 1 例，加上本轮新增的
// 场景解析接线 6 例（命中、零命中沿用、无记忆无默认抛错、端到端多轮、无缓存保持当前
// 场景、有缓存按解析结果切换），加上会话续跑 6 例（首轮不带 resume、第二轮续上、
// result 优先于 init、freshSession 开新会话、切场景清空、取不到不清空、重新挂载丢会话），合计 54 例。
// 改造前是 38 例，没有任何一条被删除或降级。
// 低于下限说明有测试文件没被发现（glob 写错、后缀不对），那种「绿」是假的，
// 必须让运行器直接失败。
const MIN_TESTS = Number(process.env.CEP_CLAUDE_MIN_TESTS ?? '54')

const child = spawn(process.execPath, ['--test', GLOB], {
  stdio: ['ignore', 'pipe', 'pipe']
})

let output = ''
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    output += chunk
    process.stdout.write(chunk)
  })
}

const exitCode = await new Promise((resolve, reject) => {
  child.on('error', reject)
  child.on('close', resolve)
})

// TAP 摘要行形如 "ℹ tests 29"，spec reporter 也可能输出 "# tests 29"。
const matches = [...output.matchAll(/^(?:ℹ|#)\s*tests\s+(\d+)\s*$/gm)]
const total = matches.reduce((sum, item) => sum + Number(item[1]), 0)

let failed = false

if (exitCode !== 0) {
  console.error('[run-tests] ✗ 测试进程退出码 ' + exitCode + '，有用例失败。')
  failed = true
}

if (matches.length === 0) {
  console.error('[run-tests] ✗ 未能解析出用例总数，视为失败。')
  failed = true
} else if (total < MIN_TESTS) {
  console.error(
    '[run-tests] ✗ 用例数 ' + total + ' 低于下限 ' + MIN_TESTS + '，疑似测试文件未被发现。'
  )
  failed = true
}

if (failed) {
  process.exit(1)
}

console.log('[run-tests] ✓ 用例数 ' + total + '（下限 ' + MIN_TESTS + '），全部通过。')

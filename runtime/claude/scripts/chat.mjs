#!/usr/bin/env node
/**
 * 交互式对话（chat）：启动一次运行时，按行读用户输入，逐轮 runTurn。
 *
 * 【它和 demo.mjs 的区别】
 * demo 跑一轮就退出，用来核对装配证据；本脚本保持一个运行时，让用户连续提问。
 * 每轮是一次新的 query()，但会把上一轮的 session_id 以 resume 传回——这正是
 * 「模型看得到上一轮说过的话」的来源。没有它，多轮只能靠 system prompt 重建口径。
 *
 * 【退出码约定】
 *   0  正常退出（/exit、/quit 或输入结束）
 *   2  环境不足：至少试过一轮，但一轮都没成功（通常是缺 Anthropic 凭据）
 *   1  真错误：拿不到 Profile、装配失败等（启动阶段就失败）
 *
 * 用法:
 *   node scripts/chat.mjs
 *   CEP_BASE_URL=http://127.0.0.1:8010 node scripts/chat.mjs
 *   ANTHROPIC_API_KEY=... node scripts/chat.mjs
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import process from 'node:process'
import { createInterface } from 'node:readline/promises'

import {
  CODE_ROOT,
  createClaudeRuntime,
  createProfileClient
} from '../src/index.js'

/** 从环境变量取一个非空字符串，缺省给回落值。 */
function envText(name, fallback) {
  const value = process.env[name]
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return fallback
}

/** 打印用法。 */
function printHelp() {
  console.log('可用命令：')
  console.log('  /help     显示本帮助')
  console.log('  /new      下一轮开新会话（不续上一轮历史）')
  console.log('  /session  显示当前会话')
  console.log('  /exit     退出（/quit 亦可）')
  console.log('其余任何输入都作为本轮问题发给模型。')
}

/**
 * 从一条 SDK assistant 消息里取工具调用（名字与入参）。
 * @param {object} message SDK 消息。
 * @returns {object[]} [{ name, input }]。
 */
function toolCallsOf(message) {
  if (message === null || message === undefined || message.type !== 'assistant') return []
  const content = message.message === null || message.message === undefined ? [] : message.message.content
  if (!Array.isArray(content)) return []
  const calls = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'tool_use') continue
    calls.push({
      name: String(block.name),
      input: block.input !== null && typeof block.input === 'object' ? block.input : {}
    })
  }
  return calls
}

/**
 * 从一条 SDK assistant 消息里取正文文本。
 * @param {object} message SDK 消息。
 * @returns {string} 拼接后的文本，没有则为空串。
 */
function assistantTextOf(message) {
  if (message === null || message === undefined || message.type !== 'assistant') return ''
  const content = message.message === null || message.message === undefined ? [] : message.message.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n\n')
}

/** 主流程。返回退出码。 */
async function main() {
  const scene = envText('CEP_SCENE', 'timeliness-analysis')
  const cepBaseUrl = envText('CEP_BASE_URL', 'http://127.0.0.1:8010')
  const principal = envText('CEP_PRINCIPAL', 'sub:u-cep-runtime-claude@sf')
  const scopes = envText(
    'CEP_SCOPES',
    'context.read,tool.read,metric:read:sc,ontology:read:logistics,rag:read:kb'
  )
  const scopeList = scopes.split(',').map((item) => item.trim()).filter((item) => item !== '')

  console.log('CEP Runtime · 交互模式')
  console.log('宿主=Claude Agent SDK，场景=' + scene + '，CEP=' + cepBaseUrl)

  const profileClient = createProfileClient({
    cepBaseUrl,
    principal,
    scopes: scopeList
  })
  const runtime = createClaudeRuntime({
    scene,
    cepBaseUrl,
    principal,
    scopes: scopeList,
    profileClient,
    cwd: CODE_ROOT,
    // 与 demo 同理：一条问题可能要调多个工具，4 轮会截断在最后一个工具之后。
    maxTurns: 8,
    providerEnv: {
      CEP_BASE_URL: cepBaseUrl,
      CEP_PRINCIPAL: principal,
      CEP_SCOPES: scopes
    }
  })

  // readline 在挂载前创建：管道输入可能先于挂载完成就结束，早建 iterator 才能缓冲住。
  const terminal = process.stdout.isTTY === true
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal
  })
  const lineIterator = rl[Symbol.asyncIterator]()

  console.log('正在挂载 Profile ...')
  const state = await runtime.mount()
  console.log(
    '已挂载：profile=' + String(state.profile.profile_name) +
      '，工具=' + String(state.plan.allowedTools.length) + ' 个'
  )
  console.log('输入问题开始对话；/help 看命令，/exit 退出。')

  let pendingFresh = false
  let turns = 0
  let succeeded = 0

  try {
    while (true) {
      if (terminal) process.stdout.write('你> ')
      const next = await lineIterator.next()
      if (next.done === true) break
      const prompt = String(next.value === undefined ? '' : next.value).trim()
      if (prompt === '') continue
      if (prompt === '/exit' || prompt === '/quit') break
      if (prompt === '/help') {
        printHelp()
        continue
      }
      if (prompt === '/new') {
        pendingFresh = true
        console.log('下一轮将开新会话（不续上一轮历史）。')
        continue
      }
      if (prompt === '/session') {
        const current = runtime.getSessionId()
        console.log('当前会话=' + (current === null || current === undefined ? '（尚未开始）' : String(current)))
        continue
      }

      turns += 1
      const startedAt = Date.now()
      let lastText = ''
      try {
        const report = await runtime.runTurn({
          prompt,
          freshSession: pendingFresh,
          maxTurns: 8,
          onMessage: (message, summary) => {
            const text = assistantTextOf(message)
            if (text !== '') lastText = text
            for (const call of toolCallsOf(message)) {
              console.log('  · 调用工具 ' + call.name)
            }
          }
        })
        pendingFresh = false
        succeeded += 1
        const finalText = report !== null && report.result !== null &&
          report.result !== undefined && typeof report.result.result === 'string'
          ? report.result.result
          : ''
        const answer = finalText.trim() !== '' ? finalText : lastText
        if (answer.trim() !== '') {
          console.log('助手> ' + answer)
        } else {
          console.log('助手> （本轮没有文本结果；outcome=' + String(report === null ? '未知' : report.outcome) + '）')
        }
        console.log('（第 ' + String(turns) + ' 轮 · 用时 ' + String(Date.now() - startedAt) + 'ms）')
        if (report !== null && report.classification !== null) {
          console.log('注意：' + String(report.classification.message))
        }
      } catch (error) {
        pendingFresh = false
        console.log('本轮失败：' + String(error === null || error === undefined ? '未知错误' : error.message))
      }
    }
  } finally {
    rl.close()
  }

  if (turns === 0 || succeeded > 0) {
    console.log('再见。')
    return 0
  }
  console.log('没有任何一轮成功。')
  return 2
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error('')
    console.error('启动失败（退出码 1）：')
    console.error(String(error === null || error === undefined ? '' : error.message))
    if (error !== null && error !== undefined && error.details !== undefined) {
      console.error('细节：' + JSON.stringify(error.details).slice(0, 800))
    }
    process.exitCode = 1
  })

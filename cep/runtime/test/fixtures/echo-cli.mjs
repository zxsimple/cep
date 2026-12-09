#!/usr/bin/env node
/**
 * 测试用的回显命令行工具（零依赖）。
 *
 * 它把一个 Provider 的 CLI 通道行为压缩成可断言的三件事：
 *   1. 收到的参数原样回显（验证 args_template 的占位符替换是否正确）；
 *   2. 可以按开关以非零码退出（验证运行时把退出码包装成业务错误）；
 *   3. 可以按开关吐出非 JSON（验证解析失败时错误信息带原文）。
 *
 * stdout 只在需要 JSON 的场景吐 JSON；诊断一律走 stderr。
 * 本文件不使用反引号与模板字符串。
 */

import process from 'node:process'

const argv = process.argv.slice(2)

if (argv.includes('--fail')) {
  // 故意把可诊断信息写到两个通道：运行时必须把两边原文都带进错误信息。
  process.stdout.write('部分输出：命令已经开始处理' + '\n')
  process.stderr.write('boom：模拟的业务失败原因' + '\n')
  process.exit(2)
}

if (argv.includes('--garbage')) {
  process.stdout.write('这不是 JSON，只是一行普通文本' + '\n')
  process.exit(0)
}

if (argv.includes('--slow')) {
  // 睡到足以让调用方的超时先触发；进程最终会被 SIGKILL。
  setTimeout(() => process.exit(0), 60000)
}

process.stdout.write(
  JSON.stringify({
    argv,
    fragments: [
      {
        fragment_id: 'cli-1',
        source_uri: 'cli://echo',
        content: '回显参数：' + JSON.stringify(argv)
      }
    ],
    filteredOut: 0,
    warnings: []
  }) + '\n'
)

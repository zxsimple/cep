/**
 * 测试用 CLI（打印结构化结果）。
 *
 * 三种模式：
 *   默认  打印 {fragments, warnings} 的 JSON，并把 argv 与进程环境变量原样带上，
 *         用于断言「参数怎么拼」与「环境只下发最小集」。
 *   --fail  以退出码 3 结束并往 stderr 写原因。
 *   --bad   往 stdout 打一段非 JSON，用于验证输出错误的提示信息。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 */

const args = process.argv.slice(2)

if (args.includes('--fail')) {
  process.stderr.write('fixture 故意失败\n')
  process.exit(3)
}

if (args.includes('--bad')) {
  process.stdout.write('这根本不是 JSON\n')
  process.exit(0)
}

const env = {}
for (const key of Object.keys(process.env).sort()) env[key] = process.env[key]

const payload = { argv: args, env }
process.stdout.write(
  JSON.stringify({
    fragments: [{ content: JSON.stringify(payload), source_uri: 'cli://fixture/1' }],
    warnings: []
  })
)

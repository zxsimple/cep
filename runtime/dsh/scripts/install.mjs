#!/usr/bin/env node
// CEP 参考 Agent Runtime 安装器。
// 职责：在指定的隔离 DSH_HOME 下创建 cep-runtime profile、写入依赖、执行 pnpm install、
// 生成启动脚本 run.sh，并跑一次 --dump-config 做装配断言。
// 约束：纯 Node 实现，零第三方依赖；全程中文输出，一步一行。
// 用法：node runtime/scripts/install.mjs [--home <目录>] [--force] [--help]

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 本文件位于 runtime/dsh/scripts/install.mjs：运行时包根是 runtime/dsh，
// 仓库根还要再上一级（目录折叠成两层后，这里少退一级就会把隔离 home 建到
// runtime/.cep-runtime，而不是仓库根的 .cep-runtime）。
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url))
const RUNTIME_ROOT = path.resolve(SCRIPTS_DIR, '..')
const PROJECT_ROOT = path.resolve(RUNTIME_ROOT, '..', '..')

// 隔离 DSH_HOME 的默认位置：项目根下的 .cep-runtime，与用户真实 ~/.dsh 完全分开。
const DEFAULT_HOME = path.join(PROJECT_ROOT, '.cep-runtime')

// 宿主 DSH 运行时自带的 Node 与 pnpm 发行版不在 PATH 中，需要按绝对路径引用。
//
// 为什么不写死：这个脚本会进公开仓库，写死 /Users/<某个人>/... 等于把开发者的
// 机器布局当成所有使用者的既定事实——换台机器就报「找不到 node」，而错误信息
// 指向的是一个别人根本不存在的路径。
// 因此按「环境变量 -> 从当前 node 可执行文件推导 -> 常见安装位置」三级回退，
// 每一级都写清楚来源，失败时能直接看出该设哪个变量。
const DSH_NODE_BIN_DIR =
  process.env.DSH_NODE_BIN_DIR !== undefined && process.env.DSH_NODE_BIN_DIR !== ''
    ? process.env.DSH_NODE_BIN_DIR
    : path.dirname(process.execPath)
const DSH_PNPM_MJS =
  process.env.DSH_PNPM_MJS !== undefined && process.env.DSH_PNPM_MJS !== ''
    ? process.env.DSH_PNPM_MJS
    // 目录布局是 dependencies/{node/bin, pnpm/bin}：node 的 bin 目录要退两级才到
    // dependencies，少了『..』会把路径拼成 dependencies/node/pnpm/bin/pnpm.mjs。
    : path.resolve(DSH_NODE_BIN_DIR, '..', '..', 'pnpm', 'bin', 'pnpm.mjs')
const DEFAULT_ELECTRON =
  process.env.DSH_ELECTRON !== undefined && process.env.DSH_ELECTRON !== ''
    ? process.env.DSH_ELECTRON
    : '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
const DEFAULT_DSH_LIB_DIR =
  process.env.DSH_INSTALL_DIR !== undefined && process.env.DSH_INSTALL_DIR !== ''
    ? process.env.DSH_INSTALL_DIR
    : '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh'

const PROFILE_NAME = 'cep-runtime'
const BUNDLE_NAME = '@cep/cep-runtime'
// 装配断言的两条关键行：CEP 注入点插件 + SDK JSON-RPC 服务行。
const EXPECTED_MARKERS = ['cep-context', 'sdk-jsonrpc-server']

// 输出统一前缀，便于在 make 日志里定位来源。
function say(text) {
  process.stdout.write('[cep-install] ' + text + '\n')
}

function step(index, total, text) {
  say('[' + index + '/' + total + '] ' + text)
}

function fail(text) {
  process.stderr.write('[cep-install] 失败：' + text + '\n')
  process.exit(1)
}

// 解析命令行参数，只支持 --home / --force / --help。
function parseArgs(argv) {
  const opts = { home: DEFAULT_HOME, force: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--home') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) {
        fail('--home 需要一个目录参数，例如 --home /tmp/cep-home')
      }
      opts.home = path.resolve(process.cwd(), value)
      i += 1
    } else if (arg.startsWith('--home=')) {
      const value = arg.slice('--home='.length)
      if (!value) {
        fail('--home= 后面不能为空，例如 --home=/tmp/cep-home')
      }
      opts.home = path.resolve(process.cwd(), value)
    } else if (arg === '--force') {
      opts.force = true
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else {
      fail('未知参数：' + arg + '（可用参数：--home <目录>、--force、--help）')
    }
  }
  return opts
}

function printUsage() {
  process.stdout.write(
    [
      'CEP 参考 Agent Runtime 安装器',
      '',
      '用法：',
      '  node runtime/scripts/install.mjs [--home <目录>] [--force]',
      '',
      '参数：',
      '  --home <目录>  隔离 DSH_HOME 的位置，默认 ' + DEFAULT_HOME,
      '  --force        已存在 profile 的 package.json 与 run.sh 也重写',
      '  --help         显示本帮助',
      '',
      '环境变量（校验阶段需要）：',
      '  DSH_NODE_EXECUTABLE  DSH 的 Electron 可执行文件',
      '  DSH_INSTALL_DIR      DSH 包根目录（包含 lib/bin.js）',
      '',
    ].join('\n'),
  )
}

// 把若干目录拼到 PATH 前面，保证子进程能找到 node。
function buildEnv(extra) {
  const parts = []
  for (const candidate of [DSH_NODE_BIN_DIR, path.dirname(process.execPath), process.env.PATH]) {
    if (candidate && !parts.includes(candidate)) {
      parts.push(candidate)
    }
  }
  const env = Object.assign({}, process.env, extra || {})
  env.PATH = parts.join(path.delimiter)
  return env
}

// 组装 profile 的 package.json 对象。
// 依赖路径用 path.relative 现算，--home 指向任何位置都能得到正确的相对引用。
function buildProfilePackageJson(profileDir) {
  let relative = path.relative(profileDir, RUNTIME_ROOT)
  if (relative === '') {
    relative = '.'
  }
  // JSON 依赖描述固定用正斜杠，避免 Windows 下出现反斜杠转义问题。
  relative = relative.split(path.sep).join('/')
  // 用 link: 而不是 file:。pnpm 会把 file: 依赖拷进 .pnpm 虚拟store，运行时包用
  // 相对路径引用仓库里的 sdk/cep-sdk-ts，一旦被拷走，../../../sdk 就指向了一个不存在
  // 的位置（实测报 ERR_MODULE_NOT_FOUND）。link: 保留指向 runtime/dsh 的符号链接，
  // Node 默认按真实路径解析，相对 import 才找得到同仓 SDK。
  return {
    name: 'cep-runtime-profile',
    private: true,
    version: '0.0.0',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', BUNDLE_NAME] } },
    dependencies: { [BUNDLE_NAME]: 'link:' + relative },
  }
}

// 生成 run.sh：从环境变量读宿主路径，导出隔离 home，再 exec DSH CLI。
function buildRunScript(homeDir) {
  const lines = [
    '#!/usr/bin/env bash',
    '# CEP 参考 Agent Runtime 启动脚本（由 runtime/scripts/install.mjs 生成）。',
    '# 宿主路径从环境变量读取，读不到就报错，不猜默认值。',
    'set -euo pipefail',
    '',
    'if [ -z "${DSH_NODE_EXECUTABLE:-}" ]; then',
    '  echo "错误：未设置 DSH_NODE_EXECUTABLE（DSH 的 Electron 可执行文件路径）。" >&2',
    '  echo "示例：export DSH_NODE_EXECUTABLE=\\"/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness\\"" >&2',
    '  exit 1',
    'fi',
    '',
    'if [ -z "${DSH_INSTALL_DIR:-}" ]; then',
    '  echo "错误：未设置 DSH_INSTALL_DIR（DSH 包根目录，需包含 lib/bin.js）。" >&2',
    '  echo "示例：export DSH_INSTALL_DIR=\\"/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh\\"" >&2',
    '  exit 1',
    'fi',
    '',
    '# Electron 以纯 Node 模式运行，才能加载 DSH CLI。',
    'export ELECTRON_RUN_AS_NODE=1',
    '# 指向隔离 home，绝不触碰用户真实的 ~/.dsh。',
    'export DSH_HOME="' + homeDir + '"',
    '',
    'exec "$DSH_NODE_EXECUTABLE" "$DSH_INSTALL_DIR/lib/bin.js" --profile ' + PROFILE_NAME + ' "$@"',
    '',
  ]
  return lines.join('\n')
}

// 解析宿主 DSH 的 Node 可执行文件与包根目录，双路径都可用才返回。
function resolveDshRuntime() {
  let nodeExecutable = process.env.DSH_NODE_EXECUTABLE || ''
  if (!nodeExecutable && existsSync(DEFAULT_ELECTRON)) {
    nodeExecutable = DEFAULT_ELECTRON
  }

  let installDir = process.env.DSH_INSTALL_DIR || ''
  if (!installDir) {
    // 仅当 lib/bin.js 真实可见时才采用默认值（打包进 app.asar 时普通 Node 看不到）。
    if (existsSync(path.join(DEFAULT_DSH_LIB_DIR, 'lib', 'bin.js'))) {
      installDir = DEFAULT_DSH_LIB_DIR
    }
  }

  if (!nodeExecutable || !existsSync(nodeExecutable)) {
    fail(
      '读不到 DSH 的 Node 可执行文件。请先设置环境变量：\n' +
        '  export DSH_NODE_EXECUTABLE="' + DEFAULT_ELECTRON + '"\n' +
        '（未做任何破坏性操作，可修正后重跑本安装器。）',
    )
  }
  if (!installDir) {
    fail(
      '读不到 DSH 包根目录。请先设置环境变量：\n' +
        '  export DSH_INSTALL_DIR="' + DEFAULT_DSH_LIB_DIR + '"\n' +
        '（该目录下必须有 lib/bin.js。）',
    )
  }
  return { nodeExecutable, installDir }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printUsage()
    return
  }

  const total = 6
  const homeDir = opts.home
  const profileDir = path.join(homeDir, 'profiles', PROFILE_NAME)
  const packageJsonPath = path.join(profileDir, 'package.json')
  const runScriptPath = path.join(homeDir, 'run.sh')

  // 第 1 步：确认运行时包本身是完整的，避免装出一个空壳 profile。
  step(1, total, '检查运行时包：' + RUNTIME_ROOT)
  for (const required of ['package.json', 'cordis.patch.yml', path.join('src', 'index.js')]) {
    if (!existsSync(path.join(RUNTIME_ROOT, required))) {
      fail('运行时包缺少必需文件：' + path.join(RUNTIME_ROOT, required))
    }
  }
  say('运行时包完整，隔离 home 目标为：' + homeDir)

  // 第 2 步：创建 profile 目录（幂等）。
  step(2, total, '创建 profile 目录：' + profileDir)
  mkdirSync(profileDir, { recursive: true })
  say('profile 目录就绪。')

  // 第 3 步：写 package.json，用绝对路径算相对依赖。
  step(3, total, '写入 profile 清单：' + packageJsonPath)
  const packageJson = buildProfilePackageJson(profileDir)
  const packageJsonText = JSON.stringify(packageJson, null, 2) + '\n'
  const dependencySpec = packageJson.dependencies[BUNDLE_NAME]
  if (existsSync(packageJsonPath) && !opts.force) {
    say('已存在 package.json，按 --force 规则保留原文件（如需重写请加 --force）。')
    say('保留的依赖声明：' + BUNDLE_NAME + ' = ' + dependencySpec)
  } else {
    writeFileSync(packageJsonPath, packageJsonText, 'utf8')
    say('已写入 ' + BUNDLE_NAME + ' = ' + dependencySpec)
    say('bundle 顺序：@deepseek-ai/dsh-base -> ' + BUNDLE_NAME)
  }

  // 第 4 步：执行 pnpm install，让 profile 的 node_modules 指到运行时包。
  step(4, total, '执行 pnpm install（工作目录：' + profileDir + '）')
  if (!existsSync(DSH_PNPM_MJS)) {
    fail(
      '找不到 pnpm 发行文件：' + DSH_PNPM_MJS + '\n' +
        '手动安装命令：\n' +
        '  cd "' + profileDir + '"\n' +
        '  PATH="' + DSH_NODE_BIN_DIR + ':$PATH" node "' + DSH_PNPM_MJS + '" install',
    )
  }
  const install = spawnSync(process.execPath, [DSH_PNPM_MJS, 'install'], {
    cwd: profileDir,
    env: buildEnv({ DSH_HOME: homeDir }),
    stdio: 'inherit',
  })
  if (install.error) {
    fail('pnpm install 启动失败：' + install.error.message)
  }
  if (install.status !== 0) {
    fail(
      'pnpm install 退出码 ' + String(install.status) + '。\n' +
        '手动重试命令：\n' +
        '  cd "' + profileDir + '"\n' +
        '  PATH="' + DSH_NODE_BIN_DIR + ':$PATH" node "' + DSH_PNPM_MJS + '" install',
    )
  }
  say('依赖安装完成。')

  // 第 5 步：写启动脚本 run.sh（755）。
  step(5, total, '生成启动脚本：' + runScriptPath)
  const runScriptText = buildRunScript(homeDir)
  if (existsSync(runScriptPath) && !opts.force) {
    const existing = readFileSync(runScriptPath, 'utf8')
    if (existing === runScriptText) {
      say('run.sh 内容一致，无需改写。')
    } else {
      say('run.sh 已存在且内容不同，按 --force 规则保留（如需重写请加 --force）。')
    }
  } else {
    writeFileSync(runScriptPath, runScriptText, 'utf8')
    chmodSync(runScriptPath, 0o755)
    say('run.sh 已写入并置为 755。')
  }
  if (!existsSync(runScriptPath)) {
    fail('run.sh 未能落盘：' + runScriptPath)
  }
  chmodSync(runScriptPath, 0o755)
  const mode = statSync(runScriptPath).mode & 0o777
  say('run.sh 权限：' + mode.toString(8))

  // 第 6 步：跑一次 --dump-config，断言两条关键行都在。
  step(6, total, '执行 --dump-config 装配校验（DSH_HOME=' + homeDir + '）')
  const { nodeExecutable, installDir } = resolveDshRuntime()
  const binJs = path.join(installDir, 'lib', 'bin.js')
  const dump = spawnSync(
    nodeExecutable,
    [binJs, '--profile', PROFILE_NAME, '--dump-config'],
    {
      env: buildEnv({ DSH_HOME: homeDir, ELECTRON_RUN_AS_NODE: '1' }),
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    },
  )
  if (dump.error) {
    fail('dump-config 启动失败：' + dump.error.message)
  }
  const dumpOut = (dump.stdout || '') + '\n' + (dump.stderr || '')
  if (dump.status !== 0) {
    say('dump-config 退出码非零：' + String(dump.status))
    printTail(dumpOut)
    fail('dump-config 未能成功执行，装配校验中断。')
  }

  const dumpLines = dumpOut.split('\n')
  const missing = []
  for (const marker of EXPECTED_MARKERS) {
    const hit = dumpLines.some((line) => line.includes(marker))
    if (hit) {
      say('装配命中：' + marker)
    } else {
      say('装配缺失：' + marker)
      missing.push(marker)
    }
  }

  if (missing.length === 0) {
    say('===== 安装完成 =====')
    say('隔离 home    ：' + homeDir)
    say('profile 目录 ：' + profileDir)
    say('启动命令     ：DSH_HOME=' + homeDir + ' ' + runScriptPath)
    say('等价命令     ：DSH_HOME=' + homeDir + ' dsh --profile ' + PROFILE_NAME)
    return
  }

  say('===== 安装完成，但装配断言未通过 =====')
  say('缺失行：' + missing.join('、'))
  say('排查提示：')
  if (missing.includes('sdk-jsonrpc-server')) {
    say('  - sdk-jsonrpc-server 需要运行时包的 cordis.patch.yml 插入 SDK 服务行后才出现。')
    say('  - 参考 @deepseek-ai/dsh-sdk-app/cordis.patch.yml 的 insert 写法。')
  }
  if (missing.includes('cep-context')) {
    say('  - cep-context 由 runtime/cordis.patch.yml 的 insert 提供，检查该文件与包名是否一致。')
  }
  say('dump-config 尾部 20 行：')
  printTail(dumpOut)
  process.exit(1)
}

function printTail(text) {
  const lines = text.split('\n')
  const start = Math.max(0, lines.length - 20)
  for (const line of lines.slice(start)) {
    if (line.trim() === '') {
      continue
    }
    process.stdout.write('  | ' + line + '\n')
  }
}

main()

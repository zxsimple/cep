/**
 * 路径与时间的小工具（paths）：本运行时所有「从哪来」的推导都集中在这里。
 *
 * 【为什么单独一个模块】
 * 本运行时是 runtime-claude 目录里的独立产品，它与同仓库的 runtime/（DSH 宿主）
 * 是两套互不依赖的实现。两者共用同一份 Profile 契约，但目录布局不同、宿主不同，
 * 因此路径推导必须各自独立：一个 Runtime 的目录改名，不能把另一个带崩。
 * 这条约束也解释了本文件里为什么没有 import ../../../runtime 下的任何东西。
 *
 * 【为什么不写死绝对路径】
 * cep 目录会被整体搬走（换机器、换 checkout 目录、进容器）。写死绝对路径在搬走
 * 那一刻全部失效，而失效形态往往是「找不到 MCP server 脚本」这种难以归因的报错。
 * 所有根目录一律由本文件的位置向上推导。
 *
 * 【root_hint 是什么】
 * Profile 里的 channel_config 携带的是相对路径加一个 root_hint（例如 cep），
 * 而不是绝对路径——因为 Profile 会被下发到别的机器。编译期把相对路径转成绝对路径
 * 必然在运行时那边错，所以约定是：编译期只给「相对哪个根」，运行时就地解析。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本文件所在目录（src）。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/** 运行时包根目录（src 的上一级，即 runtime-claude）。 */
export const RUNTIME_ROOT = resolve(MODULE_DIR, '..')

/** 代码根目录（runtime-claude 的上一级，即 cep）。 */
export const CODE_ROOT = resolve(RUNTIME_ROOT, '..')

/**
 * root_hint 到目录的映射。
 *
 * 缺省口令（cep、cep_code）指向 cep 代码根：本仓库的 Profile 目前都写 cep。
 * runtime 指向本运行时包根，便于把 Skill 之类的资产放进 runtime-claude 自己的目录。
 * 不认识的口令一律报错而不是猜：猜错根目录会让运行时去读一个「碰巧存在」的文件，
 * 那种错误比直接拒绝启动难查得多。
 */
export const ROOT_HINTS = Object.freeze({
  cep: CODE_ROOT,
  cep_code: CODE_ROOT,
  runtime: RUNTIME_ROOT,
  runtime_claude: RUNTIME_ROOT
})

/**
 * 把毫秒时间戳渲染成带 +08:00 偏移的 ISO 8601 字符串。
 *
 * 为什么固定用 +08:00：CEP 的账本按 Asia/Shanghai 分目录与显示（服务端
 * MANIFEST_TIMEZONE_NAME 同此约定），上海自 1991 年起不用夏令时，固定偏移与真实
 * 时区等价，且不依赖宿主 tzdata 是否存在。
 * @param {number} epochMs 毫秒时间戳。
 * @returns {string} 形如 2026-12-08T18:02:30+08:00。
 */
export function isoWithOffset(epochMs) {
  const shifted = new Date(epochMs + 8 * 3600 * 1000)
  const text = shifted.toISOString()
  return text.slice(0, 19) + '+08:00'
}

/**
 * 把毫秒差渲染成一句人可读的时长。
 * @param {number} ms 毫秒差（负数按 0 处理）。
 * @returns {string} 例如 3 分 20 秒。
 */
export function describeDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知'
  const totalSeconds = Math.floor(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return String(hours) + ' 小时 ' + String(minutes) + ' 分'
  if (minutes > 0) return String(minutes) + ' 分 ' + String(seconds) + ' 秒'
  return String(seconds) + ' 秒'
}

/**
 * 推导隔离 home 目录（Profile 缓存与本地账本的根）。
 *
 * 优先级：显式参数 → 环境变量 CEP_CLAUDE_HOME → CEP_HOME/claude-runtime
 * → <cep>/.cep-runtime/claude-runtime。
 *
 * 为什么再套一层 claude-runtime：同仓库的 DSH Runtime 已经把 Profile 缓存与账本
 * 写在 <cep>/.cep-runtime 下。两个 Runtime 混用一个目录，会让「A 场景的缓存属于
 * 哪个 Runtime」变得无法回答，也会让其中一方清缓存时误删另一方的账本。各自一层，
 * 互不干扰，同时仍然落在同一个 .cep-runtime 根下，便于整体清理。
 * @param {string|undefined} explicit 显式给出的目录。
 * @param {object|undefined} env 环境变量来源，缺省 process.env，测试可注入。
 * @returns {string} 绝对路径（不校验存在性）。
 */
export function resolveClaudeHome(explicit, env) {
  const source = env === undefined || env === null ? process.env : env
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    const value = explicit.trim()
    return isAbsolute(value) ? value : resolve(process.cwd(), value)
  }
  const fromClaude = source.CEP_CLAUDE_HOME
  if (typeof fromClaude === 'string' && fromClaude.trim() !== '') {
    return resolve(fromClaude.trim())
  }
  const fromCep = source.CEP_HOME
  if (typeof fromCep === 'string' && fromCep.trim() !== '') {
    return join(resolve(fromCep.trim()), 'claude-runtime')
  }
  return join(CODE_ROOT, '.cep-runtime', 'claude-runtime')
}

/**
 * 解析 channel_config 里的相对路径。
 *
 * 参数:
 *   relativePath: 相对路径（也可以是绝对路径，绝对路径原样返回）。
 *   rootHint: root_hint 口令；缺省 cep。
 *
 * 返回:
 *   绝对路径。
 *
 * 异常:
 *   TypeError: root_hint 不认识。
 */
export function resolveChannelPath(relativePath, rootHint) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw new TypeError('resolveChannelPath 需要非空路径')
  }
  const value = relativePath.trim()
  if (isAbsolute(value)) return value
  const hint = typeof rootHint === 'string' && rootHint.trim() !== '' ? rootHint.trim() : 'cep'
  const root = ROOT_HINTS[hint]
  if (root === undefined) {
    throw new TypeError(
      'channel_config.root_hint 的取值 ' + hint + ' 本运行时无法解析：' +
        '认识的取值是 ' + Object.keys(ROOT_HINTS).join('、') + '。' +
        'root_hint 决定相对路径锚定在哪个根，猜错会读到另一个碰巧存在的同名文件，' +
        '因此这里直接拒绝而不是回落缺省值。'
    )
  }
  return resolve(root, value)
}

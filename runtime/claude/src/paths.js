/**
 * 路径与时间（paths）：本运行时所有「从哪来」的推导都集中在这里。
 *
 * 与同仓库的 runtime/（DSH 宿主）是两套互不依赖的实现，目录布局不同，因此根目录必须
 * 各自推导：一个 Runtime 的目录改名不能把另一个带崩。也正因如此，这里不写死任何绝对
 * 路径——cep 目录会被整体搬走（换机器、换 checkout 目录、进容器），写死的路径在搬走
 * 那一刻全部失效，而失效形态是「找不到 MCP server 脚本」这种难以归因的报错。
 *
 * ROOT_HINTS 是宿主自己的环境事实，作为 SDK 的 pathRoots 传入：路径拼装由 SDK 的锚定
 * 函数完成，Profile 里的 root_hint 口令因此仍然只在宿主侧被解释。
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
// 目录改成 runtime/claude 之后多了一层：RUNTIME_ROOT 是 runtime/claude，仓库根要再退一级。
export const CODE_ROOT = resolve(RUNTIME_ROOT, '..', '..')

/**
 * root_hint 到目录的映射，作为 SDK 的 pathRoots 传入。
 *
 * 缺省口令（cep、cep_code）指向 cep 代码根：本仓库的 Profile 目前都写 cep。runtime 与
 * runtime_claude 指向本包根，便于把 Skill 之类的资产放进 runtime-claude 自己的目录。
 * 不认识的口令由 SDK 报错而不是猜：猜错根会读到另一个「碰巧存在」的文件，更难查。
 */
export const ROOT_HINTS = Object.freeze({
  cep: CODE_ROOT,
  cep_code: CODE_ROOT,
  runtime: RUNTIME_ROOT,
  runtime_claude: RUNTIME_ROOT
})

/**
 * 把毫秒时间戳渲染成带 +08:00 偏移的 ISO 8601 字符串（秒精度）。
 *
 * 账本时间精度由 SDK 负责（微秒）；本函数只服务宿主侧展示与缓存时刻。固定 +08:00 的
 * 理由与 CEP 账本一致：上海自 1991 年起不用夏令时，固定偏移与真实时区等价且不依赖
 * 宿主 tzdata 是否存在。
 */
export function isoWithOffset(epochMs) {
  return new Date(epochMs + 8 * 3600 * 1000).toISOString().slice(0, 19) + '+08:00'
}

/**
 * 推导隔离 home 目录（Profile 缓存与本地账本的根）。
 *
 * 优先级：显式参数 → CEP_CLAUDE_HOME → CEP_HOME/claude-runtime →
 * <cep>/.cep-runtime/claude-runtime。
 *
 * 为什么再套一层 claude-runtime：DSH Runtime 已经把缓存与账本写在 <cep>/.cep-runtime 下，
 * 两个 Runtime 混用一个目录会让「某场景的缓存属于谁」无法回答，也会让一方清缓存时误删
 * 另一方的账本。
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
  if (typeof source.CEP_CLAUDE_HOME === 'string' && source.CEP_CLAUDE_HOME.trim() !== '') {
    return resolve(source.CEP_CLAUDE_HOME.trim())
  }
  if (typeof source.CEP_HOME === 'string' && source.CEP_HOME.trim() !== '') {
    return join(resolve(source.CEP_HOME.trim()), 'claude-runtime')
  }
  return join(CODE_ROOT, '.cep-runtime', 'claude-runtime')
}

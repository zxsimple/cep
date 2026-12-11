/**
 * 路径形态判定（paths）：决定「哪个参数该被锚定到根目录」。
 *
 * 【为什么只看形态，不看是否存在】
 * buildMountPlan 是纯函数，不能读盘：判一个参数是不是路径只能靠它长什么样。
 * 这恰好也是契约要求的方向（DECISIONS D4）：只锚定「像路径的」参数。
 *
 * 【为什么不能把所有权当路径】
 * 旧实现是「非绝对路径一律拼到根」，于是 --port 被拼成 /repo/--port、
 * 8010 被拼成 /repo/8010。任何带开关参数的 MCP 服务端都会被拼坏，而错误信息
 * 指向一个不存在的路径，很难查。因此这里排除了：
 *   - 以 - 开头的开关；
 *   - 以 ~ 开头的家目录写法（不知道宿主家目录，拼了也是错的）；
 *   - URL（含 scheme://）；
 *   - 纯版本号（0.3.337 不能被当成扩展名）。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

/** 版本号形态：只由数字与点组成，且至少一个点。 */
const VERSION_PATTERN = /^[0-9]+(\.[0-9]+)+$/

/** URL 形态：带 scheme://。 */
const URL_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

/** Windows 盘符形态。 */
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/

/**
 * 判断是否绝对路径（POSIX 或 Windows 盘符）。
 * @param {unknown} value 待判定的值。
 * @returns {boolean} 绝对路径返回 true。
 */
export function isAbsoluteLike(value) {
  if (typeof value !== 'string') return false
  return value.startsWith('/') || value.startsWith('\\') || WINDOWS_DRIVE_PATTERN.test(value)
}

/**
 * 判断一个字符串是否「像路径」。
 *
 * 成立条件（必须同时满足）：
 *   - 非空，且不以 - 或 ~ 开头；
 *   - 不是 URL；
 *   - 含路径分隔符，或以「像扩展名」的后缀结尾（后缀不能是纯数字版本号）。
 * @param {unknown} value 待判定的值。
 * @returns {boolean} 像路径时返回 true。
 */
export function looksLikePath(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (text === '') return false
  if (text.startsWith('-')) return false
  if (text.startsWith('~')) return false
  if (URL_PATTERN.test(text)) return false
  if (WINDOWS_DRIVE_PATTERN.test(text)) return true
  if (text.startsWith('/') || text.startsWith('\\')) return true
  if (text.includes('/') || text.includes('\\')) return true
  if (VERSION_PATTERN.test(text)) return false
  const dotIndex = text.lastIndexOf('.')
  if (dotIndex <= 0 || dotIndex === text.length - 1) return false
  const extension = text.slice(dotIndex + 1)
  return /^[A-Za-z0-9]+$/.test(extension)
}

/**
 * 按 POSIX 分隔符拼接两段路径（不依赖宿主的路径实现，保证两种语言结果一致）。
 * @param {string} root 根目录。
 * @param {string} relative 相对路径。
 * @returns {string} 拼接结果。
 */
export function joinPath(root, relative) {
  const base = typeof root === 'string' ? root.replace(/[\\/]+$/, '') : ''
  let rest = typeof relative === 'string' ? relative : String(relative)
  rest = rest.replace(/^\.\//, '')
  if (base === '') return rest
  return base + '/' + rest
}

/**
 * 锚定一个「像路径」的参数；不像路径、或已是绝对路径时原样返回。
 *
 * root 为 null 表示调用方没有提供锚点（未给 pathRoots，或配置没有 root_hint）：
 * 此时不做任何拼接，因为「不知道根」时猜一个比不拼更糟。
 * @param {string} value 参数值。
 * @param {string|null} root 锚点根目录。
 * @returns {string} 锚定结果。
 */
export function anchorPath(value, root) {
  if (typeof value !== 'string') return value
  if (root === null || root === undefined || root === '') return value
  if (looksLikePath(value) === false) return value
  if (isAbsoluteLike(value)) return value
  return joinPath(root, value)
}

/**
 * 锚定一个「按定义就是路径」的值（例如 Skill 的文件路径），不做形态判定。
 * @param {string} value 路径值。
 * @param {string|null} root 锚点根目录。
 * @returns {string} 锚定结果。
 */
export function anchorDeclaredPath(value, root) {
  if (typeof value !== 'string') return value
  if (root === null || root === undefined || root === '') return value
  if (isAbsoluteLike(value)) return value
  return joinPath(root, value)
}

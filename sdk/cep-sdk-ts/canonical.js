/**
 * 规范化 JSON 与摘要（canonical）：指纹与摘要的唯一算法，两侧实现必须逐字节一致。
 *
 * 【规则来自契约】
 *   - 对象键按 Unicode 码点升序（JS 的 String 默认排序与之等价，代理对除外）；
 *   - 无空白字符，分隔符是逗号与冒号；
 *   - 字符串按 JSON 转义，非 ASCII 原样输出（中文不转成 \\uXXXX）；
 *   - 整数值不带小数点（0 而不是 0.0），与 ECMAScript 的 JSON.stringify 一致；
 *   - 数组保持原顺序，对象里值为 undefined 的键整条跳过。
 *
 * 【为什么不能直接用 JSON.stringify】
 * JSON.stringify 保留插入顺序。两份内容相同、写法顺序不同的 Profile 会算出两个
 * 指纹，于是「同一份配置」被判成两个端点、合并失败、多起一个进程，而且不会报错。
 * 排序是让「内容相同」真的等价的最低成本做法。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { createHash } from 'node:crypto'

/**
 * 把任意 JSON 值渲染成规范化 JSON 字符串。
 * @param {unknown} value 任意 JSON 值。
 * @returns {string} 规范化后的单行 JSON。
 */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null'
  const type = typeof value
  if (type === 'string') return JSON.stringify(value)
  if (type === 'number') return JSON.stringify(Number.isFinite(value) ? value : null)
  if (type === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']'
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort()
    const parts = []
    for (const key of keys) {
      if (value[key] === undefined) continue
      parts.push(JSON.stringify(key) + ':' + canonicalJson(value[key]))
    }
    return '{' + parts.join(',') + '}'
  }
  return 'null'
}

/**
 * 计算一段文本的 SHA-256 十六进制摘要。
 * @param {string} text 待摘要文本。
 * @returns {string} 64 位小写十六进制。
 */
export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/**
 * 计算规范化 JSON 的内容摘要，带 sha256: 前缀。
 * @param {unknown} value 任意 JSON 值。
 * @returns {string} 形如 sha256: 加 64 位十六进制。
 */
export function contentDigest(value) {
  return 'sha256:' + sha256Hex(canonicalJson(value))
}

/**
 * 计算接入端点指纹：规范化 JSON 的 SHA-256 前 8 位小写十六进制。
 * @param {unknown} signature 端点签名对象。
 * @returns {string} 8 位小写十六进制。
 */
export function fingerprint8(signature) {
  return sha256Hex(canonicalJson(signature)).slice(0, 8)
}

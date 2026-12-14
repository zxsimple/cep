/**
 * 宿主路径与环境事实（roots）：适配器唯一允许知道「仓库在哪」的地方。
 *
 * 【为什么要单独一个文件】
 * 改造前 mcp / cli / skill 三个通道各写了一份 ROOT_HINTS，三份的推导方式一模一样，只是
 * 所在目录不同。三份重复的后果不是多几十行，而是「改一处漏两处」：一旦某个通道的锚点
 * 算法被单独调整，同一份 Profile 里的三个通道就会锚到三个不同的根，而报错只会说
 * 「文件不存在」。合成一份之后，锚点只有一处真相。
 *
 * 【为什么路径必须从本文件位置推导】
 * 整个 cep 目录会被整体搬走（开发机、CI、容器挂载点都不同）。写死绝对路径的后果是搬家
 * 即全挂，且报错形态是「找不到 mcp-server/src/server.js」——运维会去查 Provider 安装，
 * 而不是查路径推导。
 *
 * 【为什么 env 只给 PATH 与 HOME】
 * DECISIONS D3：子进程环境只下发最小集。PATH 让裸命令（例如 cepctl）能被解析，HOME 让
 * Provider 自己的配置与临时目录有着落；其它宿主环境（模型密钥、云厂商凭据、内部 token）
 * 一律不下发。这不是「少给点」，是堵住一条凭据泄露路径。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文。
 * 本文件不使用反引号与模板字符串。
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本文件所在目录（src/），所有路径都从这里推导。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/** 运行时包根目录（src 的上一级）。 */
export const RUNTIME_ROOT = join(MODULE_DIR, '..')

/** 代码根目录（runtime 的上一级），与 Makefile 里的 CEP_HOME 同级。 */
// 目录改成 runtime/dsh 之后多了一层：RUNTIME_ROOT 是 runtime/dsh，仓库根要再退一级。
export const CODE_ROOT = join(RUNTIME_ROOT, '..', '..')

/**
 * root_hint 到目录的映射，作为接入计划的 pathRoots 传入 SDK。
 *
 * 口令是 Profile 里写的名字，值是本机解析出来的绝对目录；SDK 不内置任何映射，因为它
 * 不该知道宿主的目录布局。
 */
export const ROOT_HINTS = Object.freeze({
  cep: CODE_ROOT,
  cep_code: CODE_ROOT,
  runtime: RUNTIME_ROOT
})

/**
 * 允许下发到 Provider 子进程的宿主环境变量白名单。
 *
 * 只有这两项：PATH 决定裸命令能不能被找到，HOME 决定 Provider 自己的配置与缓存落在哪。
 * 加入任何第三项都要先回答一个问题：它能不能被换成一个凭据。
 */
export const PROVIDER_ENV_KEYS = Object.freeze(['PATH', 'HOME'])

/**
 * 组装下发给 Provider 子进程的环境变量。
 *
 * CEP_BASE_URL 是接入方式的一部分（服务端与命令行工具都靠它找 CEP），不是凭据，因此
 * 单独透传；它在 Profile 里是不可声明的宿主事实。
 * @param {string} cepBaseUrl CEP 服务根地址。
 * @returns {object} 环境变量表。
 */
export function providerEnvOf(cepBaseUrl) {
  const env = {}
  for (const key of PROVIDER_ENV_KEYS) {
    const value = process.env[key]
    if (typeof value === 'string' && value !== '') env[key] = value
  }
  if (typeof cepBaseUrl === 'string' && cepBaseUrl !== '') env.CEP_BASE_URL = cepBaseUrl
  return env
}

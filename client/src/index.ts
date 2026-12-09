/**
 * cep-client 的公共入口（client/src/index.ts）。
 *
 * 只做导出，不做实现：调用方 import 本文件即可拿到客户端与三类错误。
 * 类型一并导出 paths / components / operations，让调用方可以直接引用
 * 生成的契约类型（例如 components['schemas']['ResolveRequestBody']），
 * 不必再手写一份与 OpenAPI 脱节的 interface。
 *
 * 约定：Node 24 原生跑 TypeScript 时相对导入必须带显式 .ts 扩展名，
 * 因此这里的 from 都写完整后缀（tsconfig 已开 allowImportingTsExtensions）；
 * 注释与错误信息使用中文（全角标点），标识符使用英文；本仓库禁止反引号。
 */

export { CepClient } from './client.ts';
export type { CepClientOptions } from './client.ts';

export {
  CepApiError,
  CepContractError,
  type CepErrorAction,
  CepTransportError,
} from './errors.ts';
export type {
  CepApiErrorInit,
  CepContractErrorInit,
  CepTransportErrorInit,
} from './errors.ts';

export type { components, operations, paths } from './types.generated.ts';

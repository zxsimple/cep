/**
 * CEP 客户端的 HTTP 实现（client/src/client.ts）。
 *
 * 设计要点（逐条对应契约，改动前请先读契约）：
 *
 *     1. 只有一个 _request 出口：六个方法都走它，URL 拼接、请求头、超时、
 *        状态码判定、JSON 解析与错误映射只在这里实现一次。分散实现会让「某个
 *        方法忘了带超时」这类问题长期潜伏。
 *     2. 零运行时依赖：用原生 fetch，不引入 axios / node-fetch。Node 24 自带
 *        fetch 与 AbortSignal.timeout，引入第三方库只会多一层需要升级的攻击面。
 *     3. 身份只走请求头（D1 契约）：principal 未配置时不发送 X-CEP-Principal，
 *        scopes 为空数组时同样不发。空串请求头会让服务端把「忘记配置身份」
 *        误判成「身份格式不对」；不发送则稳定得到 401 AUTH_INVALID，故障点
 *        一眼可见。
 *     4. 请求体不携带身份：方法签名只接受 openapi-typescript 生成的 body 类型，
 *        那些类型里没有 user_id / principal / scopes，因此在类型层面就没有入口。
 *        运行期再断言一次，是为了兜住 as any、JSON 反序列化、调用方手拼对象
 *        这几条绕过类型系统的路径——服务端会 422，但那时错误已经离调用处很远。
 *     5. query 参数跳过 undefined 与 null：否则会拼出 profile=undefined 这种
 *        服务端看起来「传了值」却匹配不上的请求。
 *     6. baseUrl 去掉末尾斜杠再拼 path：避免出现双斜杠路径（部分网关会把
 *        //v1/... 归一化成不同路由）。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文；本仓库禁止反引号。
 */

import {
  CepApiError,
  CepContractError,
  CepTransportError,
} from './errors.ts';
import type { components } from './types.generated.ts';

/** 主体引用请求头。身份只从这里来（D1 契约）。 */
const PRINCIPAL_HEADER = 'X-CEP-Principal';

/** 能力域 scope 请求头，逗号分隔。 */
const SCOPES_HEADER = 'X-CEP-Scopes';

/** 请求追踪请求头。可选，用于把客户端日志与服务端错误响应对上。 */
const REQUEST_ID_HEADER = 'X-Request-Id';

/** 缺省超时时间（毫秒）。取 30 秒：比服务端最慢的 Provider 超时高一个量级。 */
const DEFAULT_TIMEOUT_MS = 30_000;

/** 错误响应体解析不出契约形状时使用的未分类码。 */
const CODE_UNPARSEABLE_ERROR = 'UNPARSEABLE_ERROR';

/** 错误信息里携带的响应体预览长度上限（字符）。 */
const BODY_PREVIEW_LIMIT = 200;

/** 身份字段扫描的递归深度上限，防止深层对象或循环引用拖垮调用方。 */
const IDENTITY_SCAN_MAX_DEPTH = 8;

/**
 * 身份字段名单。
 *
 * 以小写形式保存，比较前先 key 转小写：请求头名与 JSON 字段名的大小写习惯不同，
 * 归一化后才能一次命中（user_id / userId / X-CEP-Principal / x_cep_principal）。
 */
const IDENTITY_KEYS: ReadonlySet<string> = new Set<string>([
  'user_id',
  'userid',
  'principal',
  'scopes',
  'granted_scopes',
  'x-cep-principal',
  'x_cep_principal',
  'x-cep-scopes',
  'x_cep_scopes',
]);

/**
 * 构造 CepClient 的选项。
 *
 * baseUrl 是唯一必填项；principal 与 scopes 缺失是合法状态（healthz 不需要身份），
 * 需要身份的路由会返回 401，把「忘记配置身份」暴露在第一次真实调用上。
 */
export interface CepClientOptions {
  /** 服务端根地址，例如 http://127.0.0.1:8010；末尾斜杠会被去掉。 */
  baseUrl: string;
  /** 主体引用，写进 X-CEP-Principal，例如 sub:u-chenxf@sf；未配置时不发送该头。 */
  principal?: string;
  /** 能力域 scope 列表，写进 X-CEP-Scopes（逗号分隔）；空数组时不发送该头。 */
  scopes?: string[];
  /** 单次请求超时（毫秒），默认 30000；用 AbortSignal.timeout 实现。 */
  timeoutMs?: number;
  /** fetch 实现，默认 globalThis.fetch；测试可注入桩函数。 */
  fetchImpl?: typeof fetch;
  /** 请求追踪标识；传函数时每次请求现算，便于同一业务链路共用或按请求区分。 */
  requestId?: string | (() => string);
}

/** query 允许的标量形态；undefined 与 null 表示「不传」。 */
type QueryValue = string | number | boolean | null | undefined;

/** _request 的附加选项。 */
interface RequestOptions {
  /** 查询参数；值为 undefined 或 null 的键会被跳过。 */
  query?: { [key: string]: QueryValue };
  /** 请求体；undefined 表示不带 body（GET 用）。 */
  body?: unknown;
}

/** 服务端错误体的内部形状，只在解析阶段使用。 */
interface ParsedErrorBody {
  code: string;
  message: string;
  retryable: boolean;
  allowContinue: boolean;
  details: Record<string, unknown>;
  requestId: string | null;
}

/**
 * CEP HTTP 客户端。
 *
 * 实例是只读的：构造后不再修改配置，因此可以安全地在多个请求间共享。
 * 所有方法失败时抛 errors.ts 里的三类错误之一，不返回「带错误的成功响应」——
 * 那种写法会让调用方必须先判空再处理，迟早漏一处。
 */
export class CepClient {
  private readonly _baseUrl: string;

  private readonly _principal: string | undefined;

  private readonly _scopes: readonly string[];

  private readonly _timeoutMs: number;

  private readonly _fetchImpl: typeof fetch;

  private readonly _requestId: string | (() => string) | undefined;

  constructor(options: CepClientOptions) {
    const baseUrl = stripTrailingSlashes(options.baseUrl.trim());
    if (baseUrl === '') {
      throw new RangeError(
        '创建 CepClient 失败：baseUrl 不能为空，应形如 http://127.0.0.1:8010',
      );
    }
    if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
      throw new RangeError(
        '创建 CepClient 失败：baseUrl 必须以 http:// 或 https:// 开头，当前值：' +
          baseUrl,
      );
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(
        '创建 CepClient 失败：timeoutMs 必须是大于 0 的有限数，当前值：' +
          String(timeoutMs),
      );
    }

    this._baseUrl = baseUrl;
    this._principal = normalizePrincipal(options.principal);
    this._scopes = normalizeScopes(options.scopes);
    this._timeoutMs = timeoutMs;
    this._fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this._requestId = options.requestId;
  }

  /** GET /healthz：读装配结果的只读快照。不需要身份。 */
  healthz(): Promise<components['schemas']['HealthResponse']> {
    return this._request<components['schemas']['HealthResponse']>(
      'GET',
      '/healthz',
    );
  }

  /**
   * POST /v1/context/resolve：按任务原文解析场景并组装上下文包。
   *
   * 身份由请求头决定（principal／scopes），请求体只描述业务输入。
   * on_date 是本接口唯一的 query 参数，用于口径生效判断。
   */
  resolveContext(
    body: components['schemas']['ResolveRequestBody'],
    query?: { on_date?: string },
  ): Promise<components['schemas']['ResolveResponseBody']> {
    assertNoIdentityInBody(body, 'resolveContext');
    return this._request<components['schemas']['ResolveResponseBody']>(
      'POST',
      '/v1/context/resolve',
      { query, body },
    );
  }

  /** GET /v1/manifests：按场景、结果与日期检索账本列表。 */
  listManifests(query?: {
    limit?: number;
    profile?: string;
    outcome?: string;
    on_date?: string;
  }): Promise<components['schemas']['ManifestListResponse']> {
    return this._request<components['schemas']['ManifestListResponse']>(
      'GET',
      '/v1/manifests',
      { query },
    );
  }

  /**
   * GET /v1/manifests/{manifest_id}：读单条账本记录。
   *
   * 服务端该路由没有 response_model，返回的是裸对象，因此这里只能声明为
   * Record<string, unknown>；写成具体 interface 会变成一份凭空猜的契约。
   */
  getManifest(manifestId: string): Promise<Record<string, unknown>> {
    return this._request<Record<string, unknown>>(
      'GET',
      '/v1/manifests/' + encodeURIComponent(manifestId),
    );
  }

  /**
   * POST /v1/manifests/{manifest_id}/runtime-usage：回写 Runtime 实测用量。
   *
   * 这是网关专用回写入口：普通业务主体会得到 403（PERMISSION_DENIED）。
   * 同样返回裸对象。
   */
  attachRuntimeUsage(
    manifestId: string,
    body: components['schemas']['RuntimeUsageBody'],
  ): Promise<Record<string, unknown>> {
    assertNoIdentityInBody(body, 'attachRuntimeUsage');
    return this._request<Record<string, unknown>>(
      'POST',
      '/v1/manifests/' + encodeURIComponent(manifestId) + '/runtime-usage',
      { body },
    );
  }

  /** POST /v1/tools/invoke：按用途调用只读工具取回自带出处的证据。 */
  invokeTool(
    body: components['schemas']['ToolInvokeBody'],
  ): Promise<components['schemas']['ToolInvokeResponse']> {
    assertNoIdentityInBody(body, 'invokeTool');
    return this._request<components['schemas']['ToolInvokeResponse']>(
      'POST',
      '/v1/tools/invoke',
      { body },
    );
  }

  /**
   * 统一的请求出口。
   *
   * 参数:
   *     method: HTTP 方法。
   *     path: 以 / 开头的路径（不含 baseUrl 与 query）。
   *     options: query 与 body；两者都可省略。
   *
   * 返回:
   *     已解析的响应体，类型由调用方以泛型指定。
   *
   * 异常:
   *     CepApiError: 非 2xx。错误体可解析时照搬服务端字段，否则给
   *         UNPARSEABLE_ERROR 并带上状态码与前 200 字符。
   *     CepTransportError: fetch 拒绝（网络失败、超时、连接中断）或读取响应体中断。
   *     CepContractError: 2xx 但响应体为空或不是合法 JSON（服务端实现漂移）。
   */
  private async _request<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    const url = this._buildUrl(path, options.query);
    const init: RequestInit = {
      method,
      headers: this._buildHeaders(options.body !== undefined),
      signal: AbortSignal.timeout(this._timeoutMs),
    };
    if (options.body !== undefined) {
      init.body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this._fetchImpl(url, init);
    } catch (error) {
      throw new CepTransportError(
        this._describeTransportFailure(method, url, error),
        { cause: error },
      );
    }

    let raw: string;
    try {
      raw = await response.text();
    } catch (error) {
      throw new CepTransportError(
        '读取响应体失败：' +
          method +
          ' ' +
          url +
          '（HTTP ' +
          String(response.status) +
          '）',
        { cause: error },
      );
    }

    if (!response.ok) {
      throw toApiError(response, raw);
    }

    return parseSuccessBody<T>(response, raw, method, url);
  }

  /** 拼出完整 URL：baseUrl 已去尾斜杠，query 跳过 undefined 与 null。 */
  private _buildUrl(
    path: string,
    query: { [key: string]: QueryValue } | undefined,
  ): string {
    const normalizedPath = path.startsWith('/') ? path : '/' + path;
    const url = this._baseUrl + normalizedPath;
    if (query === undefined) {
      return url;
    }

    const parts: string[] = [];
    for (const key of Object.keys(query)) {
      const value = query[key];
      if (value === undefined || value === null) {
        continue;
      }
      parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)));
    }
    return parts.length === 0 ? url : url + '?' + parts.join('&');
  }

  /**
   * 组装请求头。
   *
   * 身份头只在有值时才写：principal 为空串、scopes 为空数组一律视为「未配置」，
   * 不发送比发送空串更好——空串会让服务端把「忘记配置」误判成「格式不对」。
   */
  private _buildHeaders(hasBody: boolean): { [key: string]: string } {
    const headers: { [key: string]: string } = { Accept: 'application/json' };
    if (hasBody) {
      headers['Content-Type'] = 'application/json';
    }
    if (this._principal !== undefined) {
      headers[PRINCIPAL_HEADER] = this._principal;
    }
    if (this._scopes.length > 0) {
      headers[SCOPES_HEADER] = this._scopes.join(',');
    }
    const requestId = this._resolveRequestId();
    if (requestId !== undefined) {
      headers[REQUEST_ID_HEADER] = requestId;
    }
    return headers;
  }

  /** 解析本次请求的 X-Request-Id；返回 undefined 表示不带该头。 */
  private _resolveRequestId(): string | undefined {
    const source = this._requestId;
    if (source === undefined) {
      return undefined;
    }
    const value = typeof source === 'function' ? source() : source;
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }

  /** 把传输层失败翻译成中文说明，保留超时与主动中止的区分。 */
  private _describeTransportFailure(
    method: string,
    url: string,
    error: unknown,
  ): string {
    const name = readErrorName(error);
    if (name === 'TimeoutError') {
      return (
        '请求超时：' +
        method +
        ' ' +
        url +
        ' 在 ' +
        String(this._timeoutMs) +
        ' 毫秒内没有返回，已中断'
      );
    }
    if (name === 'AbortError') {
      return '请求被中断：' + method + ' ' + url;
    }
    const detail = error instanceof Error ? error.message : String(error);
    return '网络请求失败：' + method + ' ' + url + '（' + detail + '）';
  }
}

/** 去掉字符串末尾的全部斜杠；返回空串表示入参全是斜杠或本为空。 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

/** 归一化主体引用：去首尾空白，空串视为未配置（返回 undefined）。 */
function normalizePrincipal(principal: string | undefined): string | undefined {
  if (principal === undefined) {
    return undefined;
  }
  const trimmed = principal.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** 归一化 scope 列表：逐项去空白、丢弃空项、去重并保序。 */
function normalizeScopes(scopes: readonly string[] | undefined): readonly string[] {
  if (scopes === undefined) {
    return [];
  }
  const result: string[] = [];
  for (const scope of scopes) {
    const trimmed = scope.trim();
    if (trimmed !== '' && !result.includes(trimmed)) {
      result.push(trimmed);
    }
  }
  return result;
}

/** 读取异常的名字（跨 realm 的 DOMException 不一定能通过 instanceof 判断）。 */
function readErrorName(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string') {
      return name;
    }
  }
  return '';
}

/** 截断响应体用于错误信息，避免把整页 HTML 塞进异常。 */
function previewBody(raw: string): string {
  return raw.length <= BODY_PREVIEW_LIMIT
    ? raw
    : raw.slice(0, BODY_PREVIEW_LIMIT) + '…';
}

/** 判断是否是普通键值对象（details 只接受对象，数组与 null 一律当缺省）。 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 尝试把错误响应体解析成契约形状。
 *
 * 返回 null 表示「解析不出错误体」：此时调用方应给 UNPARSEABLE_ERROR 并带上
 * 状态码与预览。判定条件刻意严格——必须存在 error 对象且 error.code 是非空
 * 字符串，否则一个任意 JSON（例如网关返回的 {"message":"..."}）会被误当成分流依据。
 */
function parseErrorBody(raw: string): ParsedErrorBody | null {
  if (raw.trim() === '') {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) {
    return null;
  }

  const error = parsed['error'];
  if (!isPlainRecord(error)) {
    return null;
  }
  const code = error['code'];
  if (typeof code !== 'string' || code.trim() === '') {
    return null;
  }

  const message = error['message'];
  const requestId = error['request_id'];
  const details = error['details'];

  return {
    code,
    message: typeof message === 'string' ? message : '',
    retryable: error['retryable'] === true,
    allowContinue: error['allow_continue'] === true,
    details: isPlainRecord(details) ? details : {},
    requestId: typeof requestId === 'string' ? requestId : null,
  };
}

/**
 * 把非 2xx 响应映射成 CepApiError。
 *
 * requestId 的取值顺序：响应体 error.request_id 优先，回退到响应头 X-Request-Id。
 * 优先响应体是因为它是服务端按本次请求算出来的值；响应头可能被网关改写。
 */
function toApiError(response: Response, raw: string): CepApiError {
  const headerRequestId = response.headers.get(REQUEST_ID_HEADER);
  const parsed = parseErrorBody(raw);

  if (parsed !== null) {
    const requestId = parsed.requestId ?? headerRequestId ?? undefined;
    return new CepApiError({
      status: response.status,
      code: parsed.code,
      message: parsed.message,
      retryable: parsed.retryable,
      allowContinue: parsed.allowContinue,
      details: parsed.details,
      requestId,
    });
  }

  const preview = previewBody(raw);
  return new CepApiError({
    status: response.status,
    code: CODE_UNPARSEABLE_ERROR,
    message:
      '服务端返回了无法解析的错误响应：HTTP ' +
      String(response.status) +
      '；响应体前 ' +
      String(BODY_PREVIEW_LIMIT) +
      ' 字符：' +
      (preview === '' ? '（空）' : preview),
    retryable: false,
    allowContinue: false,
    details: {
      status: response.status,
      body_preview: preview,
      header_request_id: headerRequestId,
    },
    requestId: headerRequestId ?? undefined,
  });
}

/**
 * 解析 2xx 响应体。
 *
 * 2xx 却没有合法 JSON 属于服务端实现漂移，因此抛 CepContractError 而不是
 * CepTransportError：重试不会让它变好，修的是服务端或客户端的契约理解。
 */
function parseSuccessBody<T>(
  response: Response,
  raw: string,
  method: string,
  url: string,
): T {
  if (raw.trim() === '') {
    throw new CepContractError(
      '响应体为空，但接口契约要求返回 JSON：' +
        method +
        ' ' +
        url +
        '（HTTP ' +
        String(response.status) +
        '）',
    );
  }

  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new CepContractError(
      '响应体不是合法 JSON：' +
        method +
        ' ' +
        url +
        '（HTTP ' +
        String(response.status) +
        '；响应体前 ' +
        String(BODY_PREVIEW_LIMIT) +
        ' 字符：' +
        previewBody(raw) +
        '）',
      { cause: error },
    );
  }
}

/**
 * 运行期拦截请求体里的身份字段。
 *
 * 类型层面已经关了门（生成的 body 类型没有身份字段），这里兜的是绕过类型的路径：
 * as any、JSON 反序列化、调用方手拼对象。提前在调用处抛错，比让服务端 422
 * 把堆栈打散到网络层更容易定位。
 */
function assertNoIdentityInBody(body: unknown, methodName: string): void {
  const hit = findIdentityKey(body, '', 0);
  if (hit === null) {
    return;
  }
  throw new CepContractError(
    '拒绝发送 ' +
      methodName +
      ' 请求：请求体在 ' +
      hit +
      ' 处携带了身份字段。身份只能经请求头 ' +
      PRINCIPAL_HEADER +
      ' 与 ' +
      SCOPES_HEADER +
      ' 传递（D1 契约），服务端会以 422 拒绝带身份字段的请求体；' +
      '客户端在发请求前拦截，是为了把错误定位到调用处而不是网络层。',
  );
}

/**
 * 深度查找身份字段，返回可读的访问路径（例如 runtime.user_id）。
 *
 * 递归而不是只看顶层：ResolveRequestBody 的 runtime 与 model 是任意对象，
 * 身份字段恰恰最容易藏在这些透传位里。深度上限同时兜住循环引用。
 */
function findIdentityKey(
  value: unknown,
  path: string,
  depth: number,
): string | null {
  if (depth > IDENTITY_SCAN_MAX_DEPTH) {
    return null;
  }

  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const hit = findIdentityKey(value[index], path + '[' + String(index) + ']', depth + 1);
      if (hit !== null) {
        return hit;
      }
    }
    return null;
  }

  if (typeof value !== 'object' || value === null) {
    return null;
  }

  const record = value as { [key: string]: unknown };
  for (const key of Object.keys(record)) {
    const childPath = path === '' ? key : path + '.' + key;
    if (IDENTITY_KEYS.has(key.toLowerCase())) {
      return childPath;
    }
    const hit = findIdentityKey(record[key], childPath, depth + 1);
    if (hit !== null) {
      return hit;
    }
  }
  return null;
}

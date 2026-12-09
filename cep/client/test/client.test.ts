/**
 * CepClient 的单元测试（client/test/client.test.ts）。
 *
 * 测试对象是 client/src/client.ts 与 client/src/errors.ts，全程用可编程的假 fetch，
 * 不发任何真实网络请求，因此可以在毫秒级跑完，也不依赖服务端是否启动。
 *
 * 覆盖的十条口径（与 W4 验收条件逐条对应）：
 *     1. 配了 principal + scopes 时，X-CEP-Principal 正确、X-CEP-Scopes 逗号拼接正确；
 *     2. 不配 principal 时不发送 X-CEP-Principal（也不能发空串）；
 *     3. baseUrl 末尾带斜杠时不产生双斜杠路径；
 *     4. query 参数跳过 undefined 与 null，不拼出 profile=undefined；
 *     5. 409 标准错误体映射为 CepApiError，六个字段全部照搬；
 *     6. 分流判别：SCENE_AMBIGUOUS / SCENE_UNRESOLVED 归「问用户」，
 *        SPEC_VERSION_INVALID 归「修配置」，CRITICAL_CONTEXT_MISSING 两者都不是；
 *     7. 非 2xx 且响应体不是错误体结构（纯文本 502）时给 UNPARSEABLE_ERROR；
 *     8. fetch 直接 reject 时抛 CepTransportError，且 cause 被保留；
 *     9. 请求体（含嵌套）携带身份字段时抛 CepContractError，且不发出请求；
 *    10. 2xx 但响应体不是合法 JSON 时抛 CepContractError。
 *
 * 为什么断言要落到具体字段值而不只是「抛了异常」：
 *     客户端的分流能力全部建立在 code 与两个布尔位上（D2 契约）。只断言「抛了
 *     CepApiError」时，即便实现把 allow_continue 一律写成 false，测试也会通过，
 *     而调用方会因此把一个可继续的错误当成必须 Fail Closed。
 *
 * 约定：注释与断言信息使用中文（全角标点），标识符使用英文；本仓库禁止反引号，
 * 需要拼接字符串时一律用 + 号。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { CepClient } from '../src/client.ts';
import type { CepClientOptions } from '../src/client.ts';
import {
  CepApiError,
  CepContractError,
  CepTransportError,
} from '../src/errors.ts';
import type { components } from '../src/types.generated.ts';

/** 单元测试统一使用的服务端根地址，不会真的被访问。 */
const BASE_URL = 'http://127.0.0.1:8010';

/** 正常解析请求体：只含业务输入，不含任何身份字段。 */
const RESOLVE_BODY: components['schemas']['ResolveRequestBody'] = {
  agent_id: 'timeliness_agent',
  task: '华南区域转运时效下降，异常率上升',
  session_id: 'session-unit-001',
};

/** 健康检查的最小合法响应体。 */
const HEALTH_BODY = JSON.stringify({
  status: 'ok',
  specs_loaded: 1,
  profiles: ['timeliness-analysis'],
  providers: ['metric_platform', 'ontology', 'rag'],
});

/** 一次被记录的假请求。 */
interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

/** 假 fetch 计划返回的一次响应（或一次异常）。 */
interface PlannedResponse {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

/**
 * 可编程的假 fetch。
 *
 * 用「先登记响应、再调用」的方式而不是按 URL 匹配：测试要断言的正是「某次调用
 * 拿到了什么响应之后客户端做了什么」，调用顺序本身就是被测行为的一部分。
 * 没有登记响应的调用直接 reject（而不是返回一个默认 200），避免测试因为忘记
 * 登记而静默走通一条假路径。
 */
class FakeFetch {
  /** 全部调用记录，按发生顺序排列。 */
  readonly calls: RecordedCall[] = [];

  /** 待消费的响应队列，按登记顺序消费。 */
  readonly plan: (PlannedResponse | Error)[] = [];

  /** 登记一次响应（Error 表示这次 fetch 直接 reject）。 */
  queue(response: PlannedResponse | Error): void {
    this.plan.push(response);
  }

  /** 注入给 CepClient 的 fetch 实现。 */
  readonly impl = (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === 'string' ? input : String(input);
    this.calls.push({ url, init });

    const planned = this.plan.shift();
    if (planned === undefined) {
      return Promise.reject(
        new Error('假 fetch 没有登记本次调用的响应：' + url),
      );
    }
    if (planned instanceof Error) {
      return Promise.reject(planned);
    }

    const status = planned.status ?? 200;
    return Promise.resolve(
      new Response(planned.body ?? '', {
        status,
        headers: planned.headers ?? {},
      }),
    );
  };
}

/** 一次测试用的客户端与它的假 fetch。 */
interface Harness {
  client: CepClient;
  fake: FakeFetch;
}

/**
 * 造一个注入了假 fetch 的客户端。
 *
 * 缺省配置带上主体与两个 scope：多数用例关心的是别的维度，重复写身份只会让
 * 断言变长。需要匿名或空 scope 的用例显式传 principal/scopes 覆盖。
 */
function makeHarness(options: Partial<CepClientOptions> = {}): Harness {
  const fake = new FakeFetch();
  const client = new CepClient({
    baseUrl: BASE_URL,
    principal: 'sub:u-chenxf@sf',
    scopes: ['metric:read:sc', 'rag:read:kb'],
    fetchImpl: fake.impl as typeof fetch,
    ...options,
  });
  return { client, fake };
}

/** 读取一次调用的请求头（客户端只会传普通键值对象，这里顺手把它钉住）。 */
function readHeaders(call: RecordedCall): Record<string, string> {
  const headers = call.init?.headers;
  if (headers === undefined) {
    assert.fail('请求必须携带 headers');
  }
  assert.equal(
    headers instanceof Headers,
    false,
    'headers 必须是普通键值对象，便于逐项断言',
  );
  return headers as unknown as Record<string, string>;
}

/** 断言某次调用没有携带某个请求头（而不是携带了空串）。 */
function assertHeaderAbsent(
  headers: Record<string, string>,
  name: string,
): void {
  assert.equal(
    name in headers,
    false,
    '不应发送请求头 ' + name + '，实际发送了：' + JSON.stringify(headers),
  );
}

/** 执行一次调用并把抛出的异常取回来，供后续做类型与字段断言。 */
async function captureError(
  action: () => Promise<unknown>,
): Promise<Error> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof Error)) {
      assert.fail('抛出的值必须是 Error 实例，实际类型：' + typeof error);
    }
    return error;
  }
  assert.fail('预期抛出异常，但调用成功返回了');
}

/** 拼一个契约形状的错误响应体；overrides 用于覆盖单个字段。 */
function errorBody(
  code: string,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    error: {
      code,
      message: '示例错误：' + code,
      retryable: false,
      allow_continue: false,
      details: {},
      request_id: null,
      ...overrides,
    },
  });
}

// -- 1. 请求头 -----------------------------------------------------------

test('1. 配置了 principal 与 scopes 时按契约发送身份请求头', async () => {
  const { client, fake } = makeHarness();
  fake.queue({ body: HEALTH_BODY });

  const health = await client.healthz();

  assert.equal(health.status, 'ok');
  assert.deepEqual(health.profiles, ['timeliness-analysis']);
  assert.equal(fake.calls.length, 1);

  const call = fake.calls[0];
  assert.equal(call.url, BASE_URL + '/healthz');
  assert.equal(call.init?.method, 'GET');

  const headers = readHeaders(call);
  assert.equal(headers['X-CEP-Principal'], 'sub:u-chenxf@sf');
  // 多个 scope 必须逗号拼接成单个请求头，不能发多个同名头。
  assert.equal(headers['X-CEP-Scopes'], 'metric:read:sc,rag:read:kb');
  assert.equal(headers['Accept'], 'application/json');
  // GET 没有请求体，不应带 Content-Type。
  assertHeaderAbsent(headers, 'Content-Type');
});

test('1b. POST 带请求体时才发送 Content-Type 与序列化后的 body', async () => {
  const { client, fake } = makeHarness();
  fake.queue({
    body: JSON.stringify({
      bundle: {},
      resolution: { resolved_profile: 'timeliness-analysis' },
      decision: {},
      manifest_id: 'manifest_unit_1',
      bundle_id: 'bundle_unit_1',
    }),
  });

  const resolved = await client.resolveContext(RESOLVE_BODY);

  assert.equal(resolved.manifest_id, 'manifest_unit_1');
  const call = fake.calls[0];
  assert.equal(call.url, BASE_URL + '/v1/context/resolve');
  const headers = readHeaders(call);
  assert.equal(headers['Content-Type'], 'application/json');
  // 请求体只承载业务输入，身份一个字段都不能混进去。
  assert.equal(call.init?.body, JSON.stringify(RESOLVE_BODY));
});

// -- 2. 未配置身份 -------------------------------------------------------

test('2. 未配置 principal 时不发送 X-CEP-Principal（更不能发空串）', async () => {
  const { client, fake } = makeHarness({
    principal: undefined,
    scopes: undefined,
  });
  fake.queue({ body: HEALTH_BODY });

  await client.healthz();

  const headers = readHeaders(fake.calls[0]);
  assertHeaderAbsent(headers, 'X-CEP-Principal');
  assertHeaderAbsent(headers, 'X-CEP-Scopes');
});

test('2b. principal 为空白串、scopes 只含空项时同样不发身份头', async () => {
  const { client, fake } = makeHarness({
    principal: '   ',
    scopes: ['', '   '],
  });
  fake.queue({ body: HEALTH_BODY });

  await client.healthz();

  const headers = readHeaders(fake.calls[0]);
  assertHeaderAbsent(headers, 'X-CEP-Principal');
  assertHeaderAbsent(headers, 'X-CEP-Scopes');
});

test('2c. scopes 为空数组时只发 principal，不发空的 scope 头', async () => {
  const { client, fake } = makeHarness({ scopes: [] });
  fake.queue({ body: HEALTH_BODY });

  await client.healthz();

  const headers = readHeaders(fake.calls[0]);
  assert.equal(headers['X-CEP-Principal'], 'sub:u-chenxf@sf');
  assertHeaderAbsent(headers, 'X-CEP-Scopes');
});

// -- 3. baseUrl 末尾斜杠 ------------------------------------------------

test('3. baseUrl 末尾带斜杠时不产生双斜杠路径', async () => {
  for (const baseUrl of [
    'http://127.0.0.1:8010/',
    'http://127.0.0.1:8010///',
  ]) {
    const fake = new FakeFetch();
    const client = new CepClient({
      baseUrl,
      fetchImpl: fake.impl as typeof fetch,
    });
    fake.queue({ body: HEALTH_BODY });

    await client.healthz();

    assert.equal(
      fake.calls[0].url,
      'http://127.0.0.1:8010/healthz',
      'baseUrl=' + baseUrl + ' 时路径不应出现双斜杠',
    );
    assert.equal(fake.calls[0].url.includes('//healthz'), false);
  }
});

// -- 4. query 参数 -------------------------------------------------------

test('4. query 跳过 undefined，不拼出 profile=undefined', async () => {
  const { client, fake } = makeHarness();
  fake.queue({ body: JSON.stringify({ items: [], total: 0 }) });

  await client.listManifests({ limit: 5, profile: undefined });

  const url = fake.calls[0].url;
  assert.equal(url, BASE_URL + '/v1/manifests?limit=5');
  assert.equal(url.includes('profile'), false, '未传值的关键字不应出现在 URL：' + url);
  assert.equal(url.includes('undefined'), false, 'URL 里不得出现 undefined：' + url);
});

test('4b. query 值做 URL 编码，null 同样被跳过', async () => {
  const { client, fake } = makeHarness();
  fake.queue({ body: JSON.stringify({ items: [], total: 0 }) });

  await client.listManifests({ limit: 5, profile: '时效 分析' });

  const first = fake.calls[0].url;
  assert.equal(
    first,
    BASE_URL + '/v1/manifests?limit=5&profile=' + encodeURIComponent('时效 分析'),
  );

  // null 在类型上不合法（on_date 只接受字符串），但 JSON 反序列化或调用方
  // 手拼对象时会出现，客户端的防御在这里做断言。
  fake.queue({ body: JSON.stringify({ items: [], total: 0 }) });
  const loose = client as unknown as {
    listManifests(query: Record<string, unknown>): Promise<unknown>;
  };
  await loose.listManifests({ limit: 5, profile: null, outcome: null });

  assert.equal(fake.calls[1].url, BASE_URL + '/v1/manifests?limit=5');
});

// -- 5. 错误体映射 -------------------------------------------------------

test('5. 409 标准错误体映射为 CepApiError，六个字段全部照搬', async () => {
  const { client, fake } = makeHarness();
  const details = {
    candidates: [
      { profile: 'timeliness-analysis', score: 0.82 },
      { profile: 'complaint-analysis', score: 0.79 },
    ],
    hint: '请让用户从 candidates 中选一个再重发',
  };
  fake.queue({
    status: 409,
    headers: { 'X-Request-Id': 'header-req-should-lose' },
    body: JSON.stringify({
      error: {
        code: 'SCENE_AMBIGUOUS',
        message: '任务同时命中多个并列的场景候选，需用户澄清后重试',
        retryable: false,
        allow_continue: false,
        details,
        request_id: 'req-409-body-0001',
      },
    }),
  });

  const error = await captureError(() => client.resolveContext(RESOLVE_BODY));

  assert.ok(error instanceof CepApiError);
  assert.equal(error.name, 'CepApiError');
  assert.equal(error.code, 'SCENE_AMBIGUOUS');
  assert.equal(error.status, 409);
  assert.equal(error.retryable, false);
  assert.equal(error.allowContinue, false);
  // details 必须原样照搬（含嵌套结构），不能被压成字符串或丢弃。
  assert.deepEqual(error.details, details);
  assert.deepEqual(
    (error.details['candidates'] as { profile: string }[]).map((item) => item.profile),
    ['timeliness-analysis', 'complaint-analysis'],
  );
  // request_id 以响应体为准，响应头只是回退项。
  assert.equal(error.requestId, 'req-409-body-0001');
  assert.equal(
    error.message,
    '任务同时命中多个并列的场景候选，需用户澄清后重试',
  );
});

test('5b. retryable 与 allowContinue 取自错误体，不被缺省值覆盖', async () => {
  const { client, fake } = makeHarness();
  fake.queue({
    status: 503,
    body: errorBody('PROVIDER_UNAVAILABLE', {
      retryable: true,
      allow_continue: true,
      details: { provider: 'metric_platform' },
    }),
  });

  const error = await captureError(() => client.resolveContext(RESOLVE_BODY));

  assert.ok(error instanceof CepApiError);
  assert.equal(error.code, 'PROVIDER_UNAVAILABLE');
  assert.equal(error.status, 503);
  // 两个布尔位都是 true 时才证明它们真的读了错误体（缺省值为 false）。
  assert.equal(error.retryable, true);
  assert.equal(error.allowContinue, true);
  assert.equal(error.requestId, undefined);
  assert.equal(error.details['provider'], 'metric_platform');
});

// -- 6. 分流判别 ---------------------------------------------------------

/** 四个错误码的预期分流结果。 */
const SPLIT_CASES: {
  code: string;
  status: number;
  needsUserAction: boolean;
  isConfigFault: boolean;
}[] = [
  {
    code: 'SCENE_AMBIGUOUS',
    status: 409,
    needsUserAction: true,
    isConfigFault: false,
  },
  {
    code: 'SCENE_UNRESOLVED',
    status: 422,
    needsUserAction: true,
    isConfigFault: false,
  },
  {
    code: 'SPEC_VERSION_INVALID',
    status: 500,
    needsUserAction: false,
    isConfigFault: true,
  },
  {
    code: 'CRITICAL_CONTEXT_MISSING',
    status: 424,
    needsUserAction: false,
    isConfigFault: false,
  },
];

test('6. 按错误码分流：该问用户 / 该修配置 / 两者都不是', async () => {
  for (const item of SPLIT_CASES) {
    const { client, fake } = makeHarness();
    fake.queue({ status: item.status, body: errorBody(item.code) });

    const error = await captureError(() => client.resolveContext(RESOLVE_BODY));

    assert.ok(error instanceof CepApiError, item.code + ' 必须是 CepApiError');
    assert.equal(error.code, item.code, '错误码必须照搬');
    assert.equal(
      error.needsUserAction,
      item.needsUserAction,
      item.code + ' 的 needsUserAction 判断错误',
    );
    assert.equal(
      error.isConfigFault,
      item.isConfigFault,
      item.code + ' 的 isConfigFault 判断错误',
    );
  }
});

test('6b. 未在码表内的错误码归为 unknown，两个判别都是 false', async () => {
  // 用一个服务端还没有的码，验证「不认识的错误不猜处置人」这条保守策略。
  // 注意不能拿 RUNTIME_CONTRACT_MISMATCH 当例子：它已在处置动作表内，
  // 属配置/部署方责任（fix_runtime），isConfigFault 应为 true。
  const { client, fake } = makeHarness();
  fake.queue({ status: 502, body: errorBody('SOME_FUTURE_CODE') });

  const error = await captureError(() => client.resolveContext(RESOLVE_BODY));

  assert.ok(error instanceof CepApiError);
  assert.equal(error.code, 'SOME_FUTURE_CODE');
  assert.equal(error.suggestedAction, 'unknown');
  assert.equal(error.needsUserAction, false);
  assert.equal(error.isConfigFault, false);
});

// -- 7. 无法解析的错误体 -------------------------------------------------

test('7. 502 纯文本响应映射为 UNPARSEABLE_ERROR 并带上状态码与预览', async () => {
  const { client, fake } = makeHarness();
  const raw = '<html><body>Bad Gateway</body></html>';
  fake.queue({ status: 502, body: raw, headers: { 'X-Request-Id': 'gw-req-9' } });

  const error = await captureError(() => client.healthz());

  assert.ok(error instanceof CepApiError);
  assert.equal(error.code, 'UNPARSEABLE_ERROR');
  assert.equal(error.status, 502);
  assert.equal(error.retryable, false);
  assert.equal(error.allowContinue, false);
  // 消息里要能直接看出「哪一档状态码 + 上游返回了什么」。
  assert.match(error.message, /HTTP 502/);
  assert.match(error.message, /Bad Gateway/);
  assert.equal(error.details['status'], 502);
  assert.equal(error.details['body_preview'], raw);
  assert.equal(error.details['header_request_id'], 'gw-req-9');
  // 响应体解析不出 request_id 时回退到响应头。
  assert.equal(error.requestId, 'gw-req-9');
});

test('7b. 空响应体同样归为 UNPARSEABLE_ERROR，预览标明为空', async () => {
  const { client, fake } = makeHarness();
  fake.queue({ status: 502, body: '' });

  const error = await captureError(() => client.healthz());

  assert.ok(error instanceof CepApiError);
  assert.equal(error.code, 'UNPARSEABLE_ERROR');
  assert.equal(error.status, 502);
  assert.equal(error.details['body_preview'], '');
  assert.match(error.message, /（空）/);
  assert.equal(error.requestId, undefined);
});

test('7c. 响应体是 JSON 但不是错误体结构时不得被误当成分流依据', async () => {
  const { client, fake } = makeHarness();
  const raw = JSON.stringify({ message: 'upstream gateway timeout' });
  fake.queue({ status: 503, body: raw });

  const error = await captureError(() => client.healthz());

  assert.ok(error instanceof CepApiError);
  assert.equal(error.code, 'UNPARSEABLE_ERROR');
  assert.equal(error.status, 503);
  assert.equal(error.details['body_preview'], raw);
});

// -- 8. 传输层失败 -------------------------------------------------------

test('8. fetch 直接 reject 时抛 CepTransportError 且保留 cause', async () => {
  const { client, fake } = makeHarness();
  const cause = new TypeError('fetch failed: ECONNREFUSED 127.0.0.1:8010');
  fake.queue(cause);

  const error = await captureError(() => client.healthz());

  assert.ok(error instanceof CepTransportError);
  assert.equal(error.name, 'CepTransportError');
  // cause 必须是原始异常对象本身，不是它的字符串描述。
  assert.equal(error.cause, cause);
  assert.match(error.message, /网络请求失败/);
  assert.match(error.message, /http:\/\/127\.0\.0\.1:8010\/healthz/);
  assert.match(error.message, /ECONNREFUSED/);
  // 传输层错误不带业务语义字段，调用方不该按 code 分流。
  assert.equal('code' in error, false);
});

// -- 9. 请求体身份拦截 ---------------------------------------------------

test('9. 请求体携带 user_id 时拦截为 CepContractError，且一次请求都没发', async () => {
  const { client, fake } = makeHarness();

  const error = await captureError(() =>
    client.resolveContext({ ...RESOLVE_BODY, user_id: 'u-chenxf' } as never),
  );

  assert.ok(error instanceof CepContractError);
  assert.equal(error.name, 'CepContractError');
  assert.equal(fake.calls.length, 0, '拦截必须发生在发请求之前');
  assert.match(error.message, /resolveContext/);
  assert.match(error.message, /user_id/);
  assert.match(error.message, /X-CEP-Principal/);
  assert.match(error.message, /身份只能经请求头/);
});

test('9b. 嵌套在 runtime 里的身份字段同样被递归扫出来', async () => {
  const { client, fake } = makeHarness();

  const error = await captureError(() =>
    client.resolveContext({
      ...RESOLVE_BODY,
      runtime: { user_id: 'u-chenxf' },
    }),
  );

  assert.ok(error instanceof CepContractError);
  assert.equal(fake.calls.length, 0);
  // 错误信息要给出可读的访问路径，否则调用方不知道该改哪一层。
  assert.match(error.message, /runtime\.user_id/);
});

test('9c. 数组与透传位里的身份字段也会被扫出来', async () => {
  const { client, fake } = makeHarness();

  const error = await captureError(() =>
    client.resolveContext({
      ...RESOLVE_BODY,
      model: { env: [{ principal: 'sub:u-chenxf@sf' }] },
    }),
  );

  assert.ok(error instanceof CepContractError);
  assert.equal(fake.calls.length, 0);
  assert.match(error.message, /model\.env\[0\]\.principal/);

  // 工具调用入口有同样的拦截，不能只在 resolve 上做。
  const toolError = await captureError(() =>
    client.invokeTool({
      task: RESOLVE_BODY.task,
      purpose: 'metric_definitions',
      constraints: { scopes: ['metric:read:sc'] },
    }),
  );
  assert.ok(toolError instanceof CepContractError);
  assert.equal(fake.calls.length, 0);
  assert.match(toolError.message, /constraints\.scopes/);
});

// -- 10. 2xx 但响应体不可解析 --------------------------------------------

test('10. 2xx 但响应体不是合法 JSON 时抛 CepContractError', async () => {
  const { client, fake } = makeHarness();
  fake.queue({ status: 200, body: '<html>service worker page</html>' });

  const error = await captureError(() => client.healthz());

  assert.ok(error instanceof CepContractError);
  assert.equal(error.name, 'CepContractError');
  assert.match(error.message, /响应体不是合法 JSON/);
  assert.match(error.message, /HTTP 200/);
  assert.match(error.message, /service worker page/);
  assert.ok(error.cause instanceof SyntaxError, 'cause 应保留 JSON 解析异常');
});

test('10b. 2xx 但响应体为空时抛 CepContractError', async () => {
  const { client, fake } = makeHarness();
  fake.queue({ status: 200, body: '   ' });

  const error = await captureError(() => client.healthz());

  assert.ok(error instanceof CepContractError);
  assert.match(error.message, /响应体为空/);
  assert.match(error.message, /HTTP 200/);
});

// -- 处置动作映射（覆盖全十二码）-----------------------------------------

test('处置动作覆盖 PRD 7.4 全部十二个码', () => {
  // 只覆盖场景解析那三个码时，其余九个码的两个判别都返回 false，
  // 调用方会把「该重新认证」与「该找权限管理员」一视同仁当成未知错误。
  const table: Array<[string, string]> = [
    ['AUTH_INVALID', 'reauthenticate'],
    ['PERMISSION_DENIED', 'request_permission'],
    ['SCENE_AMBIGUOUS', 'clarify_scene'],
    ['SCENE_UNRESOLVED', 'clarify_scene'],
    ['SPEC_VERSION_INVALID', 'fix_config'],
    ['CRITICAL_CONTEXT_MISSING', 'supply_source'],
    ['METRIC_DEFINITION_CONFLICT', 'await_ruling'],
    ['PROVIDER_TIMEOUT', 'retry_later'],
    ['PROVIDER_UNAVAILABLE', 'retry_later'],
    ['BUDGET_EXCEEDED', 'adjust_budget'],
    ['RUNTIME_CONTRACT_MISMATCH', 'fix_runtime'],
    ['UPSTREAM_CONTENT_TAINTED', 'sanitize_source'],
  ];

  for (const [code, expected] of table) {
    const error = new CepApiError({ status: 400, code, message: 'x' });
    assert.equal(error.suggestedAction, expected, '码 ' + code + ' 的处置动作不对');
  }

  // 未登记的码保守归为 unknown，不猜。
  const unknown = new CepApiError({ status: 500, code: 'SOME_NEW_CODE', message: 'x' });
  assert.equal(unknown.suggestedAction, 'unknown');
  assert.equal(unknown.needsUserAction, false);
  assert.equal(unknown.isConfigFault, false);
});

test('两个判别由处置动作派生，与 PRD 处置人口径一致', () => {
  const cases: Array<[string, boolean, boolean]> = [
    // 需要业务人员：重新认证、申请权限、澄清场景、等裁决
    ['AUTH_INVALID', true, false],
    ['PERMISSION_DENIED', true, false],
    ['SCENE_AMBIGUOUS', true, false],
    ['SCENE_UNRESOLVED', true, false],
    ['METRIC_DEFINITION_CONFLICT', true, false],
    // 配置或部署方责任
    ['SPEC_VERSION_INVALID', false, true],
    ['RUNTIME_CONTRACT_MISMATCH', false, true],
    // 两边都不是：补来源、退避重试、调预算、清污
    ['CRITICAL_CONTEXT_MISSING', false, false],
    ['PROVIDER_TIMEOUT', false, false],
    ['PROVIDER_UNAVAILABLE', false, false],
    ['BUDGET_EXCEEDED', false, false],
    ['UPSTREAM_CONTENT_TAINTED', false, false],
  ];

  for (const [code, userAction, configFault] of cases) {
    const error = new CepApiError({ status: 400, code, message: 'x' });
    assert.equal(error.needsUserAction, userAction, '码 ' + code + ' 的 needsUserAction 不对');
    assert.equal(error.isConfigFault, configFault, '码 ' + code + ' 的 isConfigFault 不对');
  }
});

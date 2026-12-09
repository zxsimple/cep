/**
 * CepClient 对真实服务端的集成测试（client/test/integration.test.ts）。
 *
 * 为什么自己起服务：
 *     集成测试要回答的是「客户端能不能按契约调通六个接口」。若假设外部已经启动了
 *     一个 uvicorn，这条用例就变成「本机碰巧有没有在跑服务」的探测，CI 上必然
 *     失败，本地也会因为忘了起服务而误判。因此 before/after 里自己启动并回收一个
 *     真实 uvicorn 子进程（同一份 service/.venv，不走 TestClient、不 mock 传输层）。
 *
 * 端口取舍：
 *     首选 8021（与交付口径一致）。但本机 8021 常被开发期残留进程或别的工具占用，
 *     占用时直接失败会让整条用例与「客户端是否正确」无关。因此 before 先试着独占
 *     8021：能独占就用 8021；不能独占则改用操作系统分配的临时端口，并打印一行
 *     警告说明实际端口。两种情况下测的都是真实 uvicorn，只是监听端口不同。
 *
 * manifest_root 取舍（重要）：
 *     服务端 create_app 只接受函数参数 config_dir / manifest_root，不读任何环境变量，
 *     uvicorn --factory 启动时无法注入临时账本目录。因此本用例会把记录写进仓库的
 *     var/manifests（该目录已在 .gitignore 中），且测试结束不做清理：账本是追加式
 *     审计日志，删掉自己刚写的记录等于伪造审计历史，比留下几行真实记录更糟。
 *     每次运行会新增一到两条记录（一条成功、一条越权拦截），这是可知的副作用。
 *
 * 用例顺序：
 *     这是端到端链路：resolve 产出的 manifest_id 是后续 list/get/runtime-usage 的
 *     输入。node:test 在同一文件内按声明顺序串行执行，因此用模块级变量在用例之间
 *     传递标识；任一前置用例失败时，后续用例会给出「前置未就绪」的明确失败信息，
 *     而不是一个难以定位的 404。
 *
 * 约定：注释与断言信息使用中文（全角标点），标识符使用英文；本仓库禁止反引号，
 * 需要拼接字符串时一律用 + 号。
 */

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { CepClient } from '../src/client.ts';
import type { CepClientOptions } from '../src/client.ts';
import { CepApiError } from '../src/errors.ts';

/** 客户端包根：从本文件位置推导，不写死绝对路径。 */
const CLIENT_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 代码根：客户端与服务端是同级目录（code/client 与 code/service）。 */
const CODE_ROOT = resolve(CLIENT_ROOT, '..');

/** 服务端工作目录：uvicorn 以它为 cwd 才能 import cep 包。 */
const SERVICE_DIR = resolve(CODE_ROOT, 'service');

/**
 * 服务端虚拟环境解释器：禁止使用系统 python3。
 *
 * 用路径推导而不是写死绝对路径：整个 code/ 目录会被整体移动（本轮就从仓库根
 * 搬到了 code/ 下），写死的路径在移动后会让所有集成用例报 ENOENT，
 * 而那看起来像「服务起不来」，实际是「找错了可执行文件」。
 */
const PYTHON_BIN = resolve(SERVICE_DIR, '.venv', 'bin', 'python');

/** 首选监听端口。 */
const PREFERRED_PORT = 8021;

/** 等待服务就绪的总时长上限（毫秒）。 */
const READY_TIMEOUT_MS = 15_000;

/** 就绪轮询间隔（毫秒）。 */
const READY_INTERVAL_MS = 200;

/** SIGTERM 之后等待退出的时长（毫秒），超时改发 SIGKILL。 */
const KILL_TIMEOUT_MS = 5_000;

/** 业务主体：进账本、参与 scope 过滤。 */
const PRINCIPAL = 'sub:u-chenxf@sf';

/** 场景需要的三个能力域：两个 critical 来源加一个 important 来源。 */
const SCOPES = ['metric:read:sc', 'ontology:read:logistics', 'rag:read:kb'];

/** 网关主体：唯一允许回写运行时用量的白名单成员之一。 */
const GATEWAY_PRINCIPAL = 'svc:model-gateway';

/** 与配置里的意图规则、度量目录对得上的任务原文。 */
const TASK = '华南区域转运时效下降，异常率上升';

/** 本文件的客户端基地址，before 里确定（端口可能不是 8021）。 */
let baseUrl = '';

/** 子进程句柄；after 负责回收。 */
let child: ChildProcess | undefined;

/** 子进程是否已经退出，以及退出码（由 exit 事件更新）。 */
let childExited = false;
let childExitCode: number | null = null;

/** spawn 本身失败时的异常（例如解释器路径不存在）。 */
let spawnError: Error | undefined;

/** 子进程输出尾部，用于启动失败与超时时的诊断。 */
let childOutput = '';

/** resolve 产出的账本标识，供后续用例使用。 */
let manifestId = '';

/** resolve 产出的上下文包标识，用于断言两个标识不同。 */
let bundleId = '';

/** 把任意值断言成对象后返回，便于读取响应体里的嵌套结构。 */
function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(
    typeof value === 'object' && value !== null && !Array.isArray(value),
    label + ' 必须是对象，实际值：' + JSON.stringify(value),
  );
  return value as Record<string, unknown>;
}

/** 把任意值断言成数组后返回。 */
function asArray(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), label + ' 必须是数组');
  return value as unknown[];
}

/** 抛出的异常必须是 Error 实例，并把它交给调用方做类型断言。 */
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

/** 睡眠指定毫秒，用于就绪轮询。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 子进程输出的诊断片段：截断尾部，避免把整段启动日志塞进断言信息。 */
function outputSnippet(): string {
  const text = childOutput.trim();
  const tail = text.length <= 1500 ? text : text.slice(text.length - 1500);
  return '。子进程输出片段：' + (tail === '' ? '（无输出）' : '\n' + tail);
}

/** 尝试独占某个端口：能 listen 就立即释放并返回 true。 */
function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => {
      resolve(false);
    });
    server.once('listening', () => {
      server.close(() => {
        resolve(true);
      });
    });
    server.listen(port, '127.0.0.1');
  });
}

/** 让操作系统分配一个空闲端口，再把它释放出来给 uvicorn 用。 */
function freeEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', (error) => {
      reject(error);
    });
    server.once('listening', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('无法读取操作系统分配的端口'));
        return;
      }
      const port = address.port;
      server.close(() => {
        resolve(port);
      });
    });
    server.listen(0, '127.0.0.1');
  });
}

/** 确定本次监听端口：首选 8021，被占用时退回临时端口并打印警告。 */
async function resolvePort(): Promise<number> {
  if (await canListen(PREFERRED_PORT)) {
    return PREFERRED_PORT;
  }
  const fallback = await freeEphemeralPort();
  console.warn(
    '[integration] 端口 ' +
      String(PREFERRED_PORT) +
      ' 已被占用（可能有残留服务或别的工具监听），改用临时端口 ' +
      String(fallback),
  );
  return fallback;
}

/** 探测一次 /healthz：就绪返回 true，其余情况（含连接失败）返回 false。 */
async function probeHealthz(): Promise<boolean> {
  try {
    const response = await fetch(baseUrl + '/healthz', {
      signal: AbortSignal.timeout(2000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** 等待子进程退出，返回是否在超时前退出。 */
function waitForExit(timeoutMs: number): Promise<boolean> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const tick = (): void => {
      if (childExited) {
        resolve(true);
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        resolve(false);
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

/** 启动 uvicorn 子进程并等到 /healthz 可用。 */
async function startServer(): Promise<void> {
  const port = await resolvePort();
  baseUrl = 'http://127.0.0.1:' + String(port);

  const spawned = spawn(
    PYTHON_BIN,
    [
      '-m',
      'uvicorn',
      'cep.api.app:create_app',
      '--factory',
      '--port',
      String(port),
      '--host',
      '127.0.0.1',
    ],
    { cwd: SERVICE_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child = spawned;

  const append = (chunk: string): void => {
    // 只保留尾部：启动失败时需要的是最后几十行，而不是整份访问日志。
    childOutput = (childOutput + chunk).slice(-8000);
  };
  // 必须持续读取两个管道：不读会让子进程写满管道缓冲区后卡死。
  if (spawned.stdout !== null) {
    spawned.stdout.setEncoding('utf8');
    spawned.stdout.on('data', append);
  }
  if (spawned.stderr !== null) {
    spawned.stderr.setEncoding('utf8');
    spawned.stderr.on('data', append);
  }
  spawned.on('exit', (code) => {
    childExited = true;
    childExitCode = code;
  });
  spawned.on('error', (error) => {
    spawnError = error;
  });

  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (spawnError !== undefined) {
      assert.fail(
        '启动 uvicorn 子进程失败：' + spawnError.message + outputSnippet(),
      );
    }
    if (childExited) {
      assert.fail(
        'uvicorn 子进程在就绪前退出（exit code ' +
          String(childExitCode) +
          '），说明服务端装配失败或端口被抢' +
          outputSnippet(),
      );
    }
    if (await probeHealthz()) {
      return;
    }
    await sleep(READY_INTERVAL_MS);
  }

  assert.fail(
    '等待 GET ' +
      baseUrl +
      '/healthz 超过 ' +
      String(READY_TIMEOUT_MS) +
      ' 毫秒仍未就绪' +
      outputSnippet(),
  );
}

/** 回收子进程：先 SIGTERM，超时再 SIGKILL。 */
async function stopServer(): Promise<void> {
  const target = child;
  child = undefined;
  // spawn 失败（例如解释器路径不存在）时根本没有进程可杀，也没有 exit 事件，
  // 若不在这里提前返回，两个 waitForExit 会白等 10 秒并掩盖真正的启动错误。
  if (
    target === undefined ||
    childExited ||
    spawnError !== undefined ||
    target.pid === undefined
  ) {
    return;
  }

  target.kill('SIGTERM');
  if (await waitForExit(KILL_TIMEOUT_MS)) {
    return;
  }

  target.kill('SIGKILL');
  if (await waitForExit(KILL_TIMEOUT_MS)) {
    return;
  }

  // 走到这里说明进程杀不掉：必须让测试失败，否则下一次运行会撞端口并掩盖真因。
  assert.fail(
    'uvicorn 子进程（pid ' +
      String(target.pid) +
      '）在 SIGKILL 之后仍未退出，请手工清理',
  );
}

/** 造一个客户端；不传覆盖项时使用业务主体与三个能力域。 */
function makeClient(overrides: Partial<CepClientOptions> = {}): CepClient {
  assert.notEqual(
    baseUrl,
    '',
    '服务端基地址还没确定：before 钩子必须先成功启动服务',
  );
  return new CepClient({
    baseUrl,
    principal: PRINCIPAL,
    scopes: SCOPES,
    ...overrides,
  });
}

/** 取前置用例产出的账本标识；没拿到时给出明确失败信息。 */
function requireManifestId(): string {
  assert.notEqual(
    manifestId,
    '',
    '前置用例没有拿到 manifest_id：请先让 resolveContext 用例通过',
  );
  return manifestId;
}

// -- 子进程生命周期 ------------------------------------------------------

before(async () => {
  await startServer();
});

after(async () => {
  await stopServer();
});

// -- 1. 健康检查 ---------------------------------------------------------

test('集成 1：healthz 返回装配快照（无需身份）', async () => {
  // 显式不带身份：健康检查是公开接口，客户端不该因为它没配 principal 而失败。
  const health = await makeClient({
    principal: undefined,
    scopes: undefined,
  }).healthz();

  assert.equal(health.status, 'ok');
  assert.ok(
    health.profiles.includes('timeliness-analysis'),
    'profiles 必须包含 timeliness-analysis，实际值：' +
      JSON.stringify(health.profiles),
  );
  assert.equal(health.specs_loaded >= 1, true);
  for (const providerId of ['metric_platform', 'ontology', 'rag']) {
    assert.ok(
      health.providers.includes(providerId),
      'providers 必须包含 ' + providerId + '，实际值：' +
        JSON.stringify(health.providers),
    );
  }
});

// -- 2. 上下文解析 -------------------------------------------------------

test('集成 2：resolveContext 组装上下文并落一条账本记录', async () => {
  const body = await makeClient().resolveContext({
    agent_id: 'timeliness_agent',
    task: TASK,
    session_id: 'session-it-001',
    scene_hint: 'timeliness-analysis',
  });

  // 两个标识都必须由服务端分配且非空，客户端后续全靠它们回查审计。
  assert.equal(typeof body.manifest_id, 'string');
  assert.equal(typeof body.bundle_id, 'string');
  assert.notEqual(body.manifest_id, '');
  assert.notEqual(body.bundle_id, '');
  assert.notEqual(body.manifest_id, body.bundle_id);
  assert.equal(body.manifest_id.startsWith('manifest_'), true);
  assert.equal(body.bundle_id.startsWith('bundle_'), true);

  const resolution = asRecord(body.resolution, 'resolution');
  assert.equal(resolution['resolved_profile'], 'timeliness-analysis');
  assert.equal(resolution['spec_version'], '1.0.0');

  const bundle = asRecord(body.bundle, 'bundle');
  const context = asRecord(bundle['context'], 'bundle.context');

  // 能力供给模式：turn 只放任务上下文，业务知识一律不预取。
  const turn = asArray(context['turn'], 'bundle.context.turn');
  assert.equal(turn.length, 1, 'turn 只应有 task_context 一段');
  assert.equal(
    asRecord(turn[0], 'bundle.context.turn[0]')['section'],
    'task_context',
  );

  const toolNames = asArray(context['tools'], 'bundle.context.tools').map(
    (item) => asRecord(item, 'bundle.context.tools 元素')['name'],
  );
  assert.ok(
    toolNames.includes('query_metric'),
    'tools 必须包含 query_metric，实际值：' + JSON.stringify(toolNames),
  );

  manifestId = body.manifest_id;
  bundleId = body.bundle_id;
});

// -- 3. 账本列表 ---------------------------------------------------------

test('集成 3：listManifests 能检索到刚落的记录', async () => {
  const list = await makeClient().listManifests({ limit: 5 });

  assert.equal(list.total >= 1, true, '解析成功后账本至少有一条记录');
  assert.equal(list.total, list.items.length);
  const ids = list.items.map((item) => item.manifest_id);
  assert.ok(
    ids.includes(requireManifestId()),
    '列表必须包含刚落的 manifest_id，实际值：' + JSON.stringify(ids),
  );
  const newest = list.items[0];
  assert.equal(newest.profile, 'timeliness-analysis');
  assert.equal(newest.spec_version, '1.0.0');
  assert.equal(newest.outcome, 'success');
  assert.equal(typeof newest.ts, 'string');
});

// -- 4. 账本详情 ---------------------------------------------------------

test('集成 4：getManifest 读到 success 记录与预算声明', async () => {
  const record = await makeClient().getManifest(requireManifestId());

  assert.equal(record['manifest_id'], requireManifestId());
  assert.equal(record['bundle_id'], bundleId);
  assert.equal(record['outcome'], 'success');
  assert.equal(record['principal_ref'], PRINCIPAL);
  assert.equal(record['profile'], 'timeliness-analysis');
  // Engine 不自算 token：落盘时用量为空，只能由网关事后回写。
  assert.equal(record['runtime_usage'], null);

  const budget = asRecord(record['budget_declared'], 'budget_declared');
  assert.equal(typeof budget['max_input'], 'number');
  assert.equal(typeof budget['output_reserve'], 'number');
  assert.equal(
    (budget['max_input'] as number) > (budget['output_reserve'] as number),
    true,
    'max_input 必须大于 output_reserve',
  );
  assert.equal(Array.isArray(budget['degrade_order']), true);
});

// -- 5. 运行时用量回写 ---------------------------------------------------

test('集成 5：网关主体回写实测用量，业务主体写不进去', async () => {
  const usage = {
    input_tokens: 1234,
    source: 'model_gateway',
    measured_by: 'node-test',
  };

  // CepClient 的主体是构造时固定的，回写必须换一个网关身份的实例。
  const gateway = makeClient({ principal: GATEWAY_PRINCIPAL, scopes: [] });
  const written = await gateway.attachRuntimeUsage(requireManifestId(), usage);

  assert.equal(written['manifest_id'], requireManifestId());
  assert.equal(written['appended'], true);
  const echoed = asRecord(written['runtime_usage'], 'runtime_usage');
  assert.equal(echoed['input_tokens'], 1234);
  assert.equal(echoed['source'], 'model_gateway');
  assert.equal(echoed['measured_by'], 'node-test');

  // 普通业务主体不在白名单，必须被 403 拒绝且不改变已写入的用量。
  const blocked = await captureError(() =>
    makeClient().attachRuntimeUsage(requireManifestId(), {
      input_tokens: 999,
      source: 'model_gateway',
      measured_by: 'node-test',
    }),
  );
  assert.ok(blocked instanceof CepApiError);
  assert.equal(blocked.code, 'PERMISSION_DENIED');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.retryable, false);
  assert.equal(blocked.allowContinue, false);
  assert.equal(blocked.details['principal'], PRINCIPAL);

  // 回写是追加事件，读取时由服务端合并成视图。
  const record = await makeClient().getManifest(requireManifestId());
  const merged = asRecord(record['runtime_usage'], 'runtime_usage');
  assert.equal(merged['input_tokens'], 1234);
  assert.equal(merged['source'], 'model_gateway');
});

// -- 6. 工具调用 ---------------------------------------------------------

test('集成 6：invokeTool 按用途取回自带出处的证据', async () => {
  const result = await makeClient().invokeTool({
    task: TASK,
    purpose: 'metric_definitions',
    constraints: { measure: '转运时效', definition_version: 'v2.3' },
  });

  assert.equal(result.provider_id, 'metric_platform');
  assert.equal(result.purpose, 'metric_definitions');
  assert.equal(result.filtered_out, 0);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.fragments.length > 0, true, '口径查询必须返回证据');

  for (const fragment of result.fragments) {
    const item = asRecord(fragment, 'fragment');
    const sourceUri = item['source_uri'];
    assert.equal(
      typeof sourceUri,
      'string',
      '每条证据必须自带 source_uri，否则结论无法溯源',
    );
    assert.equal(
      (sourceUri as string).startsWith('metric://'),
      true,
      '指标证据的来源应是 metric:// 协议，实际值：' + String(sourceUri),
    );
    assert.equal(item['provider_id'], 'metric_platform');
    assert.equal(item['version'], 'v2.3');
    // 夹具来源可信，taint 必须为 false；为 true 时内容只能当证据分析。
    assert.equal(item['taint'], false);
    assert.equal(typeof item['content'], 'string');
    assert.equal((item['content'] as string).length > 0, true);
  }
});

// -- 7. 负向：缺身份 -----------------------------------------------------

test('集成 7：不配 principal 调 resolveContext 得到 401 AUTH_INVALID', async () => {
  const error = await captureError(() =>
    makeClient({ principal: undefined }).resolveContext({
      agent_id: 'timeliness_agent',
      task: TASK,
      session_id: 'session-it-002',
      scene_hint: 'timeliness-analysis',
    }),
  );

  assert.ok(error instanceof CepApiError);
  assert.equal(error.code, 'AUTH_INVALID');
  assert.equal(error.status, 401);
  assert.equal(error.retryable, true);
  assert.equal(error.allowContinue, false);
  // 重新认证是业务人员能自己完成的一步，所以归入 needsUserAction；
  // 它不是配置故障，配置者那边没有可修的东西。
  assert.equal(error.suggestedAction, 'reauthenticate');
  assert.equal(error.needsUserAction, true);
  assert.equal(error.isConfigFault, false);
  assert.equal(error.details['header'], 'X-CEP-Principal');
  assert.match(error.message, /X-CEP-Principal/);
});

// -- 8. 负向：无能力域 ---------------------------------------------------

test('集成 8：有主体但 scopes 为空时得到 PERMISSION_DENIED', async () => {
  const error = await captureError(() =>
    makeClient({ scopes: [] }).resolveContext({
      agent_id: 'timeliness_agent',
      task: TASK,
      session_id: 'session-it-003',
      scene_hint: 'timeliness-analysis',
    }),
  );

  assert.ok(error instanceof CepApiError);
  // 零能力域是平台级准入被拒，不是关键来源缺失：客户端据此引导去找权限管理员，
  // 而不是把问题报成「数据取不到」让数据源负责人白查一遍。
  assert.equal(error.code, 'PERMISSION_DENIED');
  assert.equal(error.status, 403);
  // 权限不足不是重试能解决的（retryable 为 false）：得等权限变更或换主体。
  // 但它确实是业务人员能推进的一步——去找权限管理员，所以 needsUserAction 为真。
  assert.equal(error.retryable, false);
  assert.equal(error.allowContinue, false);
  assert.equal(error.suggestedAction, 'request_permission');
  assert.equal(error.needsUserAction, true);
  assert.equal(error.isConfigFault, false);

  const dropped = asArray(error.details['dropped'], 'details.dropped');
  const providers = dropped
    .map((item) => String(asRecord(item, 'details.dropped 元素')['provider']))
    .sort();
  assert.deepEqual(providers, ['metric_platform', 'ontology', 'rag']);
  // 消息由路由层按「哪个来源为什么被剔除」生成，断言关键片段而不是整句，
  // 这样文案小改不会误报，但换成另一类错误的说明仍然会被抓到。
  assert.match(error.message, /平台级准入被拒/);
  // 明确说明「取不到任何来源，也就无法判断受限内容是否存在」——
  // 缺权限时不泄漏受限内容的存在性，这是安全底线。
  assert.match(error.message, /无法判断受限内容是否存在/);
  assert.match(error.message, /scope_denied/);
});

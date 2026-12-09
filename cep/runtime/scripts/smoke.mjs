// CEP 参考 Agent Runtime 的真内核冒烟（W5 评审 S1）。
//
// 为什么需要它：runtime-check 只在 dump-config 的装配树里 grep 两行插件名。
// 那两行是静态配置，哪怕 apply 阶段抛错、哪怕 JSON-RPC 服务起不来，grep 照样命中。
// 本脚本换一条断言路径：真的把 profile 当进程拉起来，真的走一遍 NDJSON 上的
// initialize 握手，真的等内核回 serverInfo。装配错了、路由不对、传输断了，
// 都会在这里变成非零退出码。
//
// 只测「能起来、能握手、能关闭」，不测业务：真实对话要模型凭据且慢，不属于冒烟的职责。
//
// 握手契约以 @deepseek-ai/dsh-sdk-jsonrpc-server 的 InitializeParams 为准
// （见该包 src/types.ts 与 src/server.ts 的 initialize 实现）：
//   - 帧格式：单行一个 JSON 对象，jsonrpc 为 2.0，请求带 id 与 method 与 params；
//     响应只有 id 与 result 或 error；无 id 的是通知，客户端可忽略。
//   - initialize 的 params 键名：cwd、provider、model 三个键。
//     缺 provider 或 model 时服务端读到 undefined，会回 -32603，
//     文案是 no adapter registered for provider undefined。
//   - 成功返回 { serverInfo: { name, version } }，name 固定为 deepseek-harness-sdk-runtime。
//   - shutdown 的 params 为 undefined：直接不带 params 发，返回空对象后进程自行以 0 退出。
//
// 环境变量（缺 DSH_NODE_EXECUTABLE 或 DSH_INSTALL_DIR 直接报错，不猜路径）：
//   DSH_HOME              隔离 home，缺省为本仓库的 .cep-runtime
//   DSH_NODE_EXECUTABLE   DSH 的 Electron 可执行文件
//   DSH_INSTALL_DIR       DSH 包根目录（需含 lib/bin.js）

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

// 握手路由。这两个值来自 W5 实测：provider 用 deepseek-official 时服务端会挂
// DeepSeek 适配器兜底，换任何别的 provider 都会因无适配器而失败，所以不能随便改。
//
// 本脚本能断言到的边界，必须说清楚，免得后人以为它管得比实际多：
//   - provider 会被真校验：适配器不存在即回 -32603，冒烟确实能抓到（已用反证验证）。
//   - model 不会被校验：适配器的 modelInfo 对目录里没有的型号会就地合成一份元数据
//     （provider 与 id 与 name 都取传入字符串，上下文窗口用缺省值），
//     所以随便传一个不存在的型号，initialize 照样成功。实测 model 写成 no-such-model
//     仍然是 ok 2/3 与 exit 0。型号写错要到第一次真实调用才炸，那需要模型凭据，
//     不属于冒烟的职责。因此不要把这个常量当成「型号正确性」的守卫。
const PROVIDER = 'deepseek-official';
const MODEL = 'deepseek-flash';

const PROFILE = 'cep-runtime';
// 握手超时。内核要等插件树完成全部加载任务才应答，冷启动含 MCP 发现，留足余量。
const TIMEOUT_MS = 30000;
// 关闭阶段：先等进程自己退（shutdown 会 dispose 根上下文并以 0 退出），再降级发信号。
const EXIT_GRACE_MS = 10000;
const TERM_GRACE_MS = 3000;
const STDERR_TAIL_CHARS = 4000;

// cep-context 挂载结论的两种落点。插件在挂载结束时会往 stderr 打其中一条：
// 正常装配是「已按 Profile 挂载」，拿不到 Profile 时是「按 failOpen 降级继续」。
// 为什么必须断言它：DSH 内核会吞掉插件 apply 的异常，装配树照样能起来、握手照样
// 成功——「握手通过」并不能证明 cep-context 真的装上了。这条断言把「插件跑过」
// 与「内核能握手」分开，避免插件坏了而冒烟仍是绿。
const MOUNT_MARKERS = ['已按 Profile 挂载', '按 failOpen 降级继续'];

// 等标记出现的最长时间与轮询间隔：stderr 是流式的，握手应答与那行日志的先后
// 顺序没有保证，因此要给它一点时间落下来。
const MARKER_TIMEOUT_MS = 3000;
const MARKER_POLL_MS = 100;

async function waitForMountMarker() {
  const deadline = Date.now() + MARKER_TIMEOUT_MS;
  for (;;) {
    const text = stderrText();
    for (const marker of MOUNT_MARKERS) {
      if (text.includes(marker)) return marker;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, MARKER_POLL_MS));
  }
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_DSH_HOME = path.join(REPO_ROOT, '.cep-runtime');

const DSH_HOME = process.env.DSH_HOME ?? DEFAULT_DSH_HOME;
const NODE_EXECUTABLE = process.env.DSH_NODE_EXECUTABLE;
const INSTALL_DIR = process.env.DSH_INSTALL_DIR;

// DSH 安装目录常常位于 app.asar 内。普通 Node 的 fs 看不进 asar，只有 Electron
// 的 Node 模式能穿透，所以 asar 路径不做 existsSync 预检，交给子进程自己报错。
function isInsideAsar(target) {
  return target.split(path.sep).includes('app.asar');
}

// 环境缺失一律在起进程之前拦下：脚本不猜宿主安装位置，猜出来的绿是假绿。
function requireEnv() {
  const missing = [];
  if (!NODE_EXECUTABLE) missing.push('DSH_NODE_EXECUTABLE');
  if (!INSTALL_DIR) missing.push('DSH_INSTALL_DIR');
  if (missing.length === 0) return null;

  const lines = [];
  lines.push('错误：缺少必需环境变量 ' + missing.join('、') + '。');
  lines.push('请先导出（路径按本机实际安装位置调整）：');
  if (!NODE_EXECUTABLE) {
    lines.push('  export DSH_NODE_EXECUTABLE=/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek\\ Harness');
  }
  if (!INSTALL_DIR) {
    lines.push('  export DSH_INSTALL_DIR=/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh');
  }
  lines.push('说明：DSH_HOME 已有缺省值 ' + DEFAULT_DSH_HOME + '，可用同名变量覆盖。');
  return lines.join('\n');
}

// 子进程诊断全量攒起来：成功时不用，失败时只回尾部若干字符，避免刷屏。
const stderrChunks = [];
function stderrText() {
  return stderrChunks.join('');
}
function stderrTail(limit) {
  const all = stderrText();
  return all.length <= limit ? all : all.slice(all.length - limit);
}

// 每个请求按 id 挂一个待决项；超时与进程退出都要能把等待方叫醒，不能留悬挂的 Promise。
const pending = new Map();
let notifications = 0;
// 收到的合法帧总数。用来区分「握手中途出错」与「profile 根本没起来」：
// 后者一个帧都不会有，问题在装配或启动阶段，不该被误读成协议不兼容。
let framesReceived = 0;
let childExit = null;
let child = null;
let tempCwd = null;

function settlePending(error) {
  for (const entry of pending.values()) entry.reject(error);
  pending.clear();
}

function waitForResponse(id) {
  return new Promise((resolve, reject) => {
    // 进程已经退了就没必要再等满超时：直接把失败原因交出来。
    if (childExit !== null) {
      reject(new Error('子进程已退出 code=' + childExit.code + ' signal=' + childExit.signal + '，无法等待 id=' + id + ' 的响应'));
      return;
    }
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('等待 id=' + id + ' 的响应超时（' + TIMEOUT_MS + ' 毫秒）'));
    }, TIMEOUT_MS);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      },
    });
  });
}

function writeFrame(frame) {
  if (!child || !child.stdin.writable) {
    throw new Error('stdin 不可写，子进程可能已退出');
  }
  if (childExit !== null) {
    throw new Error('子进程已退出 code=' + childExit.code + ' signal=' + childExit.signal + '，无法写入帧');
  }
  child.stdin.write(JSON.stringify(frame) + '\n');
}

// 一行一帧。坏行按传输层约定忽略（服务端同样忽略），但计入诊断计数。
function handleLine(line) {
  const text = line.trim();
  if (text.length === 0) return;
  let frame;
  try {
    frame = JSON.parse(text);
  } catch {
    return;
  }
  const hasId = frame !== null && typeof frame === 'object' && frame.id !== undefined && frame.id !== null;
  const hasMethod = frame !== null && typeof frame === 'object' && typeof frame.method === 'string';
  framesReceived += 1;
  // 无 id 有 method 的是服务端通知（例如 session.event）。冒烟不发提示词，正常不会出现。
  if (!hasId) {
    if (hasMethod) notifications += 1;
    return;
  }
  if (hasMethod) return; // 服务端发起的请求：冒烟不声明 approvalRequests 与 userQuestions，不该来。
  const entry = pending.get(frame.id);
  if (!entry) return;
  if (frame.error !== undefined && frame.error !== null) {
    const code = frame.error.code === undefined ? '未给出' : String(frame.error.code);
    const message = frame.error.message === undefined ? '未给出' : String(frame.error.message);
    const data = frame.error.data === undefined ? '' : ' data=' + JSON.stringify(frame.error.data);
    entry.reject(new Error('内核返回 JSON-RPC 错误 code=' + code + ' message=' + message + data));
    return;
  }
  entry.resolve(frame.result);
}

function spawnProfile() {
  const binPath = path.join(INSTALL_DIR, 'lib', 'bin.js');
  if (!isInsideAsar(binPath) && !existsSync(binPath)) {
    throw new Error('未找到 DSH 入口文件 ' + binPath + '，请检查 DSH_INSTALL_DIR 是否指向含 lib/bin.js 的包根目录');
  }

  child = spawn(NODE_EXECUTABLE, [binPath, '--profile', PROFILE], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      // Electron 必须处于纯 Node 模式才会按 CLI 加载。
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrChunks.push(chunk);
  });

  child.stdin.on('error', () => {
    // 进程已退出时写入 stdin 会带 EPIPE，由退出路径统一报错，这里不重复抛。
  });

  child.on('error', (error) => {
    childExit = { code: null, signal: null, error: error.message };
    settlePending(new Error('子进程启动失败：' + error.message));
  });

  child.on('exit', (code, signal) => {
    childExit = { code, signal };
    settlePending(new Error('子进程提前退出 code=' + code + ' signal=' + signal + '，握手未完成'));
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', handleLine);

  if (child.pid === undefined) {
    throw new Error('子进程未拿到 pid，spawn 失败');
  }
  return child.pid;
}

// 等进程退出，带两级降级：先等自然退出，再 SIGTERM，最后 SIGKILL。
async function stopChild() {
  if (!child || childExit !== null) return childExit;

  const waitExit = (ms) => new Promise((resolve) => {
    if (childExit !== null) {
      resolve(childExit);
      return;
    }
    const timer = setTimeout(() => resolve(null), ms);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });

  let result = await waitExit(EXIT_GRACE_MS);
  if (result === null) {
    child.kill('SIGTERM');
    result = await waitExit(TERM_GRACE_MS);
  }
  if (result === null) {
    child.kill('SIGKILL');
    result = await waitExit(TERM_GRACE_MS);
  }
  return result;
}

async function cleanup() {
  await stopChild();
  if (tempCwd !== null) {
    await rm(tempCwd, { recursive: true, force: true }).catch(() => {});
    tempCwd = null;
  }
}

function reportFailure(step, error) {
  process.stderr.write('\n[smoke] ✗ 失败于步骤：' + step + '\n');
  process.stderr.write('[smoke] 原因：' + error.message + '\n');
  if (childExit !== null && childExit.code !== null) {
    process.stderr.write('[smoke] 子进程退出：code=' + childExit.code + ' signal=' + childExit.signal + '\n');
  }
  // 一个帧都没收到，说明问题在 profile 装配或启动阶段，而不是握手参数或协议。
  if (framesReceived === 0) {
    process.stderr.write('[smoke] 提示：子进程未产出任何 JSON-RPC 帧，问题多半在 profile 装配或启动阶段（例如 profile 未安装、安装路径不对），而不是 initialize 的参数键名。\n');
  }
  process.stderr.write('[smoke] 服务端诊断（stderr 尾部 ' + STDERR_TAIL_CHARS + ' 字符，通知帧 ' + notifications + ' 个）：\n');
  const tail = stderrTail(STDERR_TAIL_CHARS);
  process.stderr.write(tail.length === 0 ? '（stderr 为空）\n' : tail + (tail.endsWith('\n') ? '' : '\n'));
}

async function main() {
  const envError = requireEnv();
  if (envError !== null) {
    process.stderr.write(envError + '\n');
    process.exitCode = 1;
    return;
  }

  process.stdout.write('[smoke] CEP 参考 Agent Runtime 真内核冒烟\n');
  process.stdout.write('[smoke] profile=' + PROFILE + ' provider=' + PROVIDER + ' model=' + MODEL + '\n');
  process.stdout.write('[smoke] DSH_HOME=' + DSH_HOME + '\n');
  // 在 DSH 会话里直接跑本脚本会继承宿主导出的 DSH_HOME（通常就是真实的 ~/.dsh）。
  // 不拦，但要明确提醒：make runtime-smoke 会强制钉到隔离 home。
  if (path.resolve(DSH_HOME) !== DEFAULT_DSH_HOME) {
    process.stderr.write('[smoke] 注意：当前 DSH_HOME 不是缺省隔离 home ' + DEFAULT_DSH_HOME + '。\n');
    process.stderr.write('[smoke] 注意：make runtime-smoke 会强制 DSH_HOME 指向该隔离 home，避免污染真实 home。\n');
  }

  // 临时工作目录：initialize 的 cwd 必须是真实目录，但冒烟不该往仓库里落任何东西。
  try {
    tempCwd = await mkdtemp(path.join(os.tmpdir(), 'cep-runtime-smoke-'));
  } catch (error) {
    reportFailure('准备临时工作目录', error);
    process.exitCode = 1;
    return;
  }

  let step = '启动子进程';
  try {
    const pid = spawnProfile();
    process.stdout.write('[smoke] ok 1/4 启动子进程  pid=' + pid + '\n');

    step = '初始化握手';
    const initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { cwd: tempCwd, provider: PROVIDER, model: MODEL },
    };
    const answer = waitForResponse(1);
    writeFrame(initialize);
    const result = await answer;

    // 握手成功的判据是内核回的 serverInfo，不是「进程还活着」。
    if (result === null || typeof result !== 'object' || !result.serverInfo) {
      throw new Error('initialize 的 result 缺少 serverInfo 字段，实际收到 ' + JSON.stringify(result));
    }
    const info = result.serverInfo;
    process.stdout.write(
      '[smoke] ok 2/4 初始化握手  serverInfo.name=' + String(info.name)
      + ' serverInfo.version=' + String(info.version) + '\n',
    );

    step = '确认 cep-context 完成挂载';
    const marker = await waitForMountMarker();
    if (marker === null) {
      throw new Error(
        'cep-context 未完成挂载：' + MARKER_TIMEOUT_MS + ' 毫秒内 stderr 里没有出现 '
        + MOUNT_MARKERS.join(' 或 ') + '。插件可能加载失败（内核会吞掉 apply 的异常），'
        + '请按 stderr 尾部定位。'
      );
    }
    process.stdout.write('[smoke] ok 3/4 cep-context 已挂载（标记：' + marker + '）\n');

    step = '优雅关闭';
    const closing = waitForResponse(2);
    // shutdown 的 params 为 undefined，契约上不带 params 成员。
    writeFrame({ jsonrpc: '2.0', id: 2, method: 'shutdown' });
    await closing;
    const stopped = await stopChild();
    if (stopped === null) {
      throw new Error('shutdown 已应答但进程在 ' + EXIT_GRACE_MS + ' 毫秒与降级信号之后仍未退出');
    }
    if (stopped.code !== 0) {
      throw new Error('shutdown 后进程退出码为 ' + stopped.code + '（signal=' + stopped.signal + '），按契约应为 0');
    }
    process.stdout.write('[smoke] ok 4/4 优雅关闭  exitCode=' + stopped.code + '\n');
  } catch (error) {
    reportFailure(step, error);
    await cleanup();
    process.exitCode = 1;
    return;
  }

  await cleanup();
  process.stdout.write('[smoke] 通过：真内核接受本次装配，cep-context 完成挂载，握手与关闭正常。\n');
}

await main();

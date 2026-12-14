/**
 * 通道执行器的验收测试（直接测 sdk-ts）。
 *
 * 【为什么这些用例搬到了 SDK 这一侧】
 * 改造后 mcp / cli 两条通道的协议与执行逻辑归 sdk-ts：握手、tools/list、连接复用、
 * 崩溃重拉、参数模板展开、超时掐进程、错误包装，全在那里。继续对着 runtime 的
 * 门面断言，只能证明「门面把参数透传下去了」，证明不了协议本身还对。
 *
 * 【用例编号保留了改造前的序号】
 * 序号是排障时的检索键（日志、提交记录、评审意见里都按它引用）。拆分只换文件，
 * 不换编号，因此「用例 14 说的是缺必填参数」这条经验继续有效。
 *
 * 【为什么用替身而不是真 mcp-server】
 * 真 mcp-server 会转手去调 CEP，单元测试就变成了集成测试。这里用两个零依赖替身
 * （fake-mcp-server 与 echo-cli），让协议、复用、崩溃恢复、参数拼接都能在无网络下
 * 确定性断言。真实联调另有一组证据，两者互补。
 *
 * 运行：node --test test/channels-sdk.test.mjs
 *
 * 约定：本文件不使用反引号与模板字符串；注释与断言说明使用中文全角标点。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CliConfigError,
  CliExecutionError,
  CliOutputError,
  McpConfigError,
  McpToolError,
  McpTransportError,
  activeConnectionCount,
  createCliChannel,
  createMcpChannel,
  expandArgsTemplate,
  expandTemplate,
  filterArguments,
  mergeToolArguments,
  parseEvidenceText,
  shutdownAll,
  stripFrontmatter
} from '../../../sdk/cep-sdk-ts/index.js'

/** 仓库根目录（本文件位于 runtime/test 下）。 */
// 目录改成 runtime/dsh 之后多了一层：测试文件在 runtime/dsh/test，仓库根要退四级。
const REPO_ROOT = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))))

/** 测试替身：相对仓库根的路径，用来证明锚定按 pathRoots 推导而不写死绝对路径。 */
const FAKE_MCP = 'runtime/dsh/test/fixtures/fake-mcp-server.mjs'
const ECHO_CLI = 'runtime/dsh/test/fixtures/echo-cli.mjs'

/** 锚点：Profile 里 root_hint 写 cep，解析到仓库根。 */
const PATH_ROOTS = Object.freeze({ cep: REPO_ROOT, cep_code: REPO_ROOT })

/** 每用例一个状态目录，用来记录 spawn 次数。 */
let stateDir = null

/**
 * 造一个 mcp 通道的接入描述（每个用例用独立 stateDir，避免复用串味）。
 * @param {object} [extra] 覆盖字段。
 * @returns {object} channel_config。
 */
function mcpConfig(extra) {
  return {
    transport: 'stdio',
    command: 'node',
    args: [FAKE_MCP],
    root_hint: 'cep',
    env: { FAKE_MCP_STATE_DIR: stateDir },
    ...(extra === undefined ? {} : extra)
  }
}

/**
 * 造一个 mcp 通道实例。
 * @param {object} [options] channelConfig、timeoutMs 等覆盖项。
 * @returns {object} 通道实例。
 */
function mcpChannel(options) {
  const settings = options === undefined ? {} : options
  return createMcpChannel({
    channelConfig: settings.channelConfig === undefined ? mcpConfig() : settings.channelConfig,
    pathRoots: PATH_ROOTS,
    cwd: REPO_ROOT,
    timeoutMs: settings.timeoutMs === undefined ? 5000 : settings.timeoutMs,
    logger: null
  })
}

/**
 * 造一个 cli 通道实例。
 * @param {object} channelConfig 接入描述。
 * @param {object} [extra] timeoutMs 等覆盖项。
 * @returns {object} 通道实例。
 */
function cliChannel(channelConfig, extra) {
  const settings = extra === undefined ? {} : extra
  return createCliChannel({
    channelConfig,
    pathRoots: PATH_ROOTS,
    cwd: REPO_ROOT,
    timeoutMs: settings.timeoutMs === undefined ? 5000 : settings.timeoutMs,
    logger: null
  })
}

/**
 * 读 spawn 日志的行数（没起过进程时为 0）。
 * @returns {number} spawn 次数。
 */
function spawnCount() {
  try {
    const text = readFileSync(join(stateDir, 'spawn.log'), 'utf8')
    return text.split('\n').filter((line) => line.trim() !== '').length
  } catch {
    return 0
  }
}

beforeEach(async () => {
  // 每个用例前清空连接注册表并换状态目录：spawn 计数与连接复用断言才能隔离。
  await shutdownAll()
  if (stateDir !== null) rmSync(stateDir, { recursive: true, force: true })
  stateDir = mkdtempSync(join(tmpdir(), 'cep-channels-state-'))
})

after(async () => {
  await shutdownAll()
  if (stateDir !== null) rmSync(stateDir, { recursive: true, force: true })
  stateDir = null
})

test('2. MCP 通道能 tools/list 并匹配工具名；名字对不上时给出可用清单', async () => {
  const channel = mcpChannel()
  try {
    await assert.rejects(
      () => channel.invoke('query_dimension', { measure: '转运时效' }),
      (error) => {
        assert.ok(error instanceof McpToolError)
        assert.ok(error.message.includes('query_metric'), '必须回显可用工具名')
        assert.ok(error.message.includes('search_kb'), '必须回显可用工具名')
        return true
      }
    )

    const ok = await channel.invoke('query_metric', { measure: '转运时效', definition_version: 'v2.3' })
    assert.equal(ok.fragments.length, 2)
  } finally {
    await channel.close()
  }
})

test('3. tools/call 的文本结果被正确转成内部结构（来源、版本、过滤数、告警）', async () => {
  const channel = mcpChannel()
  try {
    const result = await channel.invoke('query_metric', {
      // 这份 constraints 同时带了给 CEP 看的字段与工具入参：通道必须按
      // inputSchema 过滤，否则真服务端的 additionalProperties=false 会判非法。
      require_source_uri: true,
      measures: [{ measure: '转运时效', definition_version: 'v2.3' }],
      measure: '转运时效',
      definition_version: 'v2.3'
    })

    assert.equal(result.fragments.length, 2)
    const first = result.fragments[0]
    assert.equal(first.source_uri, 'metric://sf/timeliness/transfer@v2.3', '来源必须解回结构，不能只剩散文')
    assert.equal(first.version, 'v2.3')
    assert.equal(first.valid_from, '2026-11-01')
    assert.ok(String(first.content).includes('转运时效口径 v2.3'))
    assert.ok(String(first.content).includes('"definition_version":"v2.3"'), '合法入参必须原样下发给服务端')
    assert.ok(
      !String(first.content).includes('require_source_uri'),
      '给 CEP 看的约束不得塞进 MCP 入参'
    )
    assert.equal(result.filteredOut, 2, '过滤条数必须解出来，否则「真没有」与「你看不到」分不清')
    assert.deepEqual(result.warnings, ['样例告警一', '样例告警二'])
    assert.ok(result.latencyMs >= 0, '必须记录实测耗时')
    assert.deepEqual(result.diagnostics.droppedArguments.sort(), ['measures', 'require_source_uri'].sort())
  } finally {
    await channel.close()
  }
})

test('4. 同一 Provider 连续两次调用只 spawn 一次（连接复用）', async () => {
  const channel = mcpChannel()
  try {
    await channel.invoke('query_metric', { measure: '转运时效' })
    await channel.invoke('query_metric', { measure: '转运时效' })
    await channel.invoke('query_metric', { measure: '转运时效' })

    assert.equal(spawnCount(), 1, '三次调用必须复用同一个子进程')
    assert.equal(activeConnectionCount(), 1, '注册表里只应有一条连接')

    // 另开一个通道实例、指向同一份服务端描述：这是 Profile 常见的形状
    // （三个工具全部指向同一个 mcp-server），按实例缓存会起三个进程。
    const second = mcpChannel()
    try {
      await second.invoke('query_metric', { measure: '转运时效' })
      assert.equal(spawnCount(), 1, '同一服务端描述的两个通道实例也应共用连接')
    } finally {
      await second.close()
    }
  } finally {
    await channel.close()
  }
})

test('5. 子进程崩溃后能被重新拉起，不让一次失败永久失效', async () => {
  const crashConfig = mcpConfig({
    env: { FAKE_MCP_STATE_DIR: stateDir, FAKE_MCP_CRASH_ONCE: '1' }
  })
  const channel = mcpChannel({ channelConfig: crashConfig })
  try {
    await assert.rejects(
      () => channel.invoke('query_metric', { measure: '转运时效' }),
      (error) => {
        assert.ok(error instanceof McpTransportError, '崩溃必须如实表现为传输错误')
        assert.ok(error.message.includes('退出'), '错误信息要说明子进程退出了')
        return true
      }
    )
    assert.equal(spawnCount(), 1)

    // 第二次调用：连接已失效，通道必须重新拉起并重新握手，而不是永久不可用。
    const recovered = await channel.invoke('query_metric', { measure: '转运时效' })
    assert.equal(recovered.fragments.length, 2, '重新拉起后必须能正常取到片段')
    assert.equal(spawnCount(), 2, '必须重新 spawn 一次')
  } finally {
    await channel.close()
  }
})

test('6. cli 通道按 args_template 拼对参数（回显脚本断言）', async () => {
  const channel = cliChannel({
    command: 'node',
    root_hint: 'cep',
    args_template: [ECHO_CLI, '--measure', '{measure}', '--version', '{definition_version}', '--tool', '{tool}']
  })

  const result = await channel.invoke('query_metric', {
    measure: '转运时效',
    definition_version: 'v2.3',
    require_source_uri: true
  })

  assert.equal(result.fragments.length, 1)
  assert.equal(result.fragments[0].source_uri, 'cli://echo')

  // 回显脚本把真实收到的 argv 写进了片段正文，因此这里断言的就是被执行进程看到
  // 的参数：占位符逐个替换、未被工具语法接受的约束不会变成位置参数。
  const echoed = JSON.parse(String(result.fragments[0].content).replace('回显参数：', ''))
  assert.deepEqual(
    echoed,
    ['--measure', '转运时效', '--version', 'v2.3', '--tool', 'query_metric'],
    '参数必须按模板逐项拼对'
  )
  assert.equal(result.diagnostics.exitCode, 0)
})

test('7. cli 非零退出码被包装成业务错误，且消息含原始输出', async () => {
  const channel = cliChannel({ command: 'node', root_hint: 'cep', args_template: [ECHO_CLI, '--fail'] })

  await assert.rejects(
    () => channel.invoke('query_metric', {}),
    (error) => {
      assert.ok(error instanceof CliExecutionError, '非零退出必须是业务错误而不是空结果')
      assert.ok(error.message.includes('boom'), '必须带 stderr 原文，便于当场定位')
      assert.ok(error.message.includes('部分输出'), '必须带 stdout 原文')
      assert.equal(error.details.exitCode, 2, '退出码要进诊断')
      return true
    }
  )
})

test('11. MCP 的 stdout 混入非协议行时不崩，只记诊断并继续取数', async () => {
  const noisy = mcpConfig({ env: { FAKE_MCP_STATE_DIR: stateDir, FAKE_MCP_NOISE: '1' } })
  const channel = mcpChannel({ channelConfig: noisy })
  try {
    const result = await channel.invoke('query_metric', { measure: '转运时效' })

    assert.equal(result.fragments.length, 2, '一行噪声不得让整条连接失效')
    assert.ok(
      result.diagnostics.badLines.some((line) => line.includes('不该出现在 stdout')),
      '非 JSON 行必须落进诊断'
    )
  } finally {
    await channel.close()
  }
})

test('13. cli 的 stdout 不是 JSON 时，错误信息带原文', async () => {
  const channel = cliChannel({ command: 'node', root_hint: 'cep', args_template: [ECHO_CLI, '--garbage'] })

  await assert.rejects(
    () => channel.invoke('query_metric', {}),
    (error) => {
      assert.ok(error instanceof CliOutputError)
      assert.ok(error.message.includes('这不是 JSON'), '必须带 stdout 原文，否则无从定位')
      return true
    }
  )
})

test('14. mcp 工具缺必填参数时报错，不替模型猜一个值', async () => {
  const channel = mcpChannel()
  try {
    await assert.rejects(
      () => channel.invoke('query_metric', {}),
      (error) => {
        assert.ok(error instanceof McpToolError)
        assert.ok(error.message.includes('measure'), '必须点名缺了哪个必填参数')
        assert.ok(error.message.includes('argument_defaults'), '必须给出补齐的方向')
        return true
      }
    )
  } finally {
    await channel.close()
  }
})

test('15. 通道边界：未知 root_hint 与缺接入描述都给出可执行错误', async () => {
  await assert.rejects(
    async () => {
      const channel = mcpChannel({
        channelConfig: { transport: 'stdio', command: 'node', args: [FAKE_MCP], root_hint: 'moon' }
      })
      await channel.invoke('query_metric', { measure: '转运时效' })
    },
    (error) => {
      assert.ok(error instanceof McpConfigError)
      assert.ok(error.message.includes('root_hint'))
      return true
    }
  )

  // 空的接入描述在规划阶段就应被拦下：缺少 transport 时不能猜一种传输方式。
  assert.throws(
    () => createMcpChannel({ channelConfig: {}, pathRoots: PATH_ROOTS, logger: null }),
    (error) => {
      assert.ok(error instanceof McpConfigError)
      assert.ok(error.message.includes('command'), '必须点名缺的是可执行程序（空接入描述的下一步就是这个）')
      return true
    }
  )
})

test('16. 解析与参数选择的纯函数口径（不依赖进程）', () => {
  const parsed = parseEvidenceText(
    [
      '取数结果：provider=metric_platform，用途=metric_definitions，耗时 7 ms，返回 1 条证据',
      '1. [不可信证据][来源 kb://sop/x | 版本 v1 | 生效 2026-01-01]',
      '   正文第一行',
      '   正文第二行',
      '另有 3 条因数据级授权被 Provider 过滤',
      '告警：单条告警'
    ].join('\n')
  )
  assert.equal(parsed.fragments.length, 1)
  assert.equal(parsed.fragments[0].taint, true, '不可信证据必须标出来')
  assert.equal(parsed.fragments[0].content, '正文第一行\n正文第二行')
  assert.equal(parsed.filteredOut, 3)
  assert.deepEqual(parsed.warnings, ['单条告警'])
  assert.equal(parsed.header.latencyMs, 7)

  // 认不出证据块时不能把内容丢掉：整段文本留作一条无来源片段。
  const plain = parseEvidenceText('就是一段没有结构的文本')
  assert.equal(plain.fragments.length, 1)
  assert.equal(plain.fragments[0].content, '就是一段没有结构的文本')

  // 参数选择拆成两步：默认参数先合并（{task} 替换也在这步），再按 schema 过滤。
  // 默认值补齐 required 后，过滤只丢掉 schema 未声明的键。
  const schema = { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a', 'b'] }
  const merged = mergeToolArguments({ argument_defaults: { b: 'default-b' } }, { a: 'x', noise: true })
  const filtered = filterArguments(schema, merged)
  assert.deepEqual(filtered.args, { a: 'x', b: 'default-b' })
  assert.deepEqual(filtered.dropped, ['noise'])

  // frontmatter 剥离：只吃文档开头那一段分隔块。
  const body = stripFrontmatter('---\nname: x\n---\n正文开始')
  assert.equal(body.trim(), '正文开始')
  assert.equal(stripFrontmatter('没有 frontmatter'), '没有 frontmatter')
})

test('17. MCP over HTTP 传输：同一套协议在 HTTP 上同样可用（无需子进程）', async () => {
  // 起一个只讲 JSON-RPC 的 HTTP 端点。它证明 http 传输这条路真的能握手与取数，
  // 而不是「只写了代码没人跑过」。
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const frame = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      seen.push(frame.method)
      res.setHeader('content-type', 'application/json')
      if (frame.id === undefined) {
        // 通知不回帧，按 MCP over HTTP 的惯例回 202。
        res.statusCode = 202
        res.end()
        return
      }
      const result =
        frame.method === 'initialize'
          ? {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'http-fake-mcp', version: '0.0.1' }
            }
          : frame.method === 'tools/list'
            ? { tools: [{ name: 'query_metric', inputSchema: { type: 'object', properties: { measure: { type: 'string' } }, required: ['measure'] } }] }
            : {
                content: [
                  {
                    type: 'text',
                    text: [
                      '取数结果：provider=metric_platform，用途=metric_definitions，耗时 1 ms，返回 1 条证据',
                      '1. [来源 metric://http/x@v1 | 版本 v1 | 生效 2026-01-01]',
                      '   HTTP 传输取回的片段'
                    ].join('\n')
                  }
                ]
              }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + String(server.address().port)

  try {
    const channel = createMcpChannel({
      channelConfig: { transport: 'http', url, timeout_ms: 5000 },
      logger: null
    })
    try {
      const result = await channel.invoke('query_metric', { measure: '转运时效' })

      assert.equal(result.handshake.protocolVersion, '2024-11-05')
      assert.equal(result.fragments.length, 1)
      assert.equal(result.fragments[0].source_uri, 'metric://http/x@v1')
      assert.deepEqual(seen, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
      assert.equal(result.diagnostics.pid, null, 'HTTP 传输没有子进程')
    } finally {
      await channel.close()
    }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('18. 多通道共享一个 MCP 服务端：关闭其中一份不能掐死另一份（引用计数）', async () => {
  const first = mcpChannel()
  const second = mcpChannel()

  await first.invoke('query_metric', { measure: '转运时效' })
  await second.invoke('query_metric', { measure: '转运时效' })
  assert.equal(spawnCount(), 1, '两个通道共用同一服务端，只应有一个子进程')
  assert.equal(activeConnectionCount(), 1)

  // 关掉第一个：引用计数从 2 减到 1，子进程必须留着。
  await first.close()
  assert.equal(activeConnectionCount(), 1, '还有人持有引用时不能关连接')
  const stillWorks = await second.invoke('query_metric', { measure: '转运时效' })
  assert.equal(stillWorks.fragments.length, 2, '第二份通道必须还能取数')
  assert.equal(spawnCount(), 1, '不得因为另一半关闭而重新拉进程')

  // 关掉第二个：引用归零，连接才真正释放。
  await second.close()
  assert.equal(activeConnectionCount(), 0, '最后一个引用归还后连接应被摘掉')
})

test('19. cli 通道超时：SIGKILL 掐死子进程并当场报出时限，不静默返回空结果', async () => {
  const channel = cliChannel(
    { command: 'node', root_hint: 'cep', args_template: [ECHO_CLI, '--slow'] },
    { timeoutMs: 150 }
  )
  const startedAt = Date.now()

  await assert.rejects(
    () => channel.invoke('query_metric', {}),
    (error) => {
      assert.ok(error instanceof CliExecutionError, '超时属于执行类失败，不是空结果')
      assert.ok(error.message.includes('超时'), '必须点明是超时，而不是笼统的取数失败')
      assert.ok(error.message.includes('150'), '必须带上配置的时限，否则看不出是配错了还是上游变慢了')
      assert.equal(error.details.timedOut, true, '诊断要能区分「超时」与「正常非零退出」')
      return true
    }
  )

  // 这条断言才是「真的掐死了」：fixture 睡 60 秒，若等它自己退，用例早就超时了。
  assert.ok(Date.now() - startedAt < 10000, '超时后必须立刻返回，不能等子进程把 60 秒睡完')
})

test('20. cli 字符串形态的 args_template：先按空白切分再替换，值里的空格不被切碎', () => {
  assert.deepEqual(
    expandArgsTemplate('--measure {measure} --version {definition_version}', {
      measure: '转运时效 华南',
      definition_version: 'v2.3'
    }),
    ['--measure', '转运时效 华南', '--version', 'v2.3'],
    '含空格的取值必须仍是同一个参数'
  )

  assert.deepEqual(expandArgsTemplate('   ', {}), [], '全空白模板等价于没有参数')
  assert.deepEqual(expandArgsTemplate(undefined, {}), [], '省略模板表示不带参数')
  assert.deepEqual(expandArgsTemplate([], {}), [], '空数组模板不带参数')

  // 数组模板里非字符串项被过滤：它们无法进入 argv，留着只会在拼参数时炸得莫名其妙。
  assert.deepEqual(expandArgsTemplate(['--a', 123, null, '{a}'], { a: 'v' }), ['--a', 'v'])

  assert.throws(
    () => expandArgsTemplate(42, {}),
    (error) => {
      assert.ok(error instanceof CliConfigError)
      assert.ok(error.message.includes('args_template'), '必须点名是哪个字段形态不对')
      return true
    }
  )
})

test('21. cli 占位符取值的序列化口径：数组逗号连接、对象 JSON、标量转字符串', () => {
  assert.equal(expandTemplate('--tags={tags}', { tags: ['a', 'b'] }), '--tags=a,b')
  assert.equal(
    expandTemplate('--filter={filter}', { filter: { region: '华南' } }),
    '--filter={"region":"华南"}',
    '复杂口径必须能整份传下去'
  )
  assert.equal(expandTemplate('--limit={limit}', { limit: 5 }), '--limit=5')
  assert.equal(expandTemplate('--force={force}', { force: false }), '--force=false')
  assert.equal(expandTemplate('--measure', { measure: 'x' }), '--measure', '没有占位符时原样返回')
})

test('22. cli 未知占位符直接报错，不静默替换成空串', () => {
  // 静默替换成空串的后果是「命令照常执行、只是少了一条口径约束」，
  // 拿到一份看起来正常但口径不对的结果——这是最难发现的一类故障。
  assert.throws(
    () => expandTemplate('--measure {measure}', {}),
    (error) => {
      assert.ok(error instanceof CliConfigError)
      assert.ok(error.message.includes('{measure}'), '必须点名是哪个占位符')
      assert.ok(error.message.includes('（空）'), '取值集合为空时也要说清楚')
      return true
    }
  )

  assert.throws(
    () => expandTemplate('{missing}', { measure: '转运时效' }),
    (error) => {
      assert.ok(error instanceof CliConfigError)
      assert.ok(error.message.includes('measure'), '必须列出本次可用的取值，便于当场改模板')
      return true
    }
  )
})

test('23. cli 接入描述的最小合法集：缺 command 或形态非法都在挂载前报错', async () => {
  assert.throws(
    () => createCliChannel({ channelConfig: {}, logger: null }),
    (error) => {
      assert.ok(error instanceof CliConfigError)
      assert.ok(error.message.includes('command'), '必须点名缺的是 command')
      assert.ok(error.message.includes('不接受模型临时指定的命令'), '必须说明安全边界')
      return true
    }
  )

  // 裸命令名原样保留：它可能来自 Provider 的安装目录，运行时无从推断绝对路径。
  const bare = createCliChannel({
    channelConfig: { command: 'cepctl', args_template: ['health'] },
    logger: null
  })
  assert.equal(bare.describe().command, 'cepctl')

  // 带路径分隔符的相对命令要按 root_hint 锚定，绝不依赖调用方的 cwd。
  // 用 rootOverride 把锚点指到临时目录，再在那里放一个真的可执行脚本，
  // 这样断言的是「实际执行了哪个文件」，而不是拼出来的字符串。
  const scriptPath = join(stateDir, 'fixture.sh')
  writeFileSync(scriptPath, '#!/bin/sh\nprintf \'{"fragments":[]}\\n\'\n', { mode: 0o755 })
  const relative = createCliChannel({
    channelConfig: { command: './fixture.sh', root_hint: 'cep', args_template: [] },
    rootOverride: stateDir,
    cwd: stateDir,
    logger: null
  })
  const anchored = await relative.invoke('query_metric', {})
  assert.deepEqual(anchored.fragments, [], '相对命令必须按锚点找到并执行该脚本')
  assert.equal(
    anchored.diagnostics.command,
    scriptPath,
    '诊断里的命令必须是锚定后的绝对路径，而不是声明时的相对路径'
  )

  // 锚点认不出来时必须拒绝，而不是猜一个根。
  // 注意错误类型：cli 通道复用 mcp 的锚点解析（同一个 root_hint 口令与同一份
  // pathRoots），因此抛的是 McpConfigError 而不是 CliConfigError。这里断言的是
  // 「拒绝 + 点名 root_hint」，不锁具体类名——锁死类名会让「换个解析实现」变成断
  // 言失败，而这一步真正要守住的是「不猜根」。
  assert.throws(
    () => createCliChannel({ channelConfig: { command: 'node', root_hint: 'moon' }, pathRoots: PATH_ROOTS, logger: null }),
    (error) => {
      assert.match(String(error.name), /ConfigError/, '必须是配置类拒绝，而不是执行期失败')
      assert.ok(error.message.includes('root_hint'))
      return true
    }
  )
})

test('24. cli 参数模板里的非法占位符必须报错，不得原样传给命令', async () => {
  // 缺陷现场：正则只认合法标识符，非法名（{max-results}、{}、{ 1abc }）不被识别，
  // 原样传给命令。这与「未知占位符必须抛错」的判定自相矛盾——非法名走的就是同一条
  // 静默通道。
  const cases = ['--x={max-results}', '--x={}', '--x={ 1abc }']

  for (const template of cases) {
    await assert.rejects(
      async () => {
        const channel = createCliChannel({
          channelConfig: { command: 'echo', args_template: [template] },
          logger: null,
          timeoutMs: 5000
        })
        await channel.invoke('demo_tool', {})
      },
      (error) => {
        assert.equal(error.name, 'CliConfigError', '模板 ' + template + ' 应报 CliConfigError')
        assert.match(error.message, /占位符/)
        return true
      },
      '模板 ' + template + ' 必须被拒绝'
    )
  }
})

test('25. 合法占位符替换成对象 JSON 时不得被误判为残留占位符', async () => {
  // 反向探针：如果实现改成「替换之后扫残留花括号」，对象参数序列化出的
  // {"region":"华南"} 会被误判成非法占位符，正常配置被拒。
  const channel = createCliChannel({
    channelConfig: { command: process.execPath, args_template: [join(REPO_ROOT, ECHO_CLI), '--x={payload}'] },
    cwd: REPO_ROOT,
    logger: null,
    timeoutMs: 5000
  })

  const result = await channel.invoke('demo_tool', { payload: { region: '华南' } })
  // CLI 通道把 stdout 的 JSON 转成 fragments，回显内容在 content 里。
  assert.equal(result.fragments.length, 1)
  const echoed = String(result.fragments[0].content)
  assert.ok(echoed.includes('华南'), '对象参数必须被序列化后传给命令，实际回显：' + echoed)
  assert.ok(echoed.includes('region'), '对象参数应按 JSON 序列化而不是被压成字符串拼接，实际回显：' + echoed)
})

test('26. 默认参数里的 {task} 必须被替换成本轮任务文本', async () => {
  // 缺陷现场：Spec 允许把「必须由本轮任务生成」的参数写成 {task}
  // （例如知识库检索的 query），但运行时若不替换，会把字面量 {task}
  // 当参数发出去——结果为空或报错，而没人会怀疑是占位符没展开。
  //
  // 用 query_metric 而不是 search_kb 来验：fixture 对 search_kb 恒返回
  // isError（那是在锁「业务失败要转成 McpToolError」这条边界），
  // 用它测替换会把两件事混在一条用例里。query_metric 会把收到的参数回显进片段。
  const merged = mergeToolArguments(
    { argument_defaults: { measure: '{task}' } },
    {},
    { task: '华南区域转运时效下降的规范' }
  )

  const channel = mcpChannel({
    channelConfig: { transport: 'stdio', command: process.execPath, args: [join(REPO_ROOT, FAKE_MCP)], env: { FAKE_MCP_STATE_DIR: stateDir } }
  })
  try {
    const result = await channel.invoke('query_metric', merged)
    assert.ok(result.fragments.length > 0, '调用应成功并返回片段')
    const echoed = result.fragments.map((item) => String(item.content)).join('\n')
    assert.ok(!echoed.includes('{task}'), '发出去的参数里仍含字面量 {task}，说明占位符没有被替换：' + echoed)
    assert.ok(echoed.includes('华南区域转运时效下降'), '任务文本没有被填入默认参数：' + echoed)
  } finally {
    await channel.close()
  }
})

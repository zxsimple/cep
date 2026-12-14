import { createMcpChannel } from '../../sdk/ts/src/channels/mcp.js'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
console.log('REPO =', REPO)
const cfg = {
  transport: 'stdio', command: 'node',
  args: ['runtime/dsh/test/fixtures/fake-mcp-server.mjs'],
  root_hint: 'cep', env: { FAKE_MCP_STATE_DIR: '/tmp/probe-state' }
}
try {
  const ch = createMcpChannel({ name: 'metric_platform', channelConfig: cfg, pathRoots: { cep: REPO }, nodeExecutable: process.execPath })
  console.log('工具:', await ch.listTools())
} catch (e) {
  console.log('失败:', e.name, '|', e.message.slice(0, 300))
}

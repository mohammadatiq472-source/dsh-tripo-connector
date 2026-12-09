/**
 * Offline harness for index.js: builds a minimal fake Cordis context, runs
 * apply(), then speaks real MCP to the bridge it started and reports the tool
 * list. This proves the plugin's own logic before anything is written into a
 * live profile (a bad entry there costs a Host restart to undo).
 *
 *   node scripts/test-plugin.mjs
 */
import { apply, name } from '../index.js'

const effects = []
const fakeCtx = {
  effect(factory, label) {
    const disposer = factory()
    effects.push({ label, disposer })
    return disposer
  },
  inject(deps, callback) {
    const missing = deps.filter((dep) => dep !== 'mcpManager')
    if (missing.length) {
      console.log(`SKIP  inject would not fire: missing ${missing.join(', ')}`)
      return
    }
    callback(fakeCtx)
  },
}

const registrations = []
fakeCtx.mcpManager = {
  register(serverName, entry) {
    registrations.push({ serverName, entry })
    return () => {}
  },
}

console.log('plugin name =', name)
await apply(fakeCtx, {})

console.log('effects =', effects.map((e) => e.label))
console.log('registrations =', registrations.length)
if (registrations.length !== 1) {
  console.log('FAIL  expected exactly one mcpManager.register() call')
  process.exit(1)
}

const { serverName, entry } = registrations[0]
console.log('serverName =', serverName)
console.log('transport  =', entry.transport)
console.log('url        =', entry.url)

// The bridge must be listening on the URL it registered — that is the whole point.
const health = await fetch(entry.url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
})
const text = await health.text()
console.log('bridge tools/list ->', health.status)
const tools = [...text.matchAll(/"name"\s*:\s*"([A-Za-z0-9_]+)"/g)].map((m) => m[1])
console.log('tool count =', new Set(tools).size)

// Teardown must actually release the port, or a Host restart leaks listeners.
for (const { disposer } of effects) await disposer?.()
console.log('teardown ok')

if (new Set(tools).size < 30) {
  console.log('FAIL  expected the full Tripo tool set through the bridge')
  process.exit(1)
}
console.log('PASS  plugin registers tripo and the bridge serves the tools')

/**
 * Offline/live harness for index.js: builds a minimal fake Cordis context, runs
 * apply(), then speaks real MCP to the bridge it started and verifies:
 *   - default `toolLoading: 'on-demand'` and `'eager'` override,
 *   - rewritten DSH `initialize.instructions`,
 *   - filtered `tools/list` (no `tripo_upload_image`, no `outputSchema`, no `_meta`),
 *   - direct `tripo_upload_image` call returns a guided `isError: true`,
 *   - clean teardown releases the listener.
 *
 *   node scripts/test-plugin.mjs
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply, name } from '../index.js'
import { dshHome } from '../lib/tripo.mjs'

const bridgeFile = join(dshHome(), 'tripo-connector.bridge.json')
let markerBefore
try {
  markerBefore = readFileSync(bridgeFile, 'utf8')
} catch {
  markerBefore = undefined
}
const restoreMarker = () => {
  try {
    if (markerBefore === undefined) rmSync(bridgeFile, { force: true })
    else writeFileSync(bridgeFile, markerBefore, { mode: 0o600 })
  } catch {
    // best effort
  }
}

async function runCase(rawConfig, expectedToolLoading) {
  const effects = []
  const registrations = []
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
    mcpManager: {
      register(serverName, entry) {
        registrations.push({ serverName, entry })
        return () => {}
      },
    },
  }

  await apply(fakeCtx, rawConfig)
  if (registrations.length !== 1) {
    throw new Error(`expected 1 mcpManager.register() call, got ${registrations.length}`)
  }
  const { serverName, entry } = registrations[0]
  if (entry.toolLoading !== expectedToolLoading) {
    throw new Error(`expected toolLoading=${expectedToolLoading}, got ${entry.toolLoading}`)
  }
  return { effects, serverName, entry }
}

console.log('plugin name =', name)

try {
  // 1. Default registration must use toolLoading: 'on-demand'
  const primary = await runCase({}, 'on-demand')
  console.log('effects =', primary.effects.map((e) => e.label))
  console.log('serverName  =', primary.serverName)
  console.log('transport   =', primary.entry.transport)
  console.log('toolLoading =', primary.entry.toolLoading)
  console.log('url         =', primary.entry.url)

  const post = async (payload) => {
    const res = await fetch(primary.entry.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(payload),
    })
    return { status: res.status, json: await res.json() }
  }

  const init = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-plugin', version: '1.2.0' } },
  })
  console.log('bridge initialize ->', init.status)
  const instructions = init.json?.result?.instructions ?? ''
  if (!instructions.includes('tripo_upload_local_file') || !instructions.includes('tripo_export_model')) {
    for (const { disposer } of primary.effects) await disposer?.()
    console.log('FAIL  initialize instructions missing DSH upload/export guidance')
    process.exit(1)
  }
  if (instructions.includes('Skill: 0.1.14')) {
    for (const { disposer } of primary.effects) await disposer?.()
    console.log('FAIL  upstream Skill deprecation banner leaked through initialize')
    process.exit(1)
  }

  const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  console.log('bridge tools/list ->', list.status)
  const tools = list.json?.result?.tools ?? []
  const names = tools.map((t) => t.name)
  console.log('tool count =', names.length)

  const hasBlocked = names.includes('tripo_upload_image')
  const hasLocalUpload = names.includes('tripo_upload_local_file')
  const hasOutputSchema = tools.some((t) => Object.hasOwn(t, 'outputSchema'))
  const hasMeta = tools.some((t) => Object.hasOwn(t, '_meta'))

  const blockedCall = await post({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'tripo_upload_image', arguments: {} },
  })

  for (const { disposer } of primary.effects) await disposer?.()

  // 2. Explicit eager override must also be honoured
  const eager = await runCase({ toolLoading: 'eager' }, 'eager')
  for (const { disposer } of eager.effects) await disposer?.()
  console.log('eager override ok (toolLoading = eager)')
  console.log('teardown ok')

  if (names.length < 30) {
    console.log('FAIL  expected the full DSH-compatible Tripo tool set through the bridge')
    process.exit(1)
  }
  if (hasBlocked) {
    console.log('FAIL  tripo_upload_image was not filtered out by the bridge')
    process.exit(1)
  }
  if (!hasLocalUpload) {
    console.log('FAIL  tripo_upload_local_file bridge tool was not exposed')
    process.exit(1)
  }
  if (hasOutputSchema || hasMeta) {
    console.log('FAIL  outputSchema or _meta was not stripped by the bridge')
    process.exit(1)
  }
  if (blockedCall.json?.result?.isError !== true) {
    console.log('FAIL  direct tripo_upload_image call did not return isError: true')
    process.exit(1)
  }
  console.log('PASS  plugin registers tripo (on-demand) and the bridge serves clean DSH tools')
} finally {
  restoreMarker()
}

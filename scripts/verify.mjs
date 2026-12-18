#!/usr/bin/env node
/**
 * End-to-end verification for the connector. Read-only with respect to Tripo:
 * it lists tools and reads tokens, and never starts a paid generation.
 *
 *   node scripts/verify.mjs              # everything that is free
 *   node scripts/verify.mjs --json       # machine-readable summary
 *
 * What is asserted, and why each one is here rather than in a unit test:
 *   - the token store and its two fields (a missing refresh token is the failure
 *     that only shows up an hour later),
 *   - a live `initialize` + `tools/list`,
 *   - the Origin rule, because one careless header edit breaks every tool call,
 *   - that the bridge answers `initialize`/`tools/list` and refuses `tools/call`
 *     with a readable sentence when no token exists,
 *   - that a rotated refresh token still yields a working token,
 *   - that every failure string the connector can emit has a next step in it.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BROWSER_UA,
  REMOTE,
  currentAccessToken,
  humanizeError,
  readConfig,
  readTokens,
  request,
  tokenFile,
} from '../lib/tripo.mjs'

const argv = process.argv.slice(2)
const asJson = argv.includes('--json')

let passed = 0
let failed = 0
const results = []
const check = (label, ok, detail = '') => {
  results.push({ label, ok, detail })
  if (ok) {
    passed += 1
    if (!asJson) console.log(`PASS  ${label}${detail ? `  (${detail})` : ''}`)
  } else {
    failed += 1
    if (!asJson) console.log(`FAIL  ${label}${detail ? `  (${detail})` : ''}`)
  }
  return ok
}

const config = readConfig()
if (!asJson) console.log(`proxy: ${config.proxy || '(direct)'}  bridge port: ${config.port}\n`)

// ── 1. Token store ───────────────────────────────────────────────────────────
const bundle = readTokens()
check('token file exists', Boolean(bundle), tokenFile())
check('access token stored', Boolean(bundle?.accessToken))
check('refresh token stored', Boolean(bundle?.refreshToken))

if (!bundle?.accessToken) {
  if (!asJson) console.log('\nNo token: run `npx dsh-tripo-login` first.')
  if (asJson) console.log(JSON.stringify({ passed, failed, results }, null, 2))
  process.exit(1)
}

// ── 2. Token really works (refreshing if needed) ──────────────────────────────
let token
try {
  token = await currentAccessToken({ proxy: config.proxy })
  check('access token valid (refreshed if needed)', true, `${token.length} chars`)
} catch (error) {
  check('access token valid', false, humanizeError(error))
  if (asJson) console.log(JSON.stringify({ passed, failed, results }, null, 2))
  process.exit(1)
}

// ── 3. Live MCP handshake, with the bridge's exact header discipline ─────────
async function rpc(payload, sessionId) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'user-agent': BROWSER_UA,
    authorization: `Bearer ${token}`,
  }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await request(config.proxy, REMOTE, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    timeoutMs: 30_000,
  })
  const text = res.body.toString('utf8')
  return { status: res.status, sessionId: res.headers['mcp-session-id'], text }
}

let sessionId
try {
  const init = await rpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dsh-tripo-verify', version: '1.3.0' } },
  })
  sessionId = init.sessionId
  const ok = init.status === 200 && /"result"/.test(init.text)
  check('MCP initialize', ok, `HTTP ${init.status}${sessionId ? ', session id issued' : ', no session id (Tripo does not issue one)'}`)
  if (!ok && !asJson) console.log('   ', init.text.slice(0, 300))
} catch (error) {
  check('MCP initialize', false, humanizeError(error))
}

// ── 4. tools/list ───────────────────────────────────────────────────────────
let tools = []
try {
  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, sessionId)
  const names = [...list.text.matchAll(/"name"\s*:\s*"([a-zA-Z0-9_]+)"/g)].map((m) => m[1])
  tools = [...new Set(names)]
  check('tools/list', list.status === 200 && tools.length > 0, `${tools.length} tools`)
  if (tools.length && !asJson) console.log('   ', tools.slice(0, 20).join(', '), '…')
} catch (error) {
  check('tools/list', false, humanizeError(error))
}

// ── 5. The Origin rule: the bridge must never send one ──────────────────────
try {
  const res = await request(config.proxy, REMOTE, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'user-agent': BROWSER_UA,
      authorization: `Bearer ${token}`,
      origin: 'http://127.0.0.1:8899',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    timeoutMs: 30_000,
  })
  check('MCP rejects any Origin header (bridge must not send one)', res.status === 403, `HTTP ${res.status}`)
} catch (error) {
  check('MCP rejects any Origin header', false, humanizeError(error))
}

// ── 6. Signed-out behaviour: tools stay listed, calls explain themselves ─────
// A throwaway DSH_HOME is the only honest way to test this without touching the
// real grant. The child process is the real index.js, so this covers the path a
// user actually hits on a fresh machine.
const sandbox = mkdtempSync(join(tmpdir(), 'tripo-signedout-'))
try {
  // Seed a cache, the way a machine that signed in once and then lost its token
  // would look. Without this the assertion below would only prove "empty list",
  // not "the tools stay visible", which is the behaviour being claimed.
  const seededTools = [
    { name: 'tripo_image_to_model', description: 'seeded', inputSchema: { type: 'object' } },
    { name: 'tripo_text_to_model', description: 'seeded', inputSchema: { type: 'object' } },
  ]
  writeFileSync(join(sandbox, 'tripo-connector.tools.json'), JSON.stringify({ savedAt: new Date().toISOString(), tools: seededTools }))
  const child = `
    const { apply } = await import(${JSON.stringify(new URL('../index.js', import.meta.url).href)});
    const effects = [];
    const ctx = {
      effect(factory) { const d = factory(); effects.push(d); return d },
      inject(deps, cb) { if (deps.includes('mcpManager')) { ctx.mcpManager = { register: () => () => {} }; cb(ctx) } },
    };
    await apply(ctx, {});
    const url = (await import('node:fs')).readFileSync(process.env.DSH_HOME + '/tripo-connector.bridge.json', 'utf8');
    const base = JSON.parse(url).url;
    const post = async (body) => {
      const r = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
      return { status: r.status, text: await r.text() };
    };
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v', version: '1' } } });
    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const call = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tripo_image_to_model', arguments: {} } });
    for (const d of effects) await d?.();
    console.log(JSON.stringify({ init, list, call }));
  `
  const { execFileSync } = await import('node:child_process')
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', child], {
    env: { ...process.env, DSH_HOME: sandbox },
    encoding: 'utf8',
    timeout: 60_000,
  })
  const parsed = JSON.parse(output.trim().split('\n').pop())
  const initOk = parsed.init.status === 200 && /"result"/.test(parsed.init.text)
  check('signed out: initialize still succeeds (tools stay mounted)', initOk, `HTTP ${parsed.init.status}`)
  const listBody = JSON.parse(parsed.list.text)
  const listed = listBody?.result?.tools ?? []
  check(
    'signed out: tools/list answers (cached list, never an error)',
    parsed.list.status === 200 && Array.isArray(listBody?.result?.tools),
    `${listed.length} tools`,
  )
  const expectedNames = [...seededTools.map((s) => s.name), 'tripo_upload_local_file']
  check(
    'signed out: the cached tool names are still served',
    listed.length === expectedNames.length && expectedNames.every((name) => listed.some((tool) => tool.name === name)),
    listed.map((t) => t.name).join(', '),
  )
  const callBody = JSON.parse(parsed.call.text)
  const callText = callBody?.result?.content?.[0]?.text ?? ''
  check('signed out: tools/call returns isError, not a transport failure', callBody?.result?.isError === true, `HTTP ${parsed.call.status}`)
  check(
    'signed out: the message names the command to run',
    /dsh-tripo-login/.test(callText),
    callText.slice(0, 120),
  )
} catch (error) {
  check('signed out behaviour', false, humanizeError(error))
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

// ── 7. Every failure string carries a next step ─────────────────────────────
// The whole point of humanizeError: "Error: 401" is not an instruction.
const errorSamples = [
  ['Tripo is not connected yet. Run: npx dsh-tripo-login', /dsh-tripo-login/],
  ['Tripo token refresh failed with HTTP 400: {"error":"invalid_grant"}', /dsh-tripo-login/],
  ['Tripo metadata failed with HTTP 403: error code: 1010', /report|bug/i],
  ['Tripo bridge: HTTP 403 origin_denied', /bug/i],
  ['Tripo image_to_model failed: moderation_rejected', /moderation|image/i],
  ['fetch failed', /network|proxy/i],
]
const badMessages = []
for (const [raw, expected] of errorSamples) {
  const message = humanizeError(new Error(raw))
  if (!expected.test(message)) badMessages.push(`${raw} → ${message}`)
  if (message === raw) badMessages.push(`passthrough: ${raw}`)
}
check(
  'every known failure is rewritten with a next step',
  badMessages.length === 0,
  badMessages.length ? badMessages.join(' | ').slice(0, 200) : `${errorSamples.length} cases`,
)

// ── 8. A rotated refresh token still yields a working token ─────────────────
// Tripo rotates on every refresh, so "the store was written" is not the same as
// "the store is usable". This forces a refresh in an isolated home, proves the
// new pair works against the live endpoint, then adopts the rotated pair — the
// real store would otherwise hold a refresh token Tripo has already invalidated.
const raceSandbox = mkdtempSync(join(tmpdir(), 'tripo-rotate-'))
try {
  const real = JSON.parse(JSON.stringify(readTokens()))
  const aged = { ...real, expiresAt: Math.floor(Date.now() / 1000) - 60 }
  writeFileSync(join(raceSandbox, 'tripo-connector.json'), JSON.stringify(aged, null, 2), { mode: 0o600 })

  const { execFileSync } = await import('node:child_process')
  const fresh = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { currentAccessToken, readTokens } = await import(${JSON.stringify(new URL('../lib/tripo.mjs', import.meta.url).href)});
    const token = await currentAccessToken({ proxy: ${JSON.stringify(config.proxy)} });
    const after = readTokens();
    console.log(JSON.stringify({ length: token.length, rotated: after.refreshToken !== ${JSON.stringify(real.refreshToken)} }));
  `], { env: { ...process.env, DSH_HOME: raceSandbox }, encoding: 'utf8', timeout: 120_000 })
  const rotated = JSON.parse(fresh.trim().split('\n').pop())
  check('expired access token is refreshed automatically', rotated.length > 0, `${rotated.length} chars`)
  check('Tripo rotated the refresh token on refresh', rotated.rotated === true)

  // Prove the rotated pair actually authorises a call.
  const rotatedStore = JSON.parse(readFileSync(join(raceSandbox, 'tripo-connector.json'), 'utf8'))
  const probe = await request(config.proxy, REMOTE, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'user-agent': BROWSER_UA,
      authorization: `Bearer ${rotatedStore.accessToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    timeoutMs: 30_000,
  })
  check('the rotated token still lists tools', probe.status === 200, `HTTP ${probe.status}`)

  // Adopt the rotation: Tripo invalidated the old refresh token the moment the
  // sandbox refreshed, so leaving the real store untouched would break the user.
  writeFileSync(tokenFile(), JSON.stringify(rotatedStore, null, 2), { mode: 0o600 })
  check(
    'rotated pair adopted by the real store',
    JSON.parse(readFileSync(tokenFile(), 'utf8')).refreshToken === rotatedStore.refreshToken,
  )
} catch (error) {
  check('refresh rotation', false, humanizeError(error))
} finally {
  rmSync(raceSandbox, { recursive: true, force: true })
}

// ── Report ──────────────────────────────────────────────────────────────────
if (asJson) {
  console.log(JSON.stringify({ passed, failed, results }, null, 2))
} else {
  console.log(`\n${passed} passed, ${failed} failed`)
}
process.exit(failed === 0 ? 0 : 1)

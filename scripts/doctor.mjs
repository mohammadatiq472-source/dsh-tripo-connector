#!/usr/bin/env node
/**
 * `npm run doctor` — one read-only pass over everything that has to be true for
 * `mcp__tripo__*` to work, with the next action printed for each failure.
 *
 * Why this exists: the failure modes of this connector are quiet. A missing
 * profile row means the plugin never loads; a missing token means the transport
 * handshake fails and no tools appear; a stale bridge marker means `doctor` would
 * probe a dead port. None of them throw where a person is looking. Every check
 * here corresponds to a real failure observed on this machine.
 *
 * Nothing here spends Tripo credits: it lists tools and reads a token.
 *
 *   npm run doctor
 *   npm run doctor -- --json    # machine-readable, for scripts
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import {
  BROWSER_UA,
  REMOTE,
  currentAccessToken,
  dshHome,
  humanizeError,
  readConfig,
  readTokens,
  tokenFile,
  tokenState,
} from '../lib/tripo.mjs'

const asJson = process.argv.includes('--json')
const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(here, '..')

const checks = []
const record = (name, status, detail, fix) => {
  checks.push({ name, status, detail, fix })
  if (!asJson) {
    const mark = status === 'pass' ? 'PASS' : status === 'warn' ? 'WARN' : 'FAIL'
    console.log(`${mark}  ${name}${detail ? `  — ${detail}` : ''}`)
    if (fix && status !== 'pass') console.log(`      → ${fix}`)
  }
}

// ── 1. Local files ────────────────────────────────────────────────────────────
record(
  'plugin files present',
  existsSync(join(pluginRoot, 'index.js')) && existsSync(join(pluginRoot, 'lib', 'tripo.mjs')) ? 'pass' : 'fail',
  pluginRoot,
  'reinstall the plugin, or run doctor from inside the connector checkout',
)

const state = tokenState()
record(
  'token file',
  state.state === 'missing' ? 'fail' : 'pass',
  state.state === 'missing' ? `no usable token at ${tokenFile()}` : `${tokenFile()} (${state.state})`,
  'run `npm run login`',
)

if (state.state !== 'missing') {
  const left = state.expiresInSec
  record(
    'access token lifetime',
    left === undefined ? 'warn' : left > 0 ? 'pass' : 'warn',
    left === undefined ? 'expiry not recorded' : left > 0 ? `${Math.round(left / 60)} min left` : `expired ${Math.round(-left / 60)} min ago`,
    'the next tool call refreshes it automatically when a refresh token is stored',
  )
  record(
    'refresh token stored',
    readTokens()?.refreshToken ? 'pass' : 'fail',
    readTokens()?.refreshToken ? 'present (rotates on every refresh)' : 'absent',
    'run `npm run login` — without it, an expired access token cannot be renewed',
  )
  record(
    'refresh lock',
    existsSync(`${tokenFile()}.lock`) ? 'warn' : 'pass',
    existsSync(`${tokenFile()}.lock`) ? 'lock file exists (another refresh may be in flight)' : 'no stale lock',
    'if this persists for over a minute, delete the .lock file',
  )
}

// ── 2. Token really works ─────────────────────────────────────────────────────
let token
try {
  token = await currentAccessToken({ proxy: readConfig().proxy })
  record('token accepted by Tripo', 'pass', `${token.length} chars`)
} catch (error) {
  record('token accepted by Tripo', 'fail', humanizeError(error), 'run `npm run login`')
}

// ── 3. Upstream MCP reachable, with the bridge's exact header discipline ──────
if (token) {
  try {
    const init = await fetch(REMOTE, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'user-agent': BROWSER_UA,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dsh-tripo-doctor', version: '0.4.0' } },
      }),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await init.text()
    const sessionId = init.headers.get('mcp-session-id')
    record('MCP initialize', init.status === 200 && /"result"/.test(text) ? 'pass' : 'fail', `HTTP ${init.status}`, 'check the network, or the proxy setting')

    // Tripo answers `initialize` without an mcp-session-id (verified), so
    // `tools/list` is sent with whatever the server returned — possibly nothing.
    if (init.status === 200) {
      const listHeaders = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'user-agent': BROWSER_UA,
        authorization: `Bearer ${token}`,
      }
      if (sessionId) listHeaders['mcp-session-id'] = sessionId
      const list = await fetch(REMOTE, {
        method: 'POST',
        headers: listHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        signal: AbortSignal.timeout(30_000),
      })
      const listText = await list.text()
      const names = [...new Set([...listText.matchAll(/"name"\s*:\s*"([a-zA-Z0-9_]+)"/g)].map((m) => m[1]))]
      record(
        'tools/list',
        names.length ? 'pass' : 'fail',
        `${names.length} tools${sessionId ? '' : ' (no session id; Tripo does not issue one)'}`,
        'Tripo returned an empty tool list; check the account',
      )
    }
  } catch (error) {
    record('MCP reachable', 'fail', humanizeError(error), 'check the network, or the proxy setting')
  }

  // The rule that breaks every tool call if a future edit forwards Origin.
  try {
    const rejected = await fetch(REMOTE, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'user-agent': BROWSER_UA,
        authorization: `Bearer ${token}`,
        origin: 'http://127.0.0.1:0',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      signal: AbortSignal.timeout(30_000),
    })
    record(
      'Origin header is rejected upstream',
      rejected.status === 403 ? 'pass' : 'warn',
      `HTTP ${rejected.status}`,
      'expected 403; if Tripo changed this, the bridge can forward headers again',
    )
  } catch (error) {
    record('Origin header is rejected upstream', 'warn', humanizeError(error), 'could not reach Tripo for this check')
  }
}

// ── 4. The live Host bridge ──────────────────────────────────────────────────
const bridgeFile = join(dshHome(), 'tripo-connector.bridge.json')
let bridge
try {
  bridge = JSON.parse(readFileSync(bridgeFile, 'utf8'))
} catch {
  bridge = undefined
}
if (!bridge?.url) {
  record('running bridge', 'warn', 'no bridge marker — is DSH running with this plugin?', 'start DSH, then run doctor again')
} else {
  try {
    const health = await fetch(`${bridge.url.replace(/\/mcp$/, '')}/healthz`, { signal: AbortSignal.timeout(5_000) })
    const body = await health.json()
    record('running bridge', health.ok ? 'pass' : 'fail', `${bridge.url} (pid ${body.pid}, sign-in ${body.signIn}, ${body.toolsCached} tools cached)`)
  } catch {
    record(
      'running bridge',
      'warn',
      `marker points at ${bridge.url} but nothing answers`,
      'a stale marker from a crashed Host; restart DSH',
    )
  }
}

// ── 5. Profile row, which is what makes it survive a restart ─────────────────
const patch = join(homedir(), '.dsh', 'profiles', 'desktop', 'cordis.patch.yml')
if (existsSync(patch)) {
  const text = readFileSync(patch, 'utf8')
  const wired = /tripo-connector/.test(text)
  record(
    'profile entry',
    wired ? 'pass' : 'fail',
    wired ? patch : 'no tripo-connector row',
    'add the insert row from docs/INSTALL.md, or reinstall the bundle',
  )
} else {
  record('profile entry', 'warn', `no profile patch at ${patch}`, 'expected on the desktop profile only')
}

// ── 6. DSH build actually provides mcpManager ────────────────────────────────
// Running the real apply() starts a real bridge and rewrites the marker file, so
// the marker is snapshotted first and restored afterwards: doctor must not leave
// a dead bridge advertised for the next run.
let markerBefore
try {
  markerBefore = readFileSync(bridgeFile, 'utf8')
} catch {
  markerBefore = undefined
}
const disposers = []
try {
  const { apply } = await import('../index.js')
  let registered = false
  const fake = {
    effect: (factory) => {
      const disposer = factory()
      disposers.push(disposer)
      return disposer
    },
    inject: (deps, callback) => {
      if (deps.includes('mcpManager')) {
        fake.mcpManager = { register: () => { registered = true; return () => {} } }
        callback(fake)
      }
    },
  }
  await apply(fake, {})
  record('mcpManager.register works', registered ? 'pass' : 'fail', registered ? 'server "tripo" would be registered' : 'inject never fired', 'this DSH build may not provide mcpManager (it comes from dsh-web-app)')
} catch (error) {
  record('mcpManager.register works', 'fail', humanizeError(error), 'see the raw error above')
} finally {
  for (const dispose of disposers) {
    try {
      await dispose?.()
    } catch {
      // best effort: the process is about to exit anyway
    }
  }
  try {
    if (markerBefore === undefined) rmSync(bridgeFile, { force: true })
    else writeFileSync(bridgeFile, markerBefore)
  } catch {
    // the next doctor run will just report the stale marker
  }
}

// ── Report ──────────────────────────────────────────────────────────────────
const failed = checks.filter((c) => c.status === 'fail')
const warned = checks.filter((c) => c.status === 'warn')

if (asJson) {
  console.log(JSON.stringify({ ok: failed.length === 0, checks }, null, 2))
} else {
  console.log('')
  console.log(`${checks.length - failed.length - warned.length} passed, ${warned.length} warning, ${failed.length} failed`)
  if (failed.length === 0 && warned.length === 0) {
    console.log('Tripo Studio is connected and the tools are ready.')
  } else if (failed.length === 0) {
    console.log('Usable. The warnings above are not blocking.')
  } else {
    console.log('Not usable yet. Fix the FAIL lines above — each one names the command.')
  }
}

process.exit(failed.length === 0 ? 0 : 1)

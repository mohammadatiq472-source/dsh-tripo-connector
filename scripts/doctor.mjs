#!/usr/bin/env node
/**
 * `npx dsh-tripo-doctor` — one pass over everything that has to be true for
 * `mcp__tripo__*` to work, with the next action printed for each failure.
 *
 * Nothing here spends Tripo credits: it lists tools and reads/refreshes tokens.
 *
 *   npx dsh-tripo-doctor
 *   npx dsh-tripo-doctor --json
 *   npx dsh-tripo-doctor --profile desktop
 */
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BROWSER_UA,
  REMOTE,
  currentAccessToken,
  dshHome,
  humanizeError,
  readConfig,
  readTokens,
  request,
  tokenFile,
  tokenState,
} from '../lib/tripo.mjs'

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const readFlag = (name) => {
  const eq = args.find((a) => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}
const requestedProfile = readFlag('--profile')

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

/**
 * Scan `<dshHome>/profiles/*` (or one named `--profile`) for either:
 *   - a `cordis.patch.yml` row mentioning `tripo-connector` / `dsh-tripo-connector`, or
 *   - a `package.json` bundle/dependency entry for `dsh-tripo-connector` (`dsh plugin add`).
 */
export function inspectProfileWiring(baseHome, profileFilter) {
  const profilesDir = join(baseHome, 'profiles')
  if (!existsSync(profilesDir)) {
    return { status: 'warn', detail: `no profiles directory at ${profilesDir}`, matched: [] }
  }

  let profileNames = []
  if (profileFilter) {
    profileNames = [profileFilter]
  } else {
    try {
      profileNames = readdirSync(profilesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules')
        .map((entry) => entry.name)
    } catch {
      profileNames = []
    }
  }

  const matched = []
  const inspected = []
  for (const profile of profileNames) {
    const dir = join(profilesDir, profile)
    const patchPath = join(dir, 'cordis.patch.yml')
    const pkgPath = join(dir, 'package.json')
    if (!existsSync(patchPath) && !existsSync(pkgPath)) continue
    inspected.push(profile)

    if (existsSync(patchPath)) {
      try {
        const text = readFileSync(patchPath, 'utf8')
        if (/tripo-connector|dsh-tripo-connector/.test(text)) {
          matched.push(`${profile} (${patchPath})`)
        }
      } catch {
        // unreadable patch
      }
    }

    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
        const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
        const deps = pkg?.dependencies ?? {}
        if (bundles.includes('dsh-tripo-connector') || Object.hasOwn(deps, 'dsh-tripo-connector')) {
          matched.push(`${profile} (${pkgPath})`)
        }
      } catch {
        // unreadable package.json
      }
    }
  }

  if (matched.length > 0) {
    return { status: 'pass', detail: matched.join('; '), matched }
  }
  if (inspected.length === 0) {
    return {
      status: 'warn',
      detail: profileFilter ? `profile "${profileFilter}" not found under ${profilesDir}` : `no DSH profiles found under ${profilesDir}`,
      matched: [],
    }
  }
  return {
    status: 'fail',
    detail: `not wired in checked profile(s): ${inspected.join(', ')}`,
    matched: [],
  }
}

// Allow unit tests to import `inspectProfileWiring` without executing the CLI.
// realpathSync handles relative paths, Windows junctions, and npx/npm bin symlinks.
const isMain = (() => {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]).toLowerCase() === realpathSync(fileURLToPath(import.meta.url)).toLowerCase()
  } catch {
    return false
  }
})()
if (isMain) {
  // ── 1. Local files ──────────────────────────────────────────────────────────
  record(
    'plugin files present',
    existsSync(join(pluginRoot, 'index.js')) && existsSync(join(pluginRoot, 'lib', 'tripo.mjs')) ? 'pass' : 'fail',
    pluginRoot,
    'reinstall the plugin (`dsh plugin add dsh-tripo-connector`), or run doctor from inside the connector checkout',
  )

  const state = tokenState()
  record(
    'token file',
    state.state === 'missing' ? 'fail' : 'pass',
    state.state === 'missing' ? `no usable token at ${tokenFile()}` : `${tokenFile()} (${state.state})`,
    'run `npx dsh-tripo-login` (or `npx dsh-tripo-login --agent` for AI agents)',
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
      'run `npx dsh-tripo-login` — without it, an expired access token cannot be renewed',
    )
    record(
      'refresh lock',
      existsSync(`${tokenFile()}.lock`) ? 'warn' : 'pass',
      existsSync(`${tokenFile()}.lock`) ? 'lock file exists (another refresh may be in flight)' : 'no stale lock',
      'if this persists for over a minute, delete the .lock file',
    )
  }

  // ── 2. Token really works ───────────────────────────────────────────────────
  const config = readConfig()
  let token
  try {
    token = await currentAccessToken({ proxy: config.proxy })
    record('token accepted by Tripo', 'pass', `${token.length} chars`)
  } catch (error) {
    record(
      'token accepted by Tripo',
      'fail',
      humanizeError(error),
      'run `npx dsh-tripo-login` (or `npx dsh-tripo-login --agent` for AI agents)',
    )
  }

  // ── 3. Upstream MCP reachable, with the bridge's exact header discipline ────
  if (token) {
    try {
      const init = await request(config.proxy, REMOTE, {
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
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dsh-tripo-doctor', version: '1.3.0' } },
        }),
        timeoutMs: 30_000,
      })
      const text = init.body.toString('utf8')
      const sessionId = init.headers['mcp-session-id']
      record('MCP initialize', init.status === 200 && /"result"/.test(text) ? 'pass' : 'fail', `HTTP ${init.status}`, 'check the network, or the proxy setting')

      if (init.status === 200) {
        const listHeaders = {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'user-agent': BROWSER_UA,
          authorization: `Bearer ${token}`,
        }
        if (sessionId) listHeaders['mcp-session-id'] = sessionId
        const list = await request(config.proxy, REMOTE, {
          method: 'POST',
          headers: listHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
          timeoutMs: 30_000,
        })
        const listText = list.body.toString('utf8')
        let upstreamTools = []
        try {
          const parsed = JSON.parse(listText)
          if (Array.isArray(parsed?.result?.tools)) upstreamTools = parsed.result.tools
        } catch {
          // Fallback if upstream ever responds with SSE
        }
        const names = upstreamTools.length
          ? upstreamTools.map((t) => t.name)
          : [...new Set([...listText.matchAll(/"name"\s*:\s*"([a-zA-Z0-9_]+)"/g)].map((m) => m[1]))]
        const { sanitizeToolsList } = await import('../index.js')
        const dshCount = upstreamTools.length ? sanitizeToolsList(upstreamTools).length : names.filter((n) => n !== 'tripo_upload_image').length
        record(
          'tools/list',
          names.length ? 'pass' : 'fail',
          `${names.length} upstream -> ${dshCount} DSH-compatible tools${sessionId ? '' : ' (no session id; Tripo does not issue one)'}`,
          'Tripo returned an empty tool list; check the account',
        )
      }
    } catch (error) {
      record('MCP reachable', 'fail', humanizeError(error), 'check the network, or the proxy setting')
    }

    // The rule that breaks every tool call if a future edit forwards Origin.
    try {
      const rejected = await request(config.proxy, REMOTE, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'user-agent': BROWSER_UA,
          authorization: `Bearer ${token}`,
          origin: 'http://127.0.0.1:0',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
        timeoutMs: 30_000,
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

  // ── 4. The live Host bridge ─────────────────────────────────────────────────
  const bridgeFile = join(dshHome(), 'tripo-connector.bridge.json')
  let bridge
  try {
    bridge = JSON.parse(readFileSync(bridgeFile, 'utf8'))
  } catch {
    bridge = undefined
  }
  if (!bridge?.url) {
    record('running bridge', 'warn', 'no bridge marker — is DSH running with this plugin?', 'start or restart DSH, then run `npx dsh-tripo-doctor` again')
  } else {
    try {
      const health = await fetch(`${bridge.url.replace(/\/mcp$/, '')}/healthz`, { signal: AbortSignal.timeout(5_000) })
      const body = await health.json()
      record(
        'running bridge',
        health.ok ? 'pass' : 'fail',
        `${bridge.url} (pid ${body.pid}, toolLoading ${body.toolLoading ?? 'unknown'}, sign-in ${body.signIn}, ${body.toolsCached} tools cached)`,
      )
    } catch {
      record(
        'running bridge',
        'warn',
        `marker points at ${bridge.url} but nothing answers`,
        'a stale marker from a crashed Host; restart DSH',
      )
    }
  }

  // ── 5. Profile wiring (supports any DSH_HOME and any profile / install mode)
  const wiring = inspectProfileWiring(dshHome(), requestedProfile)
  record(
    'profile entry',
    wiring.status,
    wiring.detail,
    'run `dsh plugin add dsh-tripo-connector` or add the insert row from docs/INSTALL.md to your profile cordis.patch.yml',
  )

  // ── 6. DSH build actually provides mcpManager ──────────────────────────────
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
    let registeredEntry
    const fake = {
      effect: (factory) => {
        const disposer = factory()
        disposers.push(disposer)
        return disposer
      },
      inject: (deps, callback) => {
        if (deps.includes('mcpManager')) {
          fake.mcpManager = {
            register: (_serverName, entry) => {
              registered = true
              registeredEntry = entry
              return () => {}
            },
          }
          callback(fake)
        }
      },
    }
    await apply(fake, {})
    record(
      'mcpManager.register works',
      registered ? 'pass' : 'fail',
      registered ? `server "tripo" would be registered (toolLoading=${registeredEntry?.toolLoading ?? 'default'})` : 'inject never fired',
      'this DSH build may not provide mcpManager (it comes from dsh-web-app)',
    )
  } catch (error) {
    record('mcpManager.register works', 'fail', humanizeError(error), 'see the raw error above')
  } finally {
    for (const dispose of disposers) {
      try {
        await dispose?.()
      } catch {
        // best effort
      }
    }
    try {
      if (markerBefore === undefined) rmSync(bridgeFile, { force: true })
      else writeFileSync(bridgeFile, markerBefore)
    } catch {
      // non-fatal
    }
  }

  // ── Report ─────────────────────────────────────────────────────────────────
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
}

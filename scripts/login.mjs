#!/usr/bin/env node
/**
 * Sign-in CLI for the Tripo Studio MCP connector (`npx dsh-tripo-login`).
 *
 * Works in three modes:
 *   1. Interactive one-shot (default):
 *        npx dsh-tripo-login
 *      Opens the browser, waits for the loopback callback, saves tokens.
 *   2. Lazy AI-agent mode (`--agent` / `--detached`):
 *        npx dsh-tripo-login --agent [--no-open] [--json] [--force]
 *      Starts a detached loopback callback listener (10 min timeout), waits
 *      until it is actively listening, then IMMEDIATELY prints the Tripo
 *      authorization URL and exits 0. The AI sends that link to the user in
 *      chat; the user just clicks "Authorize" (zero terminal commands needed).
 *   3. Paste-callback fallback (`--callback "<url>"`):
 *        npx dsh-tripo-login --callback "http://127.0.0.1:8901/callback?code=...&state=..."
 *      If the user authorized on another device/browser where localhost cannot
 *      reach the listener, they paste the final address-bar URL to the AI and
 *      the AI finishes token exchange in one command.
 *
 * Other flags:
 *   npx dsh-tripo-login --status [--json]   # check current sign-in state
 *   npx dsh-tripo-login --sign-out          # forget the stored token
 *   npx dsh-tripo-login --no-open           # print URL without opening a browser
 */
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  authorize,
  clearTokens,
  completeAuthorizationFromCallback,
  configFile,
  currentAccessToken,
  humanizeError,
  log,
  openBrowser,
  prepareAuthorization,
  readConfig,
  readTokens,
  redactProxy,
  tokenFile,
  urlFile,
  writeConfig,
} from '../lib/tripo.mjs'
import { installAntigravityPlugin } from './setup-antigravity.mjs'

const args = process.argv.slice(2)
const argv = new Set(args)
const has = (...names) => names.some((name) => argv.has(name))
const readFlag = (name) => {
  const eq = args.find((a) => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}

const asJson = has('--json')
const noOpen = has('--no-open')
const here = dirname(fileURLToPath(import.meta.url))
const finishScript = join(here, 'login-finish.mjs')

const mask = (value) => (value ? `${String(value).slice(0, 12)}…(${String(value).length} chars)` : '(none)')

function statusObject() {
  const bundle = readTokens()
  if (!bundle?.accessToken) {
    return {
      connected: false,
      tokenFile: tokenFile(),
      next: 'npx dsh-tripo-login (or `npx dsh-tripo-login --agent` for AI agents)',
    }
  }
  const now = Math.floor(Date.now() / 1000)
  const expiresInSec = bundle.expiresAt ? bundle.expiresAt - now : undefined
  return {
    connected: true,
    tokenFile: tokenFile(),
    accessPreview: mask(bundle.accessToken),
    hasRefreshToken: Boolean(bundle.refreshToken),
    expiresInSec,
    clientId: bundle.clientId ?? null,
    flow: bundle.flow ?? null,
  }
}

function printStatus() {
  const info = statusObject()
  if (asJson) {
    console.log(JSON.stringify(info, null, 2))
    return info.connected ? 0 : 1
  }
  if (!info.connected) {
    console.log('Tripo: not connected.')
    console.log(`  token file: ${info.tokenFile}`)
    console.log(`  next      : ${info.next}`)
    return 1
  }
  const left = info.expiresInSec
  console.log('Tripo: connected.')
  console.log(`  token file : ${info.tokenFile}`)
  console.log(`  access     : ${info.accessPreview}`)
  console.log(`  refresh    : ${info.hasRefreshToken ? 'stored (rotates on every refresh)' : 'MISSING'}`)
  console.log(
    `  expires    : ${
      left === undefined ? 'unknown' : left > 0 ? `in ${Math.floor(left / 60)} min` : `expired ${Math.floor(-left / 60)} min ago`
    }`,
  )
  console.log(`  client     : ${info.clientId ?? '(unknown)'}`)
  console.log(`  flow       : ${info.flow ?? '(unrecorded)'}`)
  if (left !== undefined && left <= 0 && info.hasRefreshToken) {
    console.log('  note       : expired, but the next tool call refreshes it silently')
  }
  return 0
}

async function waitForListenerHealth(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(400) })
      if (res.ok) return true
    } catch {
      // keep waiting until bound
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

if (has('--status', '-s')) process.exit(printStatus())

if (has('--sign-out', '--logout')) {
  clearTokens()
  if (asJson) {
    console.log(JSON.stringify({ signedOut: true, tokenFile: tokenFile() }, null, 2))
  } else {
    console.log('Tripo: signed out (token file cleared).')
    console.log('Running Tripo tasks on the server are NOT cancelled.')
  }
  process.exit(0)
}

const setupTarget = readFlag('--setup')
if (setupTarget !== undefined) {
  if (setupTarget.toLowerCase() !== 'antigravity') {
    console.error(`Unsupported --setup target: ${setupTarget} (supported: antigravity)`)
    process.exit(1)
  }
  const result = installAntigravityPlugin({ local: has('--local') })
  if (asJson) {
    console.log(JSON.stringify({ status: 'installed', target: 'antigravity', ...result }, null, 2))
  } else {
    console.log(`Installed Antigravity plugin "tripo-studio" (${result.version}, mode=${result.mode})`)
    console.log(`  dir  : ${result.pluginDir}`)
    console.log('  next : run `npx -y -p dsh-tripo-connector dsh-tripo-login --agent` if not signed in yet')
    console.log('  tip  : Antigravity discovers ~/.gemini/config/plugins/tripo-studio/ automatically; disable "tripo-3d" if you do not use the REST API balance')
  }
  process.exit(0)
}

const setProxyArg = readFlag('--set-proxy')
const clearProxyFlag = has('--clear-proxy')
const setToolLoadingArg = readFlag('--set-tool-loading')
if (setProxyArg !== undefined || clearProxyFlag || setToolLoadingArg !== undefined) {
  const patch = {}
  if (clearProxyFlag) patch.proxy = null
  else if (setProxyArg !== undefined) {
    try {
      new URL(setProxyArg)
    } catch {
      console.error(`Invalid proxy URL: ${setProxyArg} (expected e.g. http://127.0.0.1:7897)`)
      process.exit(1)
    }
    patch.proxy = setProxyArg
  }
  if (setToolLoadingArg !== undefined) {
    if (setToolLoadingArg !== 'on-demand' && setToolLoadingArg !== 'eager') {
      console.error(`Invalid --set-tool-loading value: ${setToolLoadingArg} (must be "on-demand" or "eager")`)
      process.exit(1)
    }
    patch.toolLoading = setToolLoadingArg
  }
  const updated = writeConfig(patch)
  const view = {
    configFile: configFile(),
    proxy: redactProxy(updated.proxy),
    toolLoading: updated.toolLoading,
    port: updated.port,
  }
  if (asJson) {
    console.log(JSON.stringify(view, null, 2))
  } else {
    console.log(`Updated ${view.configFile}`)
    console.log(`  proxy       : ${view.proxy}`)
    console.log(`  toolLoading : ${view.toolLoading}`)
    console.log('Note: restart DSH (or edit cordis.patch.yml) for the running bridge to pick up new proxy/toolLoading settings.')
  }
  process.exit(0)
}

const config = readConfig()
const callbackArg = readFlag('--callback')

if (callbackArg) {
  try {
    await completeAuthorizationFromCallback(callbackArg, {
      proxy: config.proxy,
      flow: 'authorization_code_callback_paste',
    })
    await currentAccessToken({ proxy: config.proxy })
    if (asJson) {
      console.log(JSON.stringify({ status: 'connected', ...statusObject() }, null, 2))
    } else {
      console.log('')
      printStatus()
      console.log('')
      console.log('Done. No restart needed: the bridge re-reads the token on every request.')
    }
    process.exit(0)
  } catch (error) {
    log('ERROR', `tripo callback login failed: ${error?.message ?? error}`)
    const msg = humanizeError(error)
    if (asJson) {
      console.log(JSON.stringify({ status: 'error', error: msg }, null, 2))
    } else {
      console.error(`Sign-in failed: ${msg}`)
    }
    process.exit(1)
  }
}

// ── Lazy AI-agent mode: non-blocking, detached listener + immediate URL ──────
if (has('--agent', '--detached')) {
  const force = has('--force')
  if (!force) {
    try {
      await currentAccessToken({ proxy: config.proxy })
      const info = statusObject()
      if (asJson) {
        console.log(JSON.stringify({ status: 'already_connected', ...info }, null, 2))
      } else {
        console.log('STATUS: ALREADY_CONNECTED')
        printStatus()
        console.log('No sign-in needed. Pass --force to sign in with a different account.')
      }
      process.exit(0)
    } catch {
      // Not connected or refresh failed — proceed to start fresh OAuth.
    }
  }

  try {
    const timeoutSec = Math.max(60, Number(readFlag('--timeout') ?? 600))
    const { authUrl, port, redirectUri } = await prepareAuthorization({
      proxy: config.proxy,
      callbackPort: config.callbackPort,
    })

    const child = spawn(process.execPath, [finishScript, '--timeout', String(timeoutSec)], {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
      env: process.env,
    })
    child.unref()

    const listening = await waitForListenerHealth(port)
    if (!noOpen) openBrowser(authUrl)

    const payload = {
      status: 'pending_user_authorization',
      authUrl,
      urlFile: urlFile(),
      callbackUrl: redirectUri,
      callbackPort: port,
      listenerReady: listening,
      timeoutSec,
      proxy: redactProxy(config.proxy),
      instructions: {
        userAction:
          'Open authUrl in a browser and approve Tripo Studio access. Tokens are saved automatically with no DSH restart required.',
        fallbackIfRemoteOrRefused:
          'If the browser lands on ERR_CONNECTION_REFUSED (remote machine or different device), copy the full address-bar callback URL and pass it to: npx dsh-tripo-login --callback "<pasted-url>"',
        verifyCommand: 'npx dsh-tripo-login --status',
      },
    }

    if (asJson) {
      console.log(JSON.stringify(payload, null, 2))
    } else {
      console.log('STATUS: PENDING_USER_AUTHORIZATION')
      console.log(`AUTH_URL: ${authUrl}`)
      console.log(`CALLBACK_LISTENER: ${redirectUri} (${listening ? `listening for ${Math.round(timeoutSec / 60)} min` : 'fallback paste mode'})`)
      console.log(`URL_FILE: ${urlFile()}`)
      console.log('')
      console.log('Next step for the user:')
      console.log('  1. Click AUTH_URL above and approve Tripo Studio access (do NOT use Tripo\'s Claude/Codex MCP link — that uses a different OAuth client).')
      console.log('  2. Once approved, close the tab — tokens save automatically, no DSH restart needed.')
      console.log('  3. If the browser shows ERR_CONNECTION_REFUSED (e.g. remote host/phone), copy the full address-bar URL and run:')
      console.log('     npx dsh-tripo-login --callback "<pasted-callback-url>"')
    }
    process.exit(0)
  } catch (error) {
    log('ERROR', `tripo agent login failed: ${error?.message ?? error}`)
    const msg = humanizeError(error)
    if (asJson) {
      console.log(JSON.stringify({ status: 'error', error: msg }, null, 2))
    } else {
      console.error(`Sign-in setup failed: ${msg}`)
    }
    process.exit(1)
  }
}

// ── Interactive one-shot mode ────────────────────────────────────────────────
console.log('Tripo Studio sign-in (MCP channel — not the Tripo API)')
console.log(`  proxy    : ${redactProxy(config.proxy)}`)
console.log(`  callback : http://127.0.0.1:${config.callbackPort}/callback (a free port is picked if this is busy)`)
console.log('')

try {
  await authorize({
    proxy: config.proxy,
    callbackPort: config.callbackPort,
    open: !noOpen,
    onUrl: (url) => {
      if (noOpen) {
        console.log('Open this URL to finish the sign-in:\n')
        console.log(url)
        console.log('')
      } else {
        console.log('A browser tab should open. If it does not, open this URL:\n')
        console.log(url)
        console.log('')
      }
      console.log(`URL file: ${urlFile()}`)
      console.log('Waiting for Tripo to call back…')
    },
  })
  // Prove the token actually works before claiming success: a stored token that
  // the server rejects is the failure mode people hit most often.
  await currentAccessToken({ proxy: config.proxy })
  console.log('')
  printStatus()
  console.log('')
  console.log('Done. No restart needed: the bridge re-reads the token on every request.')
  console.log('If the tools are not visible yet, restart DSH once so the plugin mounts.')
  process.exit(0)
} catch (error) {
  log('ERROR', `tripo login failed: ${error?.message ?? error}`)
  console.error('')
  console.error(`Sign-in failed: ${humanizeError(error)}`)
  console.error('')
  console.error('Things worth checking:')
  console.error('  - the callback port is free (change it in ~/.dsh/tripo-connector.config.json)')
  console.error('  - if you are behind a proxy, set it in the same file: { "proxy": "http://127.0.0.1:7897" }')
  console.error('  - for AI agents or remote machines, use: npx dsh-tripo-login --agent')
  console.error('  - run `npx dsh-tripo-doctor` afterwards; it names the next step for each failure')
  process.exit(1)
}

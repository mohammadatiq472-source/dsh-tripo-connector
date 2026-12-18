#!/usr/bin/env node
/**
 * Second half of the sign-in: listen on the loopback callback (or exchange a
 * pasted callback URL directly), store tokens, then exit.
 *
 * Also spawned detached by `npx dsh-tripo-login --agent` so an AI agent can
 * start the listener, immediately print the authorization link in chat, and let
 * the user finish with one click (or by pasting the final callback URL).
 *
 *   node scripts/login-finish.mjs                       # listen on pending port
 *   node scripts/login-finish.mjs --timeout 600         # custom wait limit (seconds)
 *   node scripts/login-finish.mjs --callback "<url>"    # paste-URL fallback
 */
import { createServer } from 'node:http'
import {
  completeAuthorizationFromCallback,
  humanizeError,
  landingPage,
  log,
  readConfig,
  readPending,
  tokenFile,
} from '../lib/tripo.mjs'

const args = process.argv.slice(2)
const readFlag = (name) => {
  const eq = args.find((a) => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}

const config = readConfig()
const callbackArg = readFlag('--callback')

if (callbackArg) {
  try {
    await completeAuthorizationFromCallback(callbackArg, {
      proxy: config.proxy,
      flow: 'authorization_code_callback_paste',
    })
    console.log(`Connected. Token saved to ${tokenFile()}`)
    process.exit(0)
  } catch (error) {
    console.error(`Token exchange failed: ${humanizeError(error)}`)
    log('ERROR', `tripo: callback paste exchange failed: ${error?.message ?? error}`)
    process.exit(1)
  }
}

const pending = readPending()
if (!pending?.clientId || !pending?.redirectUri) {
  console.error('No pending sign-in. Run `npx dsh-tripo-login --agent` or `node scripts/login-start.mjs` first.')
  console.error('(or use the one-shot flow: npx dsh-tripo-login)')
  process.exit(1)
}

const timeoutSec = Math.max(30, Number(readFlag('--timeout') ?? 600))
const port = Number(pending.port ?? new URL(pending.redirectUri).port)
console.log(`Listening for the Tripo callback on http://127.0.0.1:${port}/callback`)
console.log(`Waiting… (${Math.round(timeoutSec / 60)} minute limit)`)

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)

  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ ok: true, waiting: true, port }))
    return
  }

  if (url.pathname === '/cancel') {
    if (url.searchParams.get('state') !== pending.state) {
      res.writeHead(403).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ ok: true, cancelled: true }))
    shutdown(0)
    return
  }

  if (url.pathname !== '/callback') {
    res.writeHead(404).end()
    return
  }

  const error = url.searchParams.get('error')
  const code = url.searchParams.get('code')
  const ok = !error && code && url.searchParams.get('state') === pending.state

  if (!ok) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(landingPage({ ok: false, message: error ?? 'state mismatch or no code' }))
    log('WARN', `tripo: callback rejected (${error ?? 'state mismatch'})`)
    shutdown(1)
    return
  }

  try {
    await completeAuthorizationFromCallback(url.toString(), {
      proxy: config.proxy,
      flow: 'authorization_code_listener',
    })
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(landingPage({ ok: true }))
    console.log(`\nConnected. Token saved to ${tokenFile()}`)
    shutdown(0)
  } catch (exchangeError) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(landingPage({ ok: false, message: String(exchangeError?.message ?? exchangeError) }))
    console.error(`\nToken exchange failed: ${humanizeError(exchangeError)}`)
    log('ERROR', `tripo: token exchange failed: ${exchangeError?.message ?? exchangeError}`)
    shutdown(1)
  }
})

const timer = setTimeout(() => {
  console.error('\nTimed out waiting for the callback.')
  shutdown(1)
}, timeoutSec * 1000)

function shutdown(code) {
  clearTimeout(timer)
  server.close(() => process.exit(code))
  setTimeout(() => process.exit(code), 1500).unref()
}

server.on('error', (error) => {
  console.error(`Cannot listen on :${port} — ${error.message}`)
  process.exit(1)
})
server.listen(port, '127.0.0.1')

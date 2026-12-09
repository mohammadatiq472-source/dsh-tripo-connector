#!/usr/bin/env node
/**
 * Second half of the sign-in: listen on the loopback callback, exchange the code
 * for tokens, store them, then exit. Run this BEFORE the browser reaches Tripo's
 * redirect (or while the tab sits on the consent screen).
 *
 * The port comes from the pending file, not from the config: `login-start.mjs`
 * already registered that exact redirect URI with Tripo, and listening on a
 * different port means the callback never arrives.
 */
import { createServer } from 'node:http'
import { readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { postForm, writeTokens, readConfig, dshHome, humanizeError, landingPage, log, tokenFile, REMOTE } from '../lib/tripo.mjs'

const config = readConfig()
const pendingFile = join(dshHome(), 'tripo-connector.pending.json')
let pending
try {
  pending = JSON.parse(readFileSync(pendingFile, 'utf8'))
} catch {
  console.error('No pending sign-in. Run `node scripts/login-start.mjs` first.')
  console.error('(or use the one-shot flow: npm run login)')
  process.exit(1)
}

const port = Number(pending.port ?? new URL(pending.redirectUri).port)
console.log(`Listening for the Tripo callback on http://127.0.0.1:${port}/callback`)
console.log('Waiting… (5 minute limit)')

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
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
    const tokens = await postForm(
      config.proxy,
      pending.tokenEndpoint,
      {
        grant_type: 'authorization_code',
        code,
        client_id: pending.clientId,
        redirect_uri: pending.redirectUri,
        code_verifier: pending.verifier,
      },
      'token exchange',
    )
    writeTokens({
      version: 3,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      issuer: pending.issuer,
      resource: REMOTE,
      tokenEndpoint: pending.tokenEndpoint,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: tokens.expires_in ? Math.floor(Date.now() / 1000) + tokens.expires_in : 0,
      savedAt: new Date().toISOString(),
      flow: 'authorization_code_two_step',
    })
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(landingPage({ ok: true }))
    log('INFO', `tripo: tokens stored in ${tokenFile()}`)
    console.log(`\nConnected. Token saved to ${tokenFile()}`)
    try {
      unlinkSync(pendingFile)
    } catch {}
    shutdown(0)
  } catch (exchangeError) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(landingPage({ ok: false, message: String(exchangeError?.message ?? exchangeError) }))
    console.error(`\nToken exchange failed: ${humanizeError(exchangeError)}`)
    log('ERROR', `tripo: token exchange failed: ${exchangeError?.message ?? exchangeError}`)
    shutdown(1)
  }
})

const timer = setTimeout(() => {
  console.error('\nTimed out waiting for the callback.')
  shutdown(1)
}, 5 * 60_000)

function shutdown(code) {
  clearTimeout(timer)
  server.close(() => process.exit(code))
  setTimeout(() => process.exit(code), 1500)
}

server.on('error', (error) => {
  console.error(`Cannot listen on :${port} — ${error.message}`)
  process.exit(1)
})
server.listen(port, '127.0.0.1')

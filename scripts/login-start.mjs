#!/usr/bin/env node
/**
 * Two-step sign-in, for the case where the browser round-trip outlives the
 * process (a reaped terminal, an approval that takes ten minutes).
 *
 *   node scripts/login-start.mjs   → registers a client, prints the URL, and
 *                                    writes the PKCE verifier + state to disk.
 *                                    Exits immediately.
 *   node scripts/login-finish.mjs  → starts the loopback callback listener and
 *                                    waits for Tripo to redirect back.
 *
 * Start `login-finish.mjs` BEFORE the browser reaches Tripo's redirect, or the
 * tab lands on ERR_CONNECTION_REFUSED. For the normal one-shot path use
 * `npx dsh-tripo-login` (or `npx dsh-tripo-login --agent` for AI agents), which cannot get that ordering wrong.
 *
 * The callback port is resolved here (and recorded in the pending file), because
 * the redirect URI is registered with Tripo at this point: if the configured port
 * is busy, this picks a free one and `login-finish` listens on the same one.
 */
import { writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { getJson, postJson, pickCallbackPort, readConfig, dshHome, ISSUER, REMOTE, SCOPE, log } from '../lib/tripo.mjs'
import { join } from 'node:path'

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const config = readConfig()

const meta = await getJson(config.proxy, `${ISSUER}/.well-known/oauth-authorization-server`, 'metadata')
const port = await pickCallbackPort(config.callbackPort)
if (port !== config.callbackPort) {
  console.log(`(port ${config.callbackPort} is busy; using ${port} for the callback)`)
}
const redirectUri = `http://127.0.0.1:${port}/callback`
const registration = await postJson(
  config.proxy,
  meta.registration_endpoint,
  {
    client_name: 'DeepSeek Harness',
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: SCOPE,
  },
  'client registration',
)

const verifier = b64url(randomBytes(48))
const state = b64url(randomBytes(16))
const query = new URLSearchParams({
  response_type: 'code',
  client_id: registration.client_id,
  redirect_uri: redirectUri,
  scope: SCOPE,
  state,
  code_challenge: b64url(createHash('sha256').update(verifier).digest()),
  code_challenge_method: 'S256',
  resource: REMOTE,
})
const url = `${meta.authorization_endpoint}?${query}`

const pending = {
  clientId: registration.client_id,
  redirectUri,
  port,
  verifier,
  state,
  url,
  tokenEndpoint: meta.token_endpoint,
  issuer: meta.issuer ?? ISSUER,
  createdAt: new Date().toISOString(),
}
const file = join(dshHome(), 'tripo-connector.pending.json')
writeFileSync(file, JSON.stringify(pending, null, 2), { mode: 0o600 })
log('INFO', `tripo: pending sign-in written to ${file}`)

console.log(url)

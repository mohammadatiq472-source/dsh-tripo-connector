#!/usr/bin/env node
/**
 * Device-code sign-in — kept as a documented dead end, not a working path.
 *
 * Tripo's discovery document *advertises*
 * `urn:ietf:params:oauth:grant-type:device_code`, and it advertises
 * `device_authorization_endpoint`. Both are true and both are useless, because
 * dynamic client registration refuses to create a client that may use it:
 *
 *   POST /oauth2/register {grant_types:["urn:...:device_code"]}
 *   → 400 invalid_client_metadata "grant_types contains an unsupported grant type"
 *
 * Registering a plain `authorization_code` client and then calling
 * `/oauth2/device/auth` with it returns `400 invalid_grant`. Both were re-tested
 * while writing this file; the endpoint is advertised but not provisioned.
 *
 * So this script exists to give that answer immediately, in one place, instead of
 * letting the next person spend an afternoon on it. `npx dsh-tripo-login` (loopback +
 * PKCE) is the flow that works.
 *
 *   node scripts/login-device.mjs          # prints the finding and exits 1
 *   node scripts/login-device.mjs --probe  # re-run the two live probes first
 */
import { ISSUER, REMOTE, SCOPE, getJson, postForm, postJson } from '../lib/tripo.mjs'

const probe = process.argv.includes('--probe')

const explanation = `
Device-code sign-in is not available for Tripo Studio.

Tripo's discovery document advertises a device authorization endpoint, but client
registration rejects the device_code grant type:

  grant_types contains an unsupported grant type   (HTTP 400, invalid_client_metadata)

and an authorization_code client cannot use it either:

  invalid_grant                                     (HTTP 400)

Use the loopback + PKCE flow instead:

  npx dsh-tripo-login
  npx dsh-tripo-login --agent   # non-blocking mode for AI agents
`

if (!probe) {
  console.error(explanation)
  process.exit(1)
}

const meta = await getJson('', `${ISSUER}/.well-known/oauth-authorization-server`, 'metadata')
console.log(`device_authorization_endpoint advertised: ${Boolean(meta.device_authorization_endpoint)}`)

try {
  await postJson(
    '',
    meta.registration_endpoint,
    {
      client_name: 'dsh-tripo-device-probe',
      redirect_uris: ['http://127.0.0.1:8901/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['urn:ietf:params:oauth:grant-type:device_code', 'refresh_token'],
      response_types: ['code'],
      scope: SCOPE,
    },
    'device client registration',
  )
  console.log('registration with device_code: accepted (Tripo changed behaviour — the flow may work now)')
} catch (error) {
  console.log(`registration with device_code: rejected — ${String(error?.message ?? error).slice(0, 200)}`)
}

try {
  const reg = await postJson(
    '',
    meta.registration_endpoint,
    {
      client_name: 'dsh-tripo-device-probe-2',
      redirect_uris: ['http://127.0.0.1:8901/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: SCOPE,
    },
    'code client registration',
  )
  try {
    const device = await postForm('', meta.device_authorization_endpoint, { client_id: reg.client_id, scope: SCOPE, resource: REMOTE }, 'device authorization')
    console.log(`device authorization with a code client: accepted (user_code ${String(device.user_code).length} chars) — the flow may work now`)
  } catch (error) {
    console.log(`device authorization with a code client: rejected — ${String(error?.message ?? error).slice(0, 200)}`)
  }
} catch (error) {
  console.log(`code client registration: failed — ${String(error?.message ?? error).slice(0, 200)}`)
}

console.error(explanation)
process.exit(1)

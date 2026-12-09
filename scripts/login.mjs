#!/usr/bin/env node
/**
 * Terminal sign-in for the Tripo connector — the one command a user needs.
 *
 * Why a CLI at all: DSH's own MCP OAuth client cannot complete Tripo's flow (the
 * OAuth host Cloudflare-403s a non-browser user agent), and the Plugins-page
 * "Connect" button that the original connector used depends on a
 * `connectorAccounts` service this DSH build does not provide. A CLI has no such
 * dependency: it runs the flow itself and writes a token file the plugin reads.
 *
 * Why one process rather than the old start/finish pair: the callback port is
 * chosen *before* the client is registered, and `lib/tripo.mjs` falls back to an
 * OS-assigned port when the configured one is busy. The old two-step flow could
 * register one port and listen on another, which is exactly the
 * `ERR_CONNECTION_REFUSED` people were hitting.
 *
 *   npm run login              # sign in (or re-sign in)
 *   npm run login -- --status  # is a usable token stored?
 *   npm run login -- --sign-out
 *   npm run login -- --no-open # print the URL instead of opening a browser
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  authorize,
  clearTokens,
  currentAccessToken,
  dshHome,
  humanizeError,
  readConfig,
  readTokens,
  tokenFile,
  log,
} from '../lib/tripo.mjs'

const argv = new Set(process.argv.slice(2))
const has = (...names) => names.some((name) => argv.has(name))

const mask = (value) => (value ? `${String(value).slice(0, 12)}…(${String(value).length} chars)` : '(none)')

function printStatus() {
  const bundle = readTokens()
  if (!bundle?.accessToken) {
    console.log('Tripo: not connected.')
    console.log(`  token file: ${tokenFile()}`)
    console.log('  next      : npm run login')
    return 1
  }
  const now = Math.floor(Date.now() / 1000)
  const left = bundle.expiresAt ? bundle.expiresAt - now : undefined
  console.log('Tripo: connected.')
  console.log(`  token file : ${tokenFile()}`)
  console.log(`  access     : ${mask(bundle.accessToken)}`)
  console.log(`  refresh    : ${bundle.refreshToken ? 'stored (rotates on every refresh)' : 'MISSING'}`)
  console.log(
    `  expires    : ${
      left === undefined ? 'unknown' : left > 0 ? `in ${Math.floor(left / 60)} min` : `expired ${Math.floor(-left / 60)} min ago`
    }`,
  )
  console.log(`  client     : ${bundle.clientId ?? '(unknown)'}`)
  console.log(`  flow       : ${bundle.flow ?? '(unrecorded)'}`)
  if (left !== undefined && left <= 0 && bundle.refreshToken) {
    console.log('  note       : expired, but the next tool call refreshes it silently')
  }
  return 0
}

if (has('--status', '-s')) process.exit(printStatus())

if (has('--sign-out', '--logout')) {
  clearTokens()
  console.log('Tripo: signed out (token file cleared).')
  console.log('Running Tripo tasks on the server are NOT cancelled.')
  process.exit(0)
}

const config = readConfig()
console.log('Tripo Studio sign-in (MCP channel — not the Tripo API)')
console.log(`  proxy    : ${config.proxy || '(direct)'}`)
console.log(`  callback : http://127.0.0.1:${config.callbackPort}/callback (a free port is picked if this is busy)`)
console.log('')

try {
  await authorize({
    proxy: config.proxy,
    callbackPort: config.callbackPort,
    onUrl: (url) => {
      // Always publish the URL to a file as well: when this runs detached (or on
      // a machine whose default browser is not the one the user wants), the
      // caller reads the file and opens the tab itself.
      const urlFile = join(dshHome(), 'tripo-connector.url')
      try {
        writeFileSync(urlFile, url, { mode: 0o600 })
      } catch {
        // non-fatal
      }
      if (has('--no-open')) {
        console.log('Open this URL to finish the sign-in:\n')
        console.log(url)
        console.log('')
      } else {
        console.log('A browser tab should open. If it does not, open this URL:\n')
        console.log(url)
        console.log('')
      }
      console.log(`URL file: ${urlFile}`)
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
  console.error('  - try again with --no-open and paste the URL into a browser yourself')
  console.error('  - run `npm run doctor` afterwards; it names the next step for each failure')
  process.exit(1)
}

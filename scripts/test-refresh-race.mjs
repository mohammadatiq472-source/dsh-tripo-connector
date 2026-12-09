/**
 * Cross-process refresh race test, with the refresh path actually exercised.
 *
 * Why the extra machinery: Tripo ROTATES the refresh token on every refresh
 * (verified). So a naive test that forces a refresh against a throwaway copy of
 * the token file would leave the *real* store holding a refresh token that Tripo
 * has already invalidated — it would break the user's session to prove a point.
 *
 * The safe shape used here:
 *   1. copy the token store into an isolated DSH_HOME and age it past expiry,
 *   2. spawn N processes that all demand a token at once — they race the lock,
 *   3. copy the rotated store BACK to the real home, because the refresh really
 *      did rotate the pair and the real store must follow.
 *
 * Step 3 runs even when the assertions fail, so a failed run never leaves the
 * real store stale.
 *
 *   node scripts/test-refresh-race.mjs [count]
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const count = Number(process.argv[2] ?? 4)
const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(here, '..')
const child = join(here, 'test-refresh-child.mjs')

const realHome = process.env.DSH_HOME || join(process.env.USERPROFILE ?? process.env.HOME, '.dsh')
const realToken = join(realHome, 'tripo-connector.json')
if (!existsSync(realToken)) {
  console.log(`SKIP  no token store at ${realToken}`)
  process.exit(0)
}

const sandbox = join(tmpdir(), `tripo-race-${process.pid}`)
mkdirSync(sandbox, { recursive: true })
const sandboxToken = join(sandbox, 'tripo-connector.json')

// Age the copy so every child must refresh. This is the only reason a sandbox
// exists: the real store must never be handed an artificially expired token.
const bundle = JSON.parse(readFileSync(realToken, 'utf8'))
bundle.expiresAt = Math.floor(Date.now() / 1000) - 60
writeFileSync(sandboxToken, JSON.stringify(bundle, null, 2), { mode: 0o600 })
const refreshHash = (value) => JSON.stringify(value?.refreshToken ?? '').length
console.log(`sandbox ${sandbox}; refresh token present = ${Boolean(bundle.refreshToken)}`)

const env = { ...process.env, DSH_HOME: sandbox }
const runs = Array.from({ length: count }, () =>
  new Promise((resolve) => {
    const proc = spawn(process.execPath, [child], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    proc.stdout.on('data', (d) => (out += d))
    proc.stderr.on('data', (d) => (out += d))
    proc.on('close', (code) => resolve({ code, out: out.trim() }))
  }),
)

let passed = 0
let failed = 0
const check = (label, ok, detail = '') => {
  if (ok) {
    passed++
    console.log(`PASS  ${label}${detail ? `  (${detail})` : ''}`)
  } else {
    failed++
    console.log(`FAIL  ${label}${detail ? `  (${detail})` : ''}`)
  }
  return ok
}

try {
  const results = await Promise.all(runs)
  for (const [index, result] of results.entries()) {
    check(
      `child ${index + 1} refreshed successfully`,
      result.code === 0 && /^OK \d+$/.test(result.out),
      result.out || `exit ${result.code}`,
    )
  }

  const rotated = JSON.parse(readFileSync(sandboxToken, 'utf8'))
  check('sandbox token is now in the future', rotated.expiresAt > Math.floor(Date.now() / 1000))
  check('refresh token was rotated by Tripo', rotated.refreshToken !== bundle.refreshToken,
    `len ${refreshHash(bundle)} -> ${refreshHash(rotated)}`)
  check('no lock file left behind', !existsSync(`${sandboxToken}.lock`))
} finally {
  // The refresh rotated the real pair on Tripo's side, so the real store must
  // adopt the result even when an assertion above failed.
  const rotated = JSON.parse(readFileSync(sandboxToken, 'utf8'))
  if (rotated.refreshToken && rotated.accessToken) {
    copyFileSync(sandboxToken, realToken)
    console.log('propagated rotated token back to', realToken)
  }
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

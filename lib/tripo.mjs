/**
 * Shared Tripo plumbing: endpoints, a proxy-aware HTTP client, the OAuth flow and
 * the token store.
 *
 * Two facts about Tripo shape every decision here:
 *
 * 1. Its OAuth endpoints sit behind Cloudflare, which rejects non-browser user
 *    agents (HTTP 403, "error 1010"). So every OAuth call carries browser-shaped
 *    headers. That is also why DSH's own OAuth client cannot do this sign-in.
 * 2. Its MCP endpoint does the opposite: it rejects *any* Origin header with
 *    `403 origin_denied`. So the MCP path must never send Origin — the two paths
 *    deliberately do not share a header set.
 *
 * The token store is a plain JSON file under DSH_HOME (mode 0600), not DSH's
 * credential service: the CLI sign-in runs outside a Cordis context and cannot
 * reach `ctx.credentials`, and one store both sides can read is simpler than two.
 */
import { request as httpsRequest } from 'node:https'
import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const REMOTE = 'https://msapi.tripo3d.ai/mcp'
export const ISSUER = 'https://oauth.tripo3d.ai'
export const SCOPE =
  'openid offline_access asset:read asset:download asset:upload asset:create asset:edit task:read task:cancel'

/** Browser-shaped UA. Tripo's CDN 403s anything that looks like a script. */
export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh')
export const tokenFile = () => join(dshHome(), 'tripo-connector.json')
export const configFile = () => join(dshHome(), 'tripo-connector.config.json')
export const pendingFile = () => join(dshHome(), 'tripo-connector.pending.json')
export const urlFile = () => join(dshHome(), 'tripo-connector.url')
export const logFile = () => join(dshHome(), 'tripo-connector.log')

/** Windows has no /tmp; a hard-coded POSIX path is the classic way to lose logs. */
export const fallbackLogFile = () => join(tmpdir(), 'tripo-connector.log')

export function log(level, message) {
  const line = `${new Date().toISOString()} ${level} ${message}\n`
  for (const file of [logFile(), fallbackLogFile()]) {
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, line, { flag: 'a' })
      return
    } catch {
      // try the next location
    }
  }
}

/** Machine-local settings; a proxy is the exception, not the rule. */
export function readConfig(overrides = {}) {
  let fromFile = {}
  try {
    fromFile = JSON.parse(readFileSync(configFile(), 'utf8'))
  } catch {
    // absent or unreadable: defaults
  }
  const cleanOverrides = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined))
  const merged = { ...fromFile, ...cleanOverrides }
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || ''
  return {
    proxy: merged.proxy ?? envProxy,
    port: Number(merged.port ?? 0),
    callbackPort: Number(merged.callbackPort ?? 8901),
    toolLoading: merged.toolLoading === 'eager' ? 'eager' : 'on-demand',
  }
}

/** Persist machine-local settings in `~/.dsh/tripo-connector.config.json` atomically. */
export function writeConfig(patch = {}) {
  const file = configFile()
  let current = {}
  try {
    current = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // absent or unreadable: start fresh
  }
  const next = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === null) delete next[key]
    else next[key] = value
  }
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 })
  renameSync(temp, file)
  return readConfig()
}

/** Redact credentials from a proxy URL before writing it to logs or /healthz. */
export function redactProxy(proxy) {
  if (!proxy) return 'none'
  try {
    const parsed = new URL(proxy)
    if (parsed.username || parsed.password) {
      parsed.username = '***'
      parsed.password = ''
    }
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return 'configured'
  }
}

/**
 * Open a streaming HTTPS request (direct or through an HTTP CONNECT proxy).
 *
 * Returns Node's `IncomingMessage` so callers can pipe `text/event-stream`
 * responses without buffering while still letting Node handle chunked encoding.
 */
export function openHttpsStream(proxy, url, { method = 'GET', headers = {}, body, timeoutMs = 60_000 } = {}) {
  const target = new URL(url)
  const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body)
  const sendHeaders = { ...headers }
  if (payload !== undefined && !Object.keys(sendHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    sendHeaders['content-length'] = payload.length
  }

  const dispatch = (extraOptions = {}) =>
    new Promise((resolve, reject) => {
      let settled = false
      const fail = (error) => {
        if (settled) return
        settled = true
        reject(error)
      }
      const isHttp = target.protocol === 'http:'
      const requester = isHttp ? httpRequest : httpsRequest
      const req = requester(
        {
          hostname: target.hostname,
          port: Number(target.port || (isHttp ? 80 : 443)),
          path: `${target.pathname}${target.search}`,
          method,
          headers: sendHeaders,
          agent: false,
          ...extraOptions,
        },
        (res) => {
          if (settled) {
            res.resume()
            return
          }
          settled = true
          resolve(res)
        },
      )
      req.on('error', fail)
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`request to ${target.host} timed out`)))
      if (payload !== undefined && payload.length > 0) req.write(payload)
      req.end()
    })

  if (!proxy) return dispatch()

  const proxyUrl = new URL(proxy)
  return new Promise((resolve, reject) => {
    const socket = netConnect(Number(proxyUrl.port || 80), proxyUrl.hostname)
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(error)
    }
    socket.setTimeout(timeoutMs, () => fail(new Error(`proxy connect to ${target.host} timed out`)))
    socket.on('error', fail)
    socket.once('connect', () => {
      const auth = proxyUrl.username
        ? `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
          ).toString('base64')}\r\n`
        : ''
      const authority = `${target.hostname}:${target.port || 443}`
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`)
    })
    let head = Buffer.alloc(0)
    const onHead = (chunk) => {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      socket.removeListener('data', onHead)
      socket.setTimeout(0)
      const status = Number(head.subarray(0, end).toString().split(' ')[1])
      if (status !== 200) return fail(new Error(`proxy CONNECT returned ${status}`))
      const leftover = head.subarray(end + 4)
      if (leftover.length > 0) socket.unshift(leftover)
      const secure = tlsConnect({ socket, servername: target.hostname })
      secure.once('error', fail)
      secure.once('secureConnect', () => {
        secure.removeListener('error', fail)
        socket.removeListener('error', fail)
        dispatch({ createConnection: () => secure }).then(
          (res) => {
            if (settled) {
              res.resume()
              return
            }
            settled = true
            resolve(res)
          },
          (error) => {
            secure.destroy()
            fail(error)
          },
        )
      })
    }
    socket.on('data', onHead)
  })
}

/** One HTTPS request, direct or through an HTTP proxy (CONNECT tunnel). */
export function request(proxy, url, { method = 'GET', headers = {}, body, timeoutMs = 60_000 } = {}) {
  return proxy ? proxyRequest(proxy, url, { method, headers, body, timeoutMs }) : directRequest(url, { method, headers, body, timeoutMs })
}

function collect(res, resolve) {
  const chunks = []
  res.on('data', (chunk) => chunks.push(chunk))
  res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
}

function directRequest(url, { method, headers, body, timeoutMs }) {
  const target = new URL(url)
  const isHttp = target.protocol === 'http:'
  const requester = isHttp ? httpRequest : httpsRequest
  return new Promise((resolve, reject) => {
    const req = requester(
      {
        hostname: target.hostname,
        port: target.port || (isHttp ? 80 : 443),
        path: `${target.pathname}${target.search}`,
        method,
        headers: { ...headers, ...(body !== undefined ? { 'content-length': Buffer.byteLength(body) } : {}) },
        agent: false,
      },
      (res) => collect(res, resolve),
    )
    req.on('error', reject)
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request to ${target.host} timed out`)))
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function proxyRequest(proxy, url, { method, headers, body, timeoutMs }) {
  const target = new URL(url)
  const proxyUrl = new URL(proxy)
  return new Promise((resolve, reject) => {
    const socket = netConnect(Number(proxyUrl.port || 80), proxyUrl.hostname)
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(error)
    }
    socket.setTimeout(timeoutMs, () => fail(new Error(`proxy connect to ${target.host} timed out`)))
    socket.on('error', fail)
    socket.once('connect', () => {
      const auth = proxyUrl.username
        ? `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
          ).toString('base64')}\r\n`
        : ''
      socket.write(
        `CONNECT ${target.hostname}:${target.port || 443} HTTP/1.1\r\nHost: ${target.hostname}:${
          target.port || 443
        }\r\n${auth}\r\n`,
      )
    })
    let head = Buffer.alloc(0)
    const onHead = (chunk) => {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      socket.removeListener('data', onHead)
      const status = Number(head.subarray(0, end).toString().split(' ')[1])
      if (status !== 200) return fail(new Error(`proxy CONNECT returned ${status}`))
      start()
    }
    socket.on('data', onHead)
    const start = () => {
      const secure = tlsConnect({ socket, servername: target.hostname }, () => {
        const lines = [
          `${method} ${target.pathname}${target.search} HTTP/1.1`,
          `Host: ${target.hostname}`,
          'Accept-Encoding: identity',
          'Connection: close',
        ]
        for (const [key, value] of Object.entries(headers)) if (value !== undefined) lines.push(`${key}: ${value}`)
        if (body !== undefined) lines.push(`Content-Length: ${Buffer.byteLength(body)}`)
        secure.write(lines.join('\r\n') + '\r\n\r\n')
        if (body !== undefined) secure.write(body)
      })
      secure.on('error', fail)
      let raw = Buffer.alloc(0)
      secure.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk])
      })
      secure.on('end', () => {
        const sep = raw.indexOf('\r\n\r\n')
        if (sep < 0) return fail(new Error('malformed HTTP response from Tripo'))
        const headerText = raw.subarray(0, sep).toString()
        const status = Number(headerText.split(' ')[1])
        const responseHeaders = {}
        for (const line of headerText.split('\r\n').slice(1)) {
          const at = line.indexOf(':')
          if (at > 0) responseHeaders[line.slice(0, at).toLowerCase()] = line.slice(at + 1).trim()
        }
        let payload = raw.subarray(sep + 4)
        if (responseHeaders['transfer-encoding'] === 'chunked') payload = dechunk(payload)
        settled = true
        resolve({ status, headers: responseHeaders, body: payload })
      })
    }
  })
}

function dechunk(input) {
  const out = []
  let offset = 0
  while (offset < input.length) {
    const lineEnd = input.indexOf('\r\n', offset)
    if (lineEnd < 0) break
    const size = parseInt(input.subarray(offset, lineEnd).toString(), 16)
    if (!Number.isFinite(size) || size === 0) break
    out.push(input.subarray(lineEnd + 2, lineEnd + 2 + size))
    offset = lineEnd + 2 + size + 2
  }
  return Buffer.concat(out)
}

async function asJson(promise, label) {
  const res = await promise
  const text = res.body.toString('utf8')
  if (res.status < 200 || res.status >= 300) {
    log('WARN', `tripo ${label}: HTTP ${res.status} ${text.slice(0, 200)}`)
    throw new Error(`Tripo ${label} failed with HTTP ${res.status}: ${text.slice(0, 200)}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`Tripo ${label} returned non-JSON: ${text.slice(0, 200)}`)
  }
}

/**
 * Rewrite a failure into something the reader can act on.
 *
 * Every branch below comes from a failure actually observed on this connector,
 * not from imagination:
 *   - `invalid_grant` after Tripo rotated the refresh token,
 *   - `invalid_token` on an access token that outlived its hour,
 *   - Cloudflare `error 1010` when a script-shaped UA hits the OAuth host,
 *   - `origin_denied` when an Origin header leaks into the MCP path,
 *   - `moderation_rejected` on a high-resolution photo of a real face.
 * The raw text is appended rather than swallowed: hiding it would make the next
 * debugging session start from zero.
 *
 * @param {unknown} error
 * @returns {string} one sentence plus one concrete next step.
 */
export function humanizeError(error) {
  const raw = error instanceof Error ? error.message : String(error ?? 'unknown error')
  const explain = (what, next) => `${what} → ${next} (raw: ${raw.slice(0, 180)})`

  if (/not connected yet|no token|no refresh token/i.test(raw)) {
    return explain(
      'Tripo Studio is not signed in on this machine.',
      'run `npx dsh-tripo-login` (or for AI agents, run `npx dsh-tripo-login --agent` and send the authorization URL to the user), then retry',
    )
  }
  if (/invalid_grant|invalid_token|\b401\b/i.test(raw)) {
    return explain(
      'The Tripo sign-in is no longer valid (the token was rotated or revoked).',
      'run `npx dsh-tripo-login` (or `npx dsh-tripo-login --agent` for AI agents) — one browser round-trip',
    )
  }
  if (/error[ _]?code:? ?1010|error 1010|Just a moment/i.test(raw)) {
    return explain(
      "Tripo's OAuth host rejected the request as a non-browser client.",
      'this is a connector bug rather than an account problem — please report it with the raw text',
    )
  }
  if (/origin_denied/i.test(raw)) {
    return explain(
      'The MCP endpoint rejected the request because it carried an Origin header.',
      'this is a connector bug — the bridge must never forward Origin',
    )
  }
  if (/moderation_rejected|content polic|sensitive/i.test(raw)) {
    return explain(
      "Tripo's moderation rejected the input image.",
      'use a smaller or non-photographic image, or re-draw it with an image model first',
    )
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|timed out|socket hang up/i.test(raw)) {
    return explain(
      'Could not reach Tripo.',
      'check the network; behind a proxy, set it in ~/.dsh/tripo-connector.config.json as {"proxy":"http://127.0.0.1:7897"}',
    )
  }
  return raw
}

/** Browser-shaped headers for the OAuth path ONLY. Never used for /mcp. */
const oauthHeaders = { accept: 'application/json', 'user-agent': BROWSER_UA, origin: ISSUER, referer: `${ISSUER}/` }

export const postForm = (proxy, url, fields, label) =>
  asJson(
    request(proxy, url, {
      method: 'POST',
      headers: { ...oauthHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    }),
    label,
  )

export const postJson = (proxy, url, payload, label) =>
  asJson(
    request(proxy, url, {
      method: 'POST',
      headers: { ...oauthHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    label,
  )

export const getJson = (proxy, url, label) =>
  asJson(request(proxy, url, { headers: { accept: 'application/json', 'user-agent': BROWSER_UA } }), label)

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export function readTokens() {
  try {
    return JSON.parse(readFileSync(tokenFile(), 'utf8'))
  } catch {
    return undefined
  }
}

/** Atomic write with 0600: a token file readable by other users is a leak. */
export function writeTokens(tokens) {
  const file = tokenFile()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(tokens, null, 2), { mode: 0o600 })
  renameSync(temp, file)
  try {
    chmodSync(file, 0o600)
  } catch {
    // Windows ignores POSIX modes; the file is still user-scoped
  }
}

export function clearTokens() {
  const file = tokenFile()
  if (existsSync(file)) writeFileSync(file, '{}', { mode: 0o600 })
}

export function openBrowser(url) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open'
  const child = spawn(command, [url], { stdio: 'ignore', detached: true })
  child.on('error', (error) => log('WARN', `tripo: could not open a browser (${error.message})`))
  child.unref()
}

export function readPending() {
  try {
    return JSON.parse(readFileSync(pendingFile(), 'utf8'))
  } catch {
    return undefined
  }
}

export function writePending(pending) {
  const file = pendingFile()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(pending, null, 2), { mode: 0o600 })
  renameSync(temp, file)
}

export function clearPending() {
  try {
    unlinkSync(pendingFile())
  } catch {
    // already gone
  }
}

/** Ask any previous background callback listener to shut down cleanly. */
export async function cancelPendingListener(pending) {
  if (!pending?.port || !pending?.state) return
  try {
    await fetch(`http://127.0.0.1:${pending.port}/cancel?state=${encodeURIComponent(pending.state)}`, {
      signal: AbortSignal.timeout(1000),
    })
  } catch {
    // listener already exited or not running
  }
}

/**
 * Step 1 of OAuth sign-in: pick a free callback port, register a PKCE public
 * client, persist `tripo-connector.pending.json` and `tripo-connector.url`, and
 * return the authorization URL without blocking.
 */
export async function prepareAuthorization({ proxy, callbackPort } = {}) {
  const previous = readPending()
  if (previous) await cancelPendingListener(previous)

  const meta = await getJson(proxy, `${ISSUER}/.well-known/oauth-authorization-server`, 'metadata')
  const port = await pickCallbackPort(Number(callbackPort ?? 8901))
  const redirectUri = `http://127.0.0.1:${port}/callback`
  const registration = await postJson(
    proxy,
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
  log('INFO', `tripo: registered client ${registration.client_id} (callback :${port})`)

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
  const authUrl = `${meta.authorization_endpoint}?${query}`

  const pending = {
    clientId: registration.client_id,
    redirectUri,
    port,
    verifier,
    state,
    url: authUrl,
    tokenEndpoint: meta.token_endpoint,
    issuer: meta.issuer ?? ISSUER,
    metadata: {
      issuer: meta.issuer,
      authorization_endpoint: meta.authorization_endpoint,
      token_endpoint: meta.token_endpoint,
    },
    createdAt: new Date().toISOString(),
  }
  writePending(pending)
  try {
    const file = urlFile()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, authUrl, { mode: 0o600 })
  } catch {
    // non-fatal
  }
  return { pending, authUrl, port, redirectUri }
}

/** Parse `code`, `state`, and `error` from a pasted callback URL or query string. */
export function parseCallbackInput(rawInput) {
  const trimmed = String(rawInput ?? '').trim()
  if (!trimmed) throw new Error('Callback URL is empty.')
  let parsed
  try {
    parsed = /^https?:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : new URL(`http://127.0.0.1/callback?${trimmed.replace(/^\?/, '')}`)
  } catch {
    throw new Error('Could not parse the callback URL. Paste the full http://127.0.0.1:.../callback?code=...&state=... URL.')
  }
  return {
    code: parsed.searchParams.get('code') ?? '',
    state: parsed.searchParams.get('state') ?? '',
    error: parsed.searchParams.get('error') ?? '',
    errorDescription: parsed.searchParams.get('error_description') ?? '',
  }
}

/**
 * Exchange an authorization code + saved pending PKCE state for Tripo tokens.
 * Used both by the loopback callback listener and by `--callback "<url>"` paste mode.
 */
export async function completeAuthorizationFromCallback(callbackInput, { proxy, flow = 'authorization_code_callback' } = {}) {
  const pending = readPending()
  if (!pending?.clientId || !pending?.verifier || !pending?.tokenEndpoint) {
    throw new Error('No pending sign-in found. Start one first with: npx dsh-tripo-login --agent')
  }
  const { code, state, error, errorDescription } = parseCallbackInput(callbackInput)
  if (error) {
    throw new Error(`Tripo rejected authorization: ${error}${errorDescription ? ` (${errorDescription})` : ''}`)
  }
  if (!code) {
    throw new Error('The pasted URL does not contain an authorization `code` parameter.')
  }
  if (pending.state && state !== pending.state) {
    throw new Error('Authorization `state` does not match the latest pending sign-in. Run `npx dsh-tripo-login --agent` again and use the newest link.')
  }

  const tokens = await postForm(
    proxy,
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
  const bundle = {
    version: 3,
    clientId: pending.clientId,
    redirectUri: pending.redirectUri,
    issuer: pending.issuer ?? ISSUER,
    resource: REMOTE,
    tokenEndpoint: pending.tokenEndpoint,
    metadata: pending.metadata ?? { issuer: pending.issuer ?? ISSUER, token_endpoint: pending.tokenEndpoint },
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: tokens.expires_in ? Math.floor(Date.now() / 1000) + tokens.expires_in : 0,
    savedAt: new Date().toISOString(),
    flow,
  }
  writeTokens(bundle)
  clearPending()
  await cancelPendingListener(pending)
  log('INFO', 'tripo: tokens stored')
  return bundle
}

function waitForCode(port, state, { timeoutMs = 5 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
      if (url.pathname !== '/callback') return res.writeHead(404).end()
      const error = url.searchParams.get('error')
      const code = url.searchParams.get('code')
      const ok = !error && code && url.searchParams.get('state') === state
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        .end(landingPage({ ok, message: error ?? '' }))
      clearTimeout(timer)
      server.close()
      if (ok) resolve(code)
      else reject(new Error(error ?? 'Tripo returned no authorization code'))
    })
    const timer = setTimeout(() => {
      server.close()
      reject(new Error(`Tripo authorization timed out after ${Math.round(timeoutMs / 60_000)} minutes`))
    }, timeoutMs)
    server.on('error', (error) => {
      clearTimeout(timer)
      reject(new Error(`loopback callback on :${port} failed (${error.message})`))
    })
    server.listen(port, '127.0.0.1', () =>
      log('INFO', `tripo: waiting for the sign-in on http://127.0.0.1:${port}/callback`),
    )
  })
}

/**
 * Pick a loopback port for the OAuth callback.
 *
 * Why this is not just `config.callbackPort`: the flow registers the redirect
 * URI with Tripo *before* the browser opens, so the port has to be free at that
 * moment. On a machine where 8901 is taken (an earlier crashed sign-in, another
 * tool), the old code registered 8901, the listener failed, and the browser got
 * `ERR_CONNECTION_REFUSED` with nothing explaining why. Asking the OS for a free
 * port when the configured one is busy removes that whole failure class.
 *
 * @param {number} preferred
 * @returns {Promise<number>} a port that is free right now.
 */
export function pickCallbackPort(preferred) {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', (error) => {
      if (error?.code !== 'EADDRINUSE') return reject(error)
      // Preferred port busy: let the OS choose, which cannot collide.
      const fallback = createServer()
      fallback.once('error', reject)
      fallback.listen(0, '127.0.0.1', () => {
        const address = fallback.address()
        const port = typeof address === 'object' && address !== null ? address.port : 0
        fallback.close(() => resolve(port))
      })
    })
    probe.listen(preferred, '127.0.0.1', () => probe.close(() => resolve(preferred)))
  })
}

/**
 * Full authorization-code + PKCE flow. Resolves the stored token bundle.
 * `onUrl` lets the CLI print the URL when no browser can be opened.
 */
export async function authorize({ proxy, callbackPort, onUrl, timeoutMs, open = true } = {}) {
  const { pending, authUrl, port } = await prepareAuthorization({ proxy, callbackPort })
  // `port`, not `callbackPort`: registration already told Tripo which redirect
  // URI to use, and listening anywhere else means the callback never arrives.
  const pendingCode = waitForCode(port, pending.state, { timeoutMs })
  onUrl?.(authUrl, { port, redirectUri: pending.redirectUri })
  if (open) openBrowser(authUrl)
  const code = await pendingCode
  log('INFO', 'tripo: authorization code received')
  return completeAuthorizationFromCallback(
    `${pending.redirectUri}?${new URLSearchParams({ code, state: pending.state })}`,
    { proxy, flow: 'authorization_code' },
  )
}

/** Lock file guarding a refresh, so two processes cannot rotate one refresh token. */
export const lockFile = () => `${tokenFile()}.lock`

/** A lock older than this is abandoned by a crashed process, not held by a live one. */
const LOCK_STALE_MS = 60_000

/**
 * Take the cross-process refresh lock, or return undefined if someone holds it.
 *
 * This matters more than it looks: Tripo ROTATES the refresh token on every
 * refresh (verified — the stored token's hash changes each time). Two processes
 * that both read the same refresh token and both refresh will each get a new
 * pair, and whichever writes last silently invalidates the other's. The symptom
 * is an intermittent `invalid_grant` that looks like a corrupt store.
 *
 * @returns a release function, or undefined when the lock is held elsewhere.
 */
function takeLock() {
  const file = lockFile()
  mkdirSync(dirname(file), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 })
      return () => {
        try {
          unlinkSync(file)
        } catch {
          // already gone: another attempt reclaimed it
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      // Stale lock from a killed process: reclaim it rather than deadlock forever.
      let age = 0
      try {
        age = Date.now() - statSync(file).mtimeMs
      } catch {
        continue // vanished between EEXIST and stat: retry immediately
      }
      if (age < LOCK_STALE_MS) return undefined
      try {
        unlinkSync(file)
      } catch {
        // lost the reclaim race; the retry loop decides
      }
    }
  }
  return undefined
}

/**
 * Sign-in state, without touching the network.
 *
 * The plugin and the CLI both need this to say something useful before the first
 * paid tool call: "not signed in" and "signed in but the token is stale" are
 * different instructions to the user.
 *
 * @returns {{ state: 'missing'|'expired'|'fresh', bundle?: object, expiresInSec?: number }}
 */
export function tokenState() {
  const bundle = readTokens()
  if (!bundle?.accessToken) return { state: 'missing' }
  const now = Math.floor(Date.now() / 1000)
  const expiresInSec = bundle.expiresAt ? bundle.expiresAt - now : undefined
  // A refresh token makes an expired access token a non-event: the next call
  // silently refreshes. Without one, the user really does have to sign in again.
  if (expiresInSec !== undefined && expiresInSec <= 120 && !bundle.refreshToken) {
    return { state: 'expired', bundle, expiresInSec }
  }
  return { state: 'fresh', bundle, expiresInSec }
}

/**
 * Current access token, refreshed when it is within two minutes of expiry.
 *
 * Two layers of single-flight, because both races are real:
 *   - in-process (`refreshing`): concurrent tool calls must not each refresh.
 *   - cross-process (`takeLock` + re-read): the DSH Host and a CLI script share
 *     one token file, and the refresh token rotates, so a second refresh would
 *     invalidate the first. The holder re-reads after locking, so a token that
 *     someone else already rotated is used instead of refreshed again.
 */
let refreshing
export async function currentAccessToken({ proxy, forceRefresh = false, failedToken } = {}) {
  // If another in-process refresh is already running, wait for it first.
  // When a forced refresh was requested after an upstream 401, reuse the result
  // if it already rotated past `failedToken`; otherwise proceed to force one.
  if (refreshing) {
    if (!forceRefresh) return refreshing
    try {
      const candidate = await refreshing
      if (!failedToken || candidate !== failedToken) return candidate
    } catch {
      // Fall through so a caller with a fresh lock opportunity can surface or retry.
    }
  }

  const run = (async () => {
    const bundle = readTokens()
    if (!bundle?.accessToken) throw new Error('Tripo is not connected yet. Run: npx dsh-tripo-login')
    const isFresh = (item) => Boolean(item?.accessToken && (!item.expiresAt || item.expiresAt - Math.floor(Date.now() / 1000) > 120))

    if (!forceRefresh && isFresh(bundle)) return bundle.accessToken
    if (forceRefresh && failedToken && bundle.accessToken !== failedToken && isFresh(bundle)) {
      return bundle.accessToken
    }
    if (!bundle.refreshToken) throw new Error('Tripo token expired and no refresh token is stored. Run: npx dsh-tripo-login')

    const release = takeLock()
    if (release === undefined) {
      // Another process is refreshing. Wait for it to land a fresh token rather
      // than racing it; give up only after the access token's own lifetime.
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        const current = readTokens()
        if (isFresh(current) && (!forceRefresh || !failedToken || current.accessToken !== failedToken)) {
          return current.accessToken
        }
      }
      throw new Error('Tripo token refresh is held by another process and did not finish; retry shortly')
    }

    try {
      // Re-read under the lock: whoever held it before us may have rotated the
      // pair already, and using the rotated refresh token is the whole point.
      const fresh = readTokens()
      if (isFresh(fresh) && (!forceRefresh || (failedToken && fresh.accessToken !== failedToken))) {
        return fresh.accessToken
      }
      const source = fresh?.refreshToken ? fresh : bundle
      const tokens = await postForm(
        proxy,
        source.tokenEndpoint ?? `${ISSUER}/oauth2/token`,
        { grant_type: 'refresh_token', refresh_token: source.refreshToken, client_id: source.clientId },
        'token refresh',
      )
      const next = {
        ...source,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token ?? source.refreshToken,
        expiresAt: tokens.expires_in ? Math.floor(Date.now() / 1000) + tokens.expires_in : 0,
        refreshedAt: new Date().toISOString(),
      }
      writeTokens(next)
      log('INFO', forceRefresh ? 'tripo: access token refreshed (forced after 401)' : 'tripo: access token refreshed')
      return next.accessToken
    } finally {
      release()
    }
  })()

  refreshing = run
  try {
    return await run
  } finally {
    if (refreshing === run) refreshing = undefined
  }
}

/** The page the browser lands on after sign-in. English + Chinese, dark + light. */
export function landingPage({ ok, message = '' }) {
  const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c])
  const en = ok
    ? ['Connected', 'Tripo Studio is linked. You can close this tab and go back to DSH.', 'The sign-in is already saved.']
    : ['Not connected', 'Tripo Studio did not confirm the sign-in.', 'Close this tab and run the login again.']
  const zh = ok
    ? ['已连接', 'Tripo Studio 已连上。可以关掉这个标签页，回到 DSH。', '登录信息已经保存。']
    : ['未连接', 'Tripo Studio 没有确认这次登录。', '关掉这个标签页，重新跑一次登录。']
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light">
<title>${ok ? 'Tripo Studio connected' : 'Tripo Studio — not connected'}</title>
<style>
:root{--bg0:#0e1014;--bg1:#151922;--card:#171b24;--line:#262c39;--ink:#eef1f7;--muted:#98a2b6;--ok:#46c48b;--bad:#f2626b}
@media (prefers-color-scheme:light){:root{--bg0:#f4f5f8;--bg1:#eceef3;--card:#fff;--line:#e2e5ec;--ink:#161a22;--muted:#5d6879;--ok:#17945f;--bad:#c8343f}}
*{box-sizing:border-box}html,body{height:100%}
body{margin:0;display:grid;place-items:center;padding:24px;background:radial-gradient(1200px 600px at 50% -10%,var(--bg1),var(--bg0) 70%);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Noto Sans SC',sans-serif}
.card{width:min(420px,100%);background:var(--card);border:1px solid var(--line);border-radius:18px;padding:30px 28px 24px;box-shadow:0 24px 60px -30px #0008}
h1{font-size:19px;margin:0 0 8px}p{margin:0;color:var(--muted)}
.badge{display:inline-block;margin-bottom:14px;padding:4px 10px;border-radius:999px;font-size:12px;background:${ok ? '#46c48b22' : '#f2626b22'};color:${ok ? 'var(--ok)' : 'var(--bad)'}}
.why{margin-top:14px;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--bg1);font:12.5px/1.5 ui-monospace,Menlo,monospace;color:var(--muted);word-break:break-word}
.hint{margin-top:18px;padding-top:16px;border-top:1px solid var(--line);color:var(--muted);font-size:13px}
</style></head><body><main class="card">
<div class="badge" data-zh="${esc(zh[0])}">${esc(en[0])}</div>
<h1 data-zh="${esc(zh[0])}">${esc(en[0])}</h1>
<p data-zh="${esc(zh[1])}">${esc(en[1])}</p>
${message ? `<div class="why">${esc(message)}</div>` : ''}
<div class="hint" data-zh="${esc(zh[2])}">${esc(en[2])}</div>
</main><script>
if(navigator.language&&navigator.language.toLowerCase().startsWith('zh')){for(const n of document.querySelectorAll('[data-zh]'))n.textContent=n.dataset.zh}
</script></body></html>`
}

export { randomUUID }

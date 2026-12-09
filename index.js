/**
 * Tripo Studio MCP connector for DSH.
 *
 * What this is: a loopback bridge that holds a Tripo Studio OAuth grant and
 * speaks authenticated MCP to `https://msapi.tripo3d.ai/mcp` on behalf of DSH's
 * MCP client. It is the **MCP** channel (Studio subscription credits), not the
 * **API** channel (`openapi.tripo3d.ai`, separate billing, `tsk_…` keys). The two
 * are unrelated services; see README.md.
 *
 * Why a bridge at all: DSH's MCP client sends exactly the `headers` an entry
 * declares and nothing else, and has no OAuth client for an endpoint that answers
 * `401 authorization_required`. Tripo's access token lasts about an hour and its
 * refresh needs a browser-shaped User-Agent (the OAuth host Cloudflare-403s
 * anything script-like). So something must hold the refresh token and mint a
 * bearer token per request. That is this plugin.
 *
 * Two header rules are asymmetric and load-bearing:
 *   - OAuth endpoints (oauth.tripo3d.ai) REQUIRE browser-shaped origin/referer/UA,
 *     else 403 error 1010.
 *   - The MCP endpoint (msapi.tripo3d.ai/mcp) REJECTS any Origin header with
 *     `403 origin_denied`. So the bridge rebuilds the upstream header set from an
 *     allow-list and never forwards Origin/Referer/Cookie.
 *
 * The bridge binds an *ephemeral* loopback port. A fixed port is the classic way
 * to lose this plugin: a second Host instance (or a leftover process) takes 8899,
 * the registration still points there, and the tools silently talk to a stranger.
 * Reading the port back from `server.address()` makes that impossible.
 *
 * Persistence is not this file's job: it comes from the entry in the profile's
 * `cordis.patch.yml`, which the loader re-applies on every Host start. See
 * docs/INSTALL.md.
 */
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { currentAccessToken, humanizeError, tokenState, dshHome, log, REMOTE, BROWSER_UA } from './lib/tripo.mjs'

export const name = 'dsh-tripo-connector'

/** Server name registered with mcpManager; also the tool namespace (`mcp__tripo__*`). */
const SERVER_NAME = 'tripo'

/** Request headers the MCP transport owns; everything else is rebuilt deliberately. */
const FORWARD_REQUEST_HEADERS = [
  'accept',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]

/** Response headers the MCP transport needs; anything else is dropped. */
const FORWARD_RESPONSE_HEADERS = [
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'cache-control',
]

/** Budget for one upstream call. Generous: some Tripo tools poll server-side. */
const UPSTREAM_TIMEOUT_MS = 300_000

/**
 * Cached `tools/list` result.
 *
 * Why: before the first sign-in, DSH's transport asks for the tool list, gets an
 * error, and registers nothing — the Plugins page shows the connector with no
 * tools and no explanation. Serving the last known list instead means the tools
 * appear, and *calling* one returns the "run npm run login" message, which is
 * where a person actually looks.
 */
const toolsCacheFile = () => join(dshHome(), 'tripo-connector.tools.json')

/** Where the running bridge publishes its ephemeral port, for `npm run doctor`. */
const bridgeFile = () => join(dshHome(), 'tripo-connector.bridge.json')

function readToolsCache() {
  try {
    const cached = JSON.parse(readFileSync(toolsCacheFile(), 'utf8'))
    return Array.isArray(cached?.tools) && cached.tools.length ? cached.tools : undefined
  } catch {
    return undefined
  }
}

function writeToolsCache(tools) {
  try {
    const file = toolsCacheFile()
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ savedAt: new Date().toISOString(), tools }, null, 2), { mode: 0o600 })
    renameSync(temp, file)
  } catch {
    // A cache miss only costs a worse first-run message; never fail a request.
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) {
    res.end()
    return
  }
  res
    .writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extraHeaders })
    .end(JSON.stringify(payload))
}

/** JSON-RPC error that keeps the caller's id, so the transport can match it. */
function jsonRpcError(res, status, code, message, id = null) {
  sendJson(res, status, { jsonrpc: '2.0', id, error: { code, message } })
}

/**
 * Answer a request locally, without Tripo.
 *
 * Only used when no usable token exists. `initialize` and `tools/list` are
 * answered so the transport completes its handshake and the tools stay visible;
 * anything that would spend credits fails with an instruction instead.
 *
 * @returns {boolean} true when the request was fully handled here.
 */
function answerWithoutUpstream(req, res, body, reason) {
  let message
  try {
    message = JSON.parse(body.toString('utf8') || '{}')
  } catch {
    return false
  }
  if (Array.isArray(message)) return false

  const method = message?.method
  const id = message?.id ?? null

  if (method === 'initialize') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'tripo', version: '0.4.0' },
        instructions: reason,
      },
    })
    return true
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    res.writeHead(202).end()
    return true
  }

  if (method === 'tools/list') {
    const tools = readToolsCache()
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      // An empty list is honest: claiming tools that cannot run would make the
      // failure look like a Tripo outage rather than a missing sign-in.
      result: { tools: tools ?? [] },
    })
    return true
  }

  if (method === 'tools/call') {
    // Surfaced as a tool error, not a transport error: the agent reads it and
    // can relay the next step to the user.
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: reason }], isError: true },
    })
    return true
  }

  return false
}

/**
 * Build the loopback bridge. It speaks plain JSON-RPC on 127.0.0.1 and speaks
 * authenticated HTTPS to Tripo, minting a fresh bearer token per request.
 * @param {{ proxy?: string }} options - resolved machine config.
 * @returns {import('node:http').Server} an unstarted server.
 */
function createBridge({ proxy }) {
  return createServer(async (req, res) => {
    try {
      if (req.url === '/healthz') {
        const state = tokenState()
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          upstream: REMOTE,
          signIn: state.state,
          expiresInSec: state.expiresInSec ?? null,
          toolsCached: readToolsCache()?.length ?? 0,
        })
        return
      }

      if (req.url !== '/mcp') {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
        return
      }

      const body = await readBody(req)

      let token
      try {
        token = await currentAccessToken({ proxy })
      } catch (error) {
        const reason = humanizeError(error)
        log('WARN', `tripo bridge: no usable token (${reason})`)
        // Answer the handshake locally so the tools stay mounted, and fail only
        // the calls that would actually need Tripo.
        if (answerWithoutUpstream(req, res, body, reason)) return
        jsonRpcError(res, 200, -32001, reason, parseId(body))
        return
      }

      const headers = {
        accept: req.headers.accept ?? 'application/json, text/event-stream',
        'content-type': req.headers['content-type'] ?? 'application/json',
        'user-agent': BROWSER_UA,
        authorization: `Bearer ${token}`,
      }
      for (const key of FORWARD_REQUEST_HEADERS) {
        const value = req.headers[key]
        if (value !== undefined) headers[key] = value
      }
      // Never forward origin/referer/cookie: the MCP endpoint 403s any Origin.

      const upstream = await fetch(REMOTE, {
        method: req.method,
        headers,
        body: body.length ? body : undefined,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })

      const outHeaders = {}
      for (const key of FORWARD_RESPONSE_HEADERS) {
        const value = upstream.headers.get(key)
        if (value !== null) outHeaders[key] = value
      }

      const contentType = upstream.headers.get('content-type') ?? ''
      if (contentType.includes('text/event-stream') && upstream.body) {
        // Stream, never buffer: an SSE body has no end until the session closes,
        // so buffering it would hang the call until the timeout.
        res.writeHead(upstream.status, outHeaders)
        Readable.fromWeb(upstream.body).on('error', () => res.end()).pipe(res)
        log('INFO', `tripo bridge: ${req.method} -> ${upstream.status} (streaming)`)
        return
      }

      const payload = Buffer.from(await upstream.arrayBuffer())
      log('INFO', `tripo bridge: ${req.method} -> ${upstream.status} (${body.length} B in, ${payload.length} B out)`)

      // Remember a good tool list so the next cold start can still show tools.
      if (upstream.status === 200 && /"tools"\s*:/.test(payload.toString('utf8'))) {
        try {
          const parsed = JSON.parse(payload.toString('utf8'))
          if (Array.isArray(parsed?.result?.tools)) writeToolsCache(parsed.result.tools)
        } catch {
          // SSE or a non-JSON body; nothing to cache.
        }
      }

      res.writeHead(upstream.status, outHeaders)
      res.end(payload)
    } catch (error) {
      const message = humanizeError(error)
      log('WARN', `tripo bridge: ${message}`)
      jsonRpcError(res, 502, -32000, message)
    }
  })
}

/** Best-effort id extraction, so an error can be matched to its request. */
function parseId(body) {
  try {
    const parsed = JSON.parse(body.toString('utf8') || '{}')
    return Array.isArray(parsed) ? null : parsed?.id ?? null
  } catch {
    return null
  }
}

/** Start listening on a loopback ephemeral port and resolve the bound port. */
function listen(server, requestedPort) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(new Error(`tripo bridge could not listen on 127.0.0.1:${requestedPort} (${error.message})`))
    server.once('error', onError)
    server.listen(requestedPort, '127.0.0.1', () => {
      server.off('error', onError)
      const address = server.address()
      resolve(typeof address === 'object' && address !== null ? address.port : requestedPort)
    })
  })
}

/** Publish the bound URL so `npm run doctor` can probe the live bridge. */
function publishBridge(url, port) {
  try {
    const file = bridgeFile()
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ url, port, pid: process.pid, startedAt: new Date().toISOString() }, null, 2), {
      mode: 0o600,
    })
    renameSync(temp, file)
  } catch {
    // Doctor degrades to "cannot locate the bridge"; not worth failing apply().
  }
}

function unpublishBridge() {
  try {
    unlinkSync(bridgeFile())
  } catch {
    // already gone, or never written
  }
}

export async function apply(ctx, rawConfig = {}) {
  // Port 0 = let the OS pick a free loopback port. A fixed port is only honoured
  // when the profile explicitly asks for one (debugging a proxy, mostly).
  const requestedPort = Number(rawConfig.port ?? 0)
  const proxy = rawConfig.proxy || process.env.HTTPS_PROXY || process.env.https_proxy || ''

  const bridge = createBridge({ proxy })
  const port = await listen(bridge, requestedPort)
  ctx.effect(() => () => bridge.close(), 'tripo: loopback bridge')

  const url = `http://127.0.0.1:${port}/mcp`
  publishBridge(url, port)
  ctx.effect(() => () => unpublishBridge(), 'tripo: bridge marker')

  const state = tokenState()
  log('INFO', `tripo: apply (proxy=${proxy || 'none'} bridge=${url} sign-in=${state.state})`)

  ctx.inject(['mcpManager'], (scope) => {
    scope.effect(
      () =>
        scope.mcpManager.register(SERVER_NAME, {
          transport: 'streamable-http',
          url,
          // A generation poll can take a while server-side; the transport's
          // 60 s default would cut those calls off.
          toolCallTimeoutMs: 180_000,
          startupTimeoutMs: 30_000,
        }),
      `tripo: MCP server "${SERVER_NAME}"`,
    )
    log('INFO', `tripo: MCP server "${SERVER_NAME}" registered at ${url}`)
    if (state.state === 'missing') {
      log('WARN', 'tripo: not signed in — run `npm run login` in the connector folder (tools stay visible; calls explain this)')
    } else if (state.state === 'expired') {
      log('WARN', 'tripo: token expired and no refresh token — run `npm run login`')
    }
  })
}

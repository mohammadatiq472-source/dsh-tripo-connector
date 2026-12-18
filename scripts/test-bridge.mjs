#!/usr/bin/env node
/**
 * Offline unit tests for the bridge and config plumbing (zero network calls,
 * zero Tripo credits, safe to run without signing in).
 *
 * Covers:
 *   1. `readConfig()` merges `~/.dsh/tripo-connector.config.json` and defaults
 *      `port: 0`, `toolLoading: 'on-demand'`, while allowing `'eager'` override.
 *   2. `tools/list` filters out `tripo_upload_image` and any `openai/fileParams`
 *      tool, and strips `outputSchema` and `_meta`.
 *   3. `initialize` rewrites upstream `instructions` to `DSH_INSTRUCTIONS`.
 *   4. Direct `tools/call` on `tripo_upload_image` returns a guided `isError: true`.
 *   5. Upstream `401` triggers one forced refresh (`forceRefresh: true, failedToken`)
 *      and replays the request cleanly; if refresh fails, `tools/call` returns an
 *      actionable `isError: true` instead of breaking the transport.
 *   6. HTTP CONNECT proxy tunneling in `openHttpsStream()` genuinely sends
 *      `CONNECT host:port HTTP/1.1` through the configured proxy.
 */
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DSH_INSTRUCTIONS, createBridge } from '../index.js'
import {
  completeAuthorizationFromCallback,
  openHttpsStream,
  readConfig,
  readPending,
  readTokens,
  redactProxy,
  writePending,
} from '../lib/tripo.mjs'
import { inspectProfileWiring } from './doctor.mjs'

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS  ${name}`)
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

const sandbox = mkdtempSync(join(tmpdir(), 'tripo-unit-'))
const prevHome = process.env.DSH_HOME
const prevHttpsProxy = process.env.HTTPS_PROXY
const prevLowerProxy = process.env.https_proxy
process.env.DSH_HOME = sandbox
delete process.env.HTTPS_PROXY
delete process.env.https_proxy

try {
  await test('readConfig() defaults to port 0 and toolLoading on-demand, reads config file', () => {
    writeFileSync(
      join(sandbox, 'tripo-connector.config.json'),
      JSON.stringify({ proxy: 'http://user:secret@127.0.0.1:7897', toolLoading: 'on-demand' }),
    )
    const cfg = readConfig()
    assert.equal(cfg.port, 0)
    assert.equal(cfg.proxy, 'http://user:secret@127.0.0.1:7897')
    assert.equal(cfg.toolLoading, 'on-demand')
    assert.equal(redactProxy(cfg.proxy), 'http://***@127.0.0.1:7897')

    const overridden = readConfig({ port: 8899, toolLoading: 'eager' })
    assert.equal(overridden.port, 8899)
    assert.equal(overridden.proxy, 'http://user:secret@127.0.0.1:7897')
    assert.equal(overridden.toolLoading, 'eager')

    // Undefined overrides must not clobber file settings.
    const withUndefined = readConfig({ port: undefined, proxy: undefined, toolLoading: undefined })
    assert.equal(withUndefined.proxy, 'http://user:secret@127.0.0.1:7897')
    assert.equal(withUndefined.toolLoading, 'on-demand')
  })

  await test('bridge filters tripo_upload_image, strips outputSchema/_meta, rewrites initialize', async () => {
    let seenHeaders = null
    const mockUpstream = createHttpServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        seenHeaders = req.headers
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, { 'content-type': 'application/json' })
        if (msg.method === 'initialize') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {} },
                instructions: 'recommended tripo-studio-mcp Skill: 0.1.14; use tripo_upload_image via openai/fileParams',
                serverInfo: { name: 'tripo.base.api.mcp', version: 'test' },
              },
            }),
          )
          return
        }
        if (msg.method === 'tools/list') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [
                  {
                    name: 'tripo_upload_image',
                    description: 'ChatGPT only',
                    _meta: { 'openai/fileParams': ['image'] },
                    inputSchema: { type: 'object' },
                    outputSchema: { type: 'object' },
                  },
                  {
                    name: 'tripo_future_file_tool',
                    description: 'Future file param tool',
                    _meta: { 'openai/fileParams': ['model'] },
                    inputSchema: { type: 'object' },
                  },
                  {
                    name: 'tripo_list_model_assets',
                    description: 'List models',
                    annotations: { readOnlyHint: true },
                    _meta: { internal: true },
                    inputSchema: { type: 'object', properties: {} },
                    outputSchema: { type: 'object', properties: { models: { type: ['null', 'array'] } } },
                  },
                ],
              },
            }),
          )
          return
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }))
      })
    })
    const upPort = await listen(mockUpstream)
    const bridge = createBridge({
      upstreamUrl: `http://127.0.0.1:${upPort}/mcp`,
      getToken: async () => 'tok_valid',
      toolLoading: 'on-demand',
    })
    const bPort = await listen(bridge)
    try {
      const post = async (payload, extraHeaders = {}) => {
        const r = await fetch(`http://127.0.0.1:${bPort}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders },
          body: JSON.stringify(payload),
        })
        return { status: r.status, json: await r.json() }
      }

      const init = await post(
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
        { origin: 'http://evil.local' },
      )
      assert.equal(init.status, 200)
      assert.equal(seenHeaders.origin, undefined, 'Origin must never be forwarded upstream')
      assert.equal(seenHeaders.authorization, 'Bearer tok_valid')
      assert.equal(init.json.result.instructions, DSH_INSTRUCTIONS)
      assert.ok(!init.json.result.instructions.includes('Skill: 0.1.14'))

      const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      assert.equal(list.status, 200)
      assert.equal(list.json.result.tools.length, 1)
      assert.equal(list.json.result.tools[0].name, 'tripo_list_model_assets')
      assert.equal(list.json.result.tools[0].outputSchema, undefined)
      assert.equal(list.json.result.tools[0]._meta, undefined)
      assert.deepEqual(list.json.result.tools[0].annotations, { readOnlyHint: true })

      const blocked = await post({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'tripo_upload_image', arguments: {} },
      })
      assert.equal(blocked.status, 200)
      assert.equal(blocked.json.result.isError, true)
      assert.match(blocked.json.result.content[0].text, /tripo_create_image_upload_grant/)

      const health = await (await fetch(`http://127.0.0.1:${bPort}/healthz`)).json()
      assert.equal(health.ok, true)
      assert.equal(health.toolLoading, 'on-demand')
      assert.equal(health.toolsCached, 1)
    } finally {
      await close(bridge)
      await close(mockUpstream)
    }
  })

  await test('bridge forces single-flight refresh and retries once on upstream 401', async () => {
    let upstreamCalls = 0
    const mockUpstream = createHttpServer((req, res) => {
      upstreamCalls += 1
      req.resume()
      req.on('end', () => {
        if (req.headers.authorization === 'Bearer tok_stale') {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_token' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: 'recovered' }] } }))
      })
    })
    const upPort = await listen(mockUpstream)
    const tokenCalls = []
    const bridge = createBridge({
      upstreamUrl: `http://127.0.0.1:${upPort}/mcp`,
      getToken: async (opts) => {
        tokenCalls.push(opts)
        return opts?.forceRefresh ? 'tok_fresh' : 'tok_stale'
      },
    })
    const bPort = await listen(bridge)
    try {
      const r = await fetch(`http://127.0.0.1:${bPort}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'tripo_list_model_assets', arguments: {} } }),
      })
      const json = await r.json()
      assert.equal(r.status, 200)
      assert.equal(json.result.content[0].text, 'recovered')
      assert.equal(upstreamCalls, 2)
      assert.equal(tokenCalls.length, 2)
      assert.equal(tokenCalls[1].forceRefresh, true)
      assert.equal(tokenCalls[1].failedToken, 'tok_stale')
    } finally {
      await close(bridge)
      await close(mockUpstream)
    }
  })

  await test('bridge returns actionable isError when 401 forced refresh fails', async () => {
    const mockUpstream = createHttpServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_token' }))
      })
    })
    const upPort = await listen(mockUpstream)
    const bridge = createBridge({
      upstreamUrl: `http://127.0.0.1:${upPort}/mcp`,
      getToken: async (opts) => {
        if (opts?.forceRefresh) throw new Error('Tripo token refresh failed with HTTP 400: {"error":"invalid_grant"}')
        return 'tok_stale'
      },
    })
    const bPort = await listen(bridge)
    try {
      const r = await fetch(`http://127.0.0.1:${bPort}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'tripo_list_model_assets', arguments: {} } }),
      })
      const json = await r.json()
      assert.equal(r.status, 200)
      assert.equal(json.result.isError, true)
      assert.match(json.result.content[0].text, /dsh-tripo-login/)
    } finally {
      await close(bridge)
      await close(mockUpstream)
    }
  })

  await test('openHttpsStream() sends CONNECT request with Basic auth through configured HTTP proxy', async () => {
    let connectRequest = ''
    const mockProxy = createNetServer((socket) => {
      socket.once('data', (chunk) => {
        connectRequest = chunk.toString('utf8')
        // Reply 502 so we verify the exact CONNECT line & auth header without needing a fake TLS cert.
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      })
    })
    const pPort = await listen(mockProxy)
    try {
      await assert.rejects(
        () =>
          openHttpsStream(`http://alice:s3cr3t@127.0.0.1:${pPort}`, 'https://msapi.tripo3d.ai/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
            timeoutMs: 5_000,
          }),
        /proxy CONNECT returned 502/,
      )
      assert.match(connectRequest, /^CONNECT msapi\.tripo3d\.ai:443 HTTP\/1\.1\r\n/)
      assert.match(connectRequest, /Host: msapi\.tripo3d\.ai:443\r\n/)
      const expectedAuth = Buffer.from('alice:s3cr3t').toString('base64')
      assert.ok(connectRequest.includes(`Proxy-Authorization: Basic ${expectedAuth}\r\n`))
    } finally {
      await close(mockProxy)
    }
  })

  await test('inspectProfileWiring() respects DSH_HOME, any profile name, and npm bundle installs', () => {
    const fakeHome = join(sandbox, 'dsh-profiles-test')
    assert.equal(inspectProfileWiring(fakeHome).status, 'warn')

    // Profile with neither patch nor bundle match -> fail
    mkdirSync(join(fakeHome, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(fakeHome, 'profiles', 'web', 'cordis.patch.yml'), '- id: other\n')
    assert.equal(inspectProfileWiring(fakeHome).status, 'fail')

    // Profile installed via `dsh plugin add dsh-tripo-connector` (package.json bundles) -> pass
    mkdirSync(join(fakeHome, 'profiles', 'headless'), { recursive: true })
    writeFileSync(
      join(fakeHome, 'profiles', 'headless', 'package.json'),
      JSON.stringify({ dsh: { profile: { bundles: ['dsh-tripo-connector'] } } }),
    )
    const found = inspectProfileWiring(fakeHome)
    assert.equal(found.status, 'pass')
    assert.match(found.detail, /headless/)

    // Profile filter isolates just that profile
    assert.equal(inspectProfileWiring(fakeHome, 'web').status, 'fail')
    assert.equal(inspectProfileWiring(fakeHome, 'headless').status, 'pass')
  })

  await test('completeAuthorizationFromCallback() verifies state, exchanges code, and stores tokens', async () => {
    let seenBody = ''
    const mockOAuth = createHttpServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        seenBody = Buffer.concat(chunks).toString('utf8')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'acc_paste_123', refresh_token: 'ref_paste_456', expires_in: 3600 }))
      })
    })
    const oPort = await listen(mockOAuth)
    try {
      writePending({
        clientId: 'dcr_test_client',
        redirectUri: 'http://127.0.0.1:8901/callback',
        port: 8901,
        verifier: 'pkce_verifier_xyz',
        state: 'state_expected',
        tokenEndpoint: `http://127.0.0.1:${oPort}/oauth2/token`,
        issuer: `http://127.0.0.1:${oPort}`,
      })

      await assert.rejects(
        () => completeAuthorizationFromCallback('http://127.0.0.1:8901/callback?code=abc&state=wrong_state', { proxy: '' }),
        /state/,
      )
      await assert.rejects(
        () => completeAuthorizationFromCallback('http://127.0.0.1:8901/callback?error=access_denied', { proxy: '' }),
        /access_denied/,
      )

      const bundle = await completeAuthorizationFromCallback(
        'http://127.0.0.1:8901/callback?code=good_code_99&state=state_expected',
        { proxy: '' },
      )
      assert.equal(bundle.accessToken, 'acc_paste_123')
      assert.equal(bundle.refreshToken, 'ref_paste_456')
      assert.equal(readTokens()?.accessToken, 'acc_paste_123')
      assert.equal(readPending(), undefined, 'pending file must be cleaned up after exchange')
      assert.match(seenBody, /code=good_code_99/)
      assert.match(seenBody, /code_verifier=pkce_verifier_xyz/)
      assert.equal(existsSync(join(sandbox, 'tripo-connector.json')), true)
    } finally {
      await close(mockOAuth)
    }
  })

  console.log(`\n${passed} unit tests passed`)
} finally {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  if (prevHttpsProxy !== undefined) process.env.HTTPS_PROXY = prevHttpsProxy
  if (prevLowerProxy !== undefined) process.env.https_proxy = prevLowerProxy
  rmSync(sandbox, { recursive: true, force: true })
}

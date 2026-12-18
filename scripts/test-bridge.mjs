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
import { spawn } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { DSH_INSTRUCTIONS, createBridge } from '../index.js'
import {
  completeAuthorizationFromCallback,
  openHttpsStream,
  readConfig,
  readPending,
  readTokens,
  redactProxy,
  writeConfig,
  writePending,
} from '../lib/tripo.mjs'
import { inspectProfileWiring } from './doctor.mjs'
import { installAntigravityPlugin } from './setup-antigravity.mjs'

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
      assert.deepEqual(
        list.json.result.tools.map((t) => t.name),
        ['tripo_list_model_assets', 'tripo_upload_local_file'],
      )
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
      assert.match(blocked.json.result.content[0].text, /tripo_upload_local_file/)

      const health = await (await fetch(`http://127.0.0.1:${bPort}/healthz`)).json()
      assert.equal(health.ok, true)
      assert.equal(health.toolLoading, 'on-demand')
      assert.equal(health.toolsCached, 2)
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

  await test('tripo_upload_local_file requests grant and PUTs image & model bytes with verbatim headers', async () => {
    const putSeen = []
    const mockStorage = createHttpServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        putSeen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) })
        res.writeHead(200)
        res.end()
      })
    })
    const sPort = await listen(mockStorage)

    const grantCalls = []
    const mockUpstream = createHttpServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        grantCalls.push(msg.params)
        const isImg = msg.params.name === 'tripo_create_image_upload_grant'
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    upload_grant: {
                      object_key: isImg ? 'obj_img_001' : 'obj_glb_002',
                      upload_url: `http://127.0.0.1:${sPort}/${isImg ? 'img' : 'glb'}?sig=abc`,
                      required_headers: isImg
                        ? { 'Content-Type': 'image/png', 'x-amz-meta-test': 'verbatim' }
                        : { 'x-amz-meta-model': 'verbatim' },
                    },
                  }),
                },
              ],
            },
          }),
        )
      })
    })
    const uPort = await listen(mockUpstream)
    const bridge = createBridge({
      upstreamUrl: `http://127.0.0.1:${uPort}/mcp`,
      getToken: async () => 'tok_upload',
    })
    const bPort = await listen(bridge)

    const pngPath = join(sandbox, 'sample.png')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    writeFileSync(pngPath, pngBytes)

    const glbPath = join(sandbox, 'mesh.glb')
    const glbBytes = Buffer.from('glTF\x02\x00\x00\x00\x10\x00\x00\x00', 'binary')
    writeFileSync(glbPath, glbBytes)

    const badPath = join(sandbox, 'notes.txt')
    writeFileSync(badPath, 'not an image or model')

    try {
      const callTool = async (args) => {
        const r = await fetch(`http://127.0.0.1:${bPort}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 42,
            method: 'tools/call',
            params: { name: 'tripo_upload_local_file', arguments: args },
          }),
        })
        return r.json()
      }

      const imgRes = await callTool({ file_path: pngPath })
      assert.equal(imgRes.result.isError, undefined)
      const imgData = JSON.parse(imgRes.result.content[0].text)
      assert.equal(imgData.object_key, 'obj_img_001')
      assert.equal(imgData.kind, 'image')
      assert.equal(imgData.content_type, 'image/png')
      assert.equal(grantCalls[0].name, 'tripo_create_image_upload_grant')
      assert.deepEqual(grantCalls[0].arguments, { content_type: 'image/png', size_bytes: pngBytes.length })
      assert.equal(putSeen[0].method, 'PUT')
      assert.equal(putSeen[0].headers['x-amz-meta-test'], 'verbatim')
      assert.equal(putSeen[0].headers['content-type'], 'image/png')
      assert.equal(putSeen[0].headers.origin, undefined)
      assert.deepEqual(putSeen[0].body, pngBytes)

      const glbRes = await callTool({ file_path: glbPath })
      assert.equal(glbRes.result.isError, undefined)
      const glbData = JSON.parse(glbRes.result.content[0].text)
      assert.equal(glbData.object_key, 'obj_glb_002')
      assert.equal(glbData.kind, 'model')
      assert.equal(glbData.format, 'glb')
      assert.equal(grantCalls[1].name, 'tripo_create_model_upload_grant')
      assert.deepEqual(grantCalls[1].arguments, { format: 'glb', size_bytes: glbBytes.length })
      assert.equal(putSeen[1].headers['content-type'], 'application/octet-stream')
      assert.equal(putSeen[1].headers['x-amz-meta-model'], 'verbatim')
      assert.deepEqual(putSeen[1].body, glbBytes)

      const badRes = await callTool({ file_path: badPath })
      assert.equal(badRes.result.isError, true)
      assert.match(badRes.result.content[0].text, /Unsupported file format/)
    } finally {
      await close(bridge)
      await close(mockUpstream)
      await close(mockStorage)
    }
  })

  await test('writeConfig() persists proxy and toolLoading cleanly and supports clearing proxy', () => {
    const updated = writeConfig({ proxy: 'http://127.0.0.1:7897', toolLoading: 'eager' })
    assert.equal(updated.proxy, 'http://127.0.0.1:7897')
    assert.equal(updated.toolLoading, 'eager')
    const cleared = writeConfig({ proxy: null, toolLoading: 'on-demand' })
    assert.equal(cleared.proxy, '')
    assert.equal(cleared.toolLoading, 'on-demand')
  })

  await test('mcp-stdio.mjs serves NDJSON initialize, cached tools/list, and signed-out tool errors cleanly', async () => {
    const stdioHome = join(sandbox, 'stdio-home')
    mkdirSync(stdioHome, { recursive: true })
    writeFileSync(
      join(stdioHome, 'tripo-connector.tools.json'),
      JSON.stringify({
        savedAt: new Date().toISOString(),
        tools: [{ name: 'tripo_list_model_assets', description: 'List models', inputSchema: { type: 'object' } }],
      }),
    )
    const stdioScript = join(dirname(fileURLToPath(import.meta.url)), 'mcp-stdio.mjs')
    const child = spawn(process.execPath, [stdioScript], {
      env: { ...process.env, DSH_HOME: stdioHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const responses = []
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => responses.push(JSON.parse(line)))

    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`)
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tripo_list_model_assets', arguments: {} } })
    child.stdin.end()

    const exitCode = await new Promise((resolve) => child.on('close', resolve))
    assert.equal(exitCode, 0, `mcp-stdio exited with ${exitCode}: ${stderr}`)
    assert.equal(stderr, '')
    assert.equal(responses.length, 3, 'notifications/initialized must not emit a stdout frame')

    const byId = new Map(responses.map((r) => [r.id, r]))
    assert.ok(byId.get(1)?.result?.capabilities?.tools)
    assert.deepEqual(
      byId.get(2)?.result?.tools?.map((t) => t.name),
      ['tripo_list_model_assets', 'tripo_upload_local_file'],
    )
    assert.equal(byId.get(3)?.result?.isError, true)
    assert.match(byId.get(3)?.result?.content?.[0]?.text ?? '', /dsh-tripo-login/)
  })

  await test('installAntigravityPlugin() writes complete npx & local plugin bundles into GEMINI_HOME', () => {
    const fakeGemini = join(sandbox, 'fake-gemini')
    const npxInstall = installAntigravityPlugin({ targetGeminiHome: fakeGemini, local: false })
    assert.equal(npxInstall.mode, 'npx')
    for (const file of npxInstall.files) assert.equal(existsSync(file), true, `missing ${file}`)
    const npxMcp = JSON.parse(readFileSync(join(npxInstall.pluginDir, 'mcp_config.json'), 'utf8'))
    assert.equal(npxMcp.mcpServers['tripo-studio'].command, 'npx')
    assert.deepEqual(npxMcp.mcpServers['tripo-studio'].args, ['-y', '-p', 'dsh-tripo-connector', 'dsh-tripo-stdio'])

    const localInstall = installAntigravityPlugin({ targetGeminiHome: fakeGemini, local: true })
    assert.equal(localInstall.mode, 'local')
    const localMcp = JSON.parse(readFileSync(join(localInstall.pluginDir, 'mcp_config.json'), 'utf8'))
    assert.equal(localMcp.mcpServers['tripo-studio'].command, process.execPath)
    assert.match(localMcp.mcpServers['tripo-studio'].args[0], /scripts\/mcp-stdio\.mjs$/)

    const manifest = JSON.parse(readFileSync(join(localInstall.pluginDir, 'plugin.json'), 'utf8'))
    assert.equal(manifest.name, 'tripo-studio')
    assert.equal(manifest.logo, 'assets/icon.svg')
  })

  console.log(`\n${passed} unit tests passed`)
} finally {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  if (prevHttpsProxy !== undefined) process.env.HTTPS_PROXY = prevHttpsProxy
  if (prevLowerProxy !== undefined) process.env.https_proxy = prevLowerProxy
  rmSync(sandbox, { recursive: true, force: true })
}

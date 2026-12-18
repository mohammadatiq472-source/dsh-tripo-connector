#!/usr/bin/env node
/**
 * Stdio MCP bridge for Antigravity, Claude Code, Codex, Cursor, and any MCP
 * client that speaks newline-delimited JSON-RPC over stdin/stdout.
 *
 * Why this exists alongside the DSH Cordis plugin (`index.js`):
 *   - Tripo's OAuth host (`oauth.tripo3d.ai`) Cloudflare-403s non-browser HTTP
 *     clients (error 1010), which breaks generic native OAuth DCR flows.
 *   - Tripo's MCP host (`msapi.tripo3d.ai/mcp`) rejects any `Origin` header
 *     with `403 origin_denied`.
 *   - Running our existing loopback bridge (`createBridge`) behind stdio gives
 *     Antigravity (and any stdio MCP host) the exact same browser-UA OAuth
 *     refresh, cross-process `.lock` token sharing with DSH, HTTP proxy
 *     tunneling, 401 forced-refresh retry, `tripo_upload_local_file` helper,
 *     and `tripo_upload_image` / `outputSchema` hygiene — with zero duplicate
 *     sign-in.
 *
 * Stdout is strictly reserved for JSON-RPC frames; diagnostic logs go to
 * `~/.dsh/tripo-connector.log`.
 */
import { createInterface } from 'node:readline'
import { createBridge } from '../index.js'
import { log, readConfig, redactProxy } from '../lib/tripo.mjs'

const config = readConfig()
const bridge = createBridge({ proxy: config.proxy, toolLoading: 'eager' })

await new Promise((resolve, reject) => {
  bridge.once('error', reject)
  bridge.listen(0, '127.0.0.1', resolve)
})

const port = bridge.address().port
const bridgeUrl = `http://127.0.0.1:${port}/mcp`
let sessionId
log('INFO', `tripo stdio: listening internally on ${bridgeUrl} (proxy=${redactProxy(config.proxy)})`)

function writeOut(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

async function handleLine(line) {
  const trimmed = line.trim()
  if (!trimmed) return

  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch (error) {
    writeOut({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${error.message}` } })
    return
  }

  const isNotification = !Array.isArray(msg) && (msg?.id === undefined || msg?.id === null) && typeof msg?.method === 'string'

  try {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (sessionId) headers['mcp-session-id'] = sessionId

    const res = await fetch(bridgeUrl, {
      method: 'POST',
      headers,
      body: trimmed,
    })

    const nextSid = res.headers.get('mcp-session-id')
    if (nextSid) sessionId = nextSid

    if (isNotification || res.status === 202) {
      await res.arrayBuffer()
      return
    }

    const contentType = res.headers.get('content-type') ?? ''
    const text = await res.text()
    if (!text.trim()) return

    if (contentType.includes('text/event-stream')) {
      for (const sseLine of text.split(/\r?\n/)) {
        if (sseLine.startsWith('data: ')) {
          const payload = sseLine.slice(6).trim()
          if (payload) process.stdout.write(`${payload}\n`)
        }
      }
      return
    }

    // Ensure single-line NDJSON framing on stdout
    try {
      writeOut(JSON.parse(text))
    } catch {
      writeOut({
        jsonrpc: '2.0',
        id: Array.isArray(msg) ? null : msg?.id ?? null,
        error: { code: -32000, message: `Unexpected non-JSON bridge response (HTTP ${res.status}): ${text.slice(0, 200)}` },
      })
    }
  } catch (error) {
    if (isNotification) return
    writeOut({
      jsonrpc: '2.0',
      id: Array.isArray(msg) ? null : msg?.id ?? null,
      error: { code: -32000, message: String(error?.message ?? error) },
    })
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const inflight = new Set()

rl.on('line', (line) => {
  const task = handleLine(line).finally(() => inflight.delete(task))
  inflight.add(task)
})

const shutdown = async () => {
  await Promise.allSettled([...inflight])
  bridge.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1000).unref()
}

rl.on('close', shutdown)
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

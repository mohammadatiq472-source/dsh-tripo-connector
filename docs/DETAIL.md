# Tripo Studio MCP

Connects [Tripo Studio](https://studio.tripo3d.ai)'s remote **MCP** server
(`https://msapi.tripo3d.ai/mcp`) to DSH, so agents can generate 3D models,
textures, rigs and animations on your own Studio subscription.

> **MCP, not API.** Tripo also sells a separate REST API
> (`openapi.tripo3d.ai`) billed from its own balance and authenticated with a
> `tsk_…` key. That is a different product, and this bundle does not touch it —
> there is no API-key setting anywhere. In particular, `tripo-cli` is the API
> channel's CLI and cannot use a Studio subscription.

## What it does

- Registers the MCP server `tripo` with `ctx.mcpManager` using `toolLoading: 'on-demand'` by default (configurable to `'eager'`): agents load only the tools they need via `mcp__tripo__load_tools` from the DSH-compatible `mcp__tripo__*` catalog (fetched dynamically from Tripo Studio; OpenAI-only `tripo_upload_image` / `openai/fileParams` tools are filtered out and `outputSchema` is stripped).
- Injects your bearer token through a loopback bridge on an OS-assigned port, forwards `/mcp` over the configured HTTP proxy (`~/.dsh/tripo-connector.config.json` or `HTTPS_PROXY`), and forces a single-flight refresh + single retry if upstream returns `401`.
- Stores the grant in `~/.dsh/tripo-connector.json` with mode `0600`.
- Keeps the tools mounted before the first sign-in; calling one returns a sentence
  naming the command to run, instead of a bare JSON-RPC error.

## Requirements

- Node 20+ and a DSH build that provides `ctx.mcpManager` (it comes from
  `dsh-web-app`, not `dsh-base`).
- Network access to `msapi.tripo3d.ai` and `oauth.tripo3d.ai`. Behind a proxy,
  point the connector at it (see *Proxy*).
- A Tripo Studio account. Generations bill your own subscription credits; this
  bundle stores no API key and never buys credits.

## Signing in

```bash
npx dsh-tripo-login                 # interactive browser sign-in
npx dsh-tripo-login --agent         # non-blocking mode for AI assistants (starts callback listener & prints auth URL)
npx dsh-tripo-login --callback "<url>"  # fallback: finish sign-in from a pasted callback URL
```

One command: it registers a client, opens the browser (or hands the URL to your AI assistant), catches the loopback
callback, exchanges the code with PKCE, and verifies the token against the live
endpoint before reporting success. `npx dsh-tripo-login --status` shows the stored
state; `npx dsh-tripo-login --sign-out` clears it.

## Proxy

Direct by default. Behind a proxy, set it once per machine in
`~/.dsh/tripo-connector.config.json`:

```json
{ "proxy": "http://127.0.0.1:7897" }
```

With a proxy the connector exposes the remote server to DSH through the loopback
bridge, because DSH's MCP transport does not use the system proxy.

## Two header rules that are not symmetric

| path | headers |
|---|---|
| OAuth | **must** look like a browser, including `origin` / `referer`; a plain Node UA gets `403 error 1010` |
| MCP | **must not** send `Origin` at all; any value gets `403 origin_denied` |

The bridge forwards only `accept`, `content-type`, `mcp-session-id`,
`mcp-protocol-version` and `last-event-id`, and never `origin`, `referer` or
`cookie`. `scripts/verify.mjs` asserts the 403.

## Diagnosing

```bash
npx dsh-tripo-doctor   # checks tokens, upstream MCP, live bridge, and all DSH profiles
npm test               # offline bridge unit tests + real bridge check (from a local checkout)
npm run verify         # free checks against the live endpoint (from a local checkout)
```

## Limitations

- Tools are only as available as Tripo's own service; a failed generation is
  reported inside the tool result, not as a DSH failure.
- High-resolution photographs of real faces are rejected by Tripo's moderation
  (`moderation_rejected`); a smaller image passes. Redrawing the picture with an
  image model first works around it.
- One account per machine (one token file per `DSH_HOME`).
- Signing out removes the token only; it does not cancel running Tripo tasks.
- The connector does not verify your credit balance.

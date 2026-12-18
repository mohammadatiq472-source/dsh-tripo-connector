# Changelog

## 1.3.0 — 2026-12-18

- **Added one-command Antigravity lazy installer** (`npx -y -p dsh-tripo-connector dsh-tripo-login --setup antigravity`, plus `--local` for local dev checkouts) via `scripts/setup-antigravity.mjs` and bundled `templates/antigravity/SKILL.md`: automatically installs `~/.gemini/config/plugins/tripo-studio/` (`plugin.json`, `mcp_config.json`, `assets/icon.svg`, `skills/tripo-studio/SKILL.md`, `README.md`).
- **Updated `README.md` and `AGENTS.md` with clear host support matrix & copy-paste lazy prompts**: explicitly distinguishes Tripo's officially supported hosts (ChatGPT, Codex, Claude Code, Manus, MiniMax Code) from non-official hosts adapted by this package (DeepSeek Harness, Antigravity, and other stdio MCP clients).
- Added unit tests for `installAntigravityPlugin()` in `scripts/test-bridge.mjs` (11 unit tests total).

## 1.2.0 — 2026-12-18

- **Added `dsh-tripo-stdio` (`scripts/mcp-stdio.mjs`)**: newline-delimited JSON-RPC stdio MCP server wrapping `createBridge`, enabling Antigravity, Claude Code, Codex, and Cursor to connect to Tripo Studio's subscription MCP (`https://msapi.tripo3d.ai/mcp`) without hitting Cloudflare `error 1010` or `403 origin_denied`. Shares `~/.dsh/tripo-connector.json` safely with DSH via `.lock`, and inherits proxy tunneling, `401` retry, `tripo_upload_local_file`, and tool hygiene.
- Added offline stdio integration test to `scripts/test-bridge.mjs` (10 unit tests total).

## 1.1.0 — 2026-12-18

- **Added bridge-local `tripo_upload_local_file` tool**: one-call upload for local images (PNG/JPEG/WebP ≤ 20 MiB) and 3D models (GLB/FBX/OBJ/STL ≤ 100 MiB). Automatically requests the matching Tripo upload grant and performs the verbatim-header HTTPS `PUT` through the bridge (with proxy and `401` retry support, never logging signed URLs), eliminating `fetch()` S3 signature failures.
- **Added CLI config helpers**: `npx dsh-tripo-login --set-proxy <url>`, `--clear-proxy`, and `--set-tool-loading <on-demand|eager>` to manage `~/.dsh/tripo-connector.config.json` without hand-editing JSON.
- **Added `docs/icon.png` (192×192 raster storefront icon)** for the DSH Plugin Market, fixed `package.json` `bin` paths (`scripts/...` without `./` so `npm publish` emits zero warnings), and added cross-platform GitHub Actions CI (`.github/workflows/test.yml`).

## 1.0.0 — 2026-12-18

- **Default `toolLoading: 'on-demand'`** in `index.js` and `cordis.patch.yml` (overridable to `'eager'` via profile `config` or `~/.dsh/tripo-connector.config.json`), preventing the full tool schema catalog from flooding every DeepSeek turn.
- **Bridge tool & instruction hygiene**: filters out upstream's ChatGPT/OpenAI-only `tripo_upload_image` (`openai/fileParams`), strips `outputSchema` and `_meta`, guards direct `tripo_upload_image` calls with a guided `isError` message, and rewrites `initialize.instructions` into concise DSH upload/export/polling rules.
- **Lazy AI-agent sign-in & universal `npx` CLI**: added `npx dsh-tripo-login --agent` (starts a detached callback listener and immediately prints `authUrl` for the AI to send in chat) and `--callback "<url>"` paste fallback for remote/cross-device sign-in; updated all errors and docs to `npx dsh-tripo-login` / `npx dsh-tripo-doctor`.
- **Portable `doctor.mjs` profile detection**: replaced the hardcoded `~/.dsh/profiles/desktop/cordis.patch.yml` path with dynamic `<DSH_HOME>/profiles/*` scanning (supports `--profile <name>`, `DSH_HOME`, `cordis.patch.yml`, and `dsh plugin add` `package.json` bundles).
- **Fixed proxy forwarding & config loading in `index.js`**: `apply()` now reads `~/.dsh/tripo-connector.config.json` via `readConfig()`, and `/mcp` traffic uses `openHttpsStream()` (streaming direct HTTPS or HTTP `CONNECT` proxy tunnel) instead of bare `fetch()`.
- **Added single-flight `401` forced refresh + single retry** in `currentAccessToken()` and `createBridge()`, avoiding silent tool unregistration if Tripo rotates or invalidates an access token early.
- **Added `AGENTS.md` and top-of-`README.md` AI quick-start instructions**, removed hardcoded tool counts from active docs, and added offline unit tests (`scripts/test-bridge.mjs`).

## Published to npm — 2026-12-09

`dsh-tripo-connector@0.4.0` is live: https://www.npmjs.com/package/dsh-tripo-connector

Install with `dsh plugin add dsh-tripo-connector`.

**Two notes on the publishing process, for the next release:**

1. npm now defaults to *staged publishing* (npm 11.15+). `npm publish` on an older
   CLI (this machine had 10.9.4) takes a deprecated path that creates a
   `0.0.0-stage` placeholder and leaves `latest` pointing at it. The real fix is
   `npm stage publish` from npm 11.15+, then approving the staged version.
   In this case the first attempt did register `0.4.0` correctly, and a second
   `npm stage publish` was rejected with "cannot publish over 0.4.0" — which is
   how we found out it had worked.
2. The `0.0.0-stage` placeholder could not be unpublished: a granular access
   token that bypasses 2FA is not allowed to unpublish
   (`403 Granular access tokens that bypass two-factor authentication may not
   perform this action`). It is harmless — `latest` resolves to `0.4.0` — but it
   will show on the package page. Unpublishing it needs a 2FA-approved session.

## 0.4.0 — 2026-12-09

Release cleanup. The mechanism did not change; what changed is what a user sees
when something is wrong, and what the repository contains.

**Added — `npm run doctor`**

Twelve read-only checks in one command: plugin files, token store, access-token
lifetime, refresh token, stale lock, token accepted by Tripo, `initialize`,
`tools/list`, the Origin rule, the live Host bridge (via a marker file the plugin
now publishes, probed through a new `/healthz`), the profile row, and whether
`mcpManager.register` actually fires on this DSH build. Every failure prints the
command that fixes it. It restores the bridge marker it disturbed, so it does not
leave a dead port advertised.

**Changed — a signed-out machine is no longer silent**

The bridge now answers `initialize`, `tools/list` and `notifications/*` locally
when no usable token exists, and fails only `tools/call` — with
`isError: true` and a sentence naming `npm run login`. Previously the transport's
handshake failed and the Plugins page showed a connector with no tools and no
explanation. The tool list is cached after each successful `tools/list`, so a cold
start can still show what will be available.

**Added — `humanizeError()`**

Every failure observed on this connector is rewritten into one sentence plus one
next step: `invalid_grant` / `invalid_token`, Cloudflare `error code: 1010`,
`origin_denied`, `moderation_rejected`, and network/proxy failures. The raw text
is appended, not swallowed. `scripts/verify.mjs` asserts all six cases carry an
instruction.

**Fixed — the callback port could differ from the registered redirect URI**

`authorize()` registered `redirect_uri` with Tripo, then listened on the
*configured* port. If that port was busy the listener failed and the browser got
`ERR_CONNECTION_REFUSED`. A port is now chosen (`pickCallbackPort`) before
registration, falling back to an OS-assigned one, and the listener uses that same
port. `login-start.mjs` records the chosen port for `login-finish.mjs`.

**Removed — dead and one-off scripts**

- One-off probes: `probe-account`, `probe-direct`, `probe-grant`,
  `probe-moderation`, `probe-upload`, `dump-tools`, `fetch-previews`,
  `fetch-previews2`, `get-multiview`, `poll-mv`, `refresh-now`, `tools-probe`,
  `tools-schema`.
- Modelling business scripts (`build-model`, `batch*`, `rebuild-*`, `remake-*`,
  `multiview*`, `props-*`, `fetch-bust-b`) moved out of the plugin: they are one
  person's asset pipeline, not connector functionality.

**Documented — the device-code flow is advertised but not provisioned**

Tripo's discovery document lists `device_authorization_endpoint` and the
`device_code` grant type. Both are unusable: client registration rejects that
grant type (`400 invalid_client_metadata`), and an `authorization_code` client
gets `400 invalid_grant` from the device endpoint. `scripts/login-device.mjs` now
says so and exits, with `--probe` to re-test if Tripo ever provisions it.

**Documented — MCP vs API, prominently**

README and `docs/DETAIL.md` open with the two-channel distinction (Studio
subscription credits over MCP vs a separately billed REST API with `tsk_…` keys),
and state that `tripo-cli` is the API channel's CLI and cannot work here.

## 0.3.0 — 2026-12-09

Verified end to end on a live desktop profile: 39 `mcp__tripo__*` tools registered,
real Tripo data returned, and a cold Host start re-registers them with no manual step.

**Fixed — cross-process refresh race (would have broken the session intermittently)**

Tripo **rotates the refresh token on every refresh** (measured: the stored token's
hash changes each time). The DSH Host and any CLI script share one token file, so two
processes refreshing at once each received a new pair, and whichever wrote last
silently invalidated the other's — surfacing later as `invalid_grant` that looks like
a corrupt store.

`currentAccessToken()` now holds a lock file (`tripo-connector.json.lock`, created
with `wx`, 60 s treated as stale and reclaimable) and **re-reads the store after
locking**, so a token another process already rotated is used instead of refreshed
again. Verified with 5 concurrent processes: all succeed, no lock left behind, and
the running Host kept working immediately after a rotation.

**Changed — ephemeral bridge port**

`port` now defaults to `0` (OS-assigned) and the plugin registers the port it actually
bound, read back from `server.address()`. A fixed 8899 was a trap: a second Host
instance or a leftover process taking the port left the registration pointing at a
stranger, with no useful error. `port: 8899` still works when a proxy needs it.

**Changed — SSE responses are streamed, not buffered**

A `text/event-stream` body has no end until the session closes, so buffering it hung
the call until the timeout. The bridge now pipes those bodies through.

**Added — tests that prove the mechanism, not just the happy path**

- `scripts/test-plugin.mjs` — runs `apply()` against a fake Cordis context, then speaks
  real MCP to the bridge it started and asserts 39 tools come back.
- `scripts/test-refresh-race.mjs` — exercises the refresh path in an isolated
  `DSH_HOME` and propagates the rotated token back, so proving the lock never breaks
  the real session.
- `docs/INSTALL.md` — persistence mechanism, multi-window sharing, token location and
  rationale, uninstall.

**Clarified — where persistence actually comes from**

Not the plugin: the `insert` row in the profile's `cordis.patch.yml`. The loader
re-composes that tree on every Host start, so `apply()` runs again. `dsh-hmr` also
watches that file, so a patch edit re-mounts the server without a restart (verified).

**Clarified — `mcpManager` comes from `dsh-web-app`, not `dsh-base`**

A profile with only `dsh-base` starts, runs `apply()`, and registers nothing, because
`ctx.inject(['mcpManager'])` never fires. This is the same silent-skip class of bug as
0.2.0's `connectorAccounts`; it is now documented instead of rediscovered.

## 0.2.0 — 2026-12-09

A rewrite, after finding that 0.1.0 never worked on this DSH build.

**Fixed — the plugin registered nothing at all**

- 0.1.0 called `ctx.inject(['mcpManager', 'mcpAccounts', 'credentials', 'connectorAccounts'], …)`.
  `connectorAccounts` does not exist in this DSH build, and `ctx.inject` skips its
  callback when a dependency is missing. The result: no MCP server, no tools, no
  error — "installed but invisible". The plugin now hard-depends only on
  `mcpManager`.
- Sign-in moved out of a Plugins-page account into `scripts/login-start.mjs` +
  `scripts/login-finish.mjs`, which need no Host service at all.

**Fixed — Windows**

- The log path was hard-coded to `/tmp/tripo-connector.log`, which cannot be
  written on Windows. Now `~/.dsh/tripo-connector.log`, falling back to the
  platform temp directory.
- The token file is written atomically with mode `0600` and tolerates a read-only
  home by honouring `DSH_HOME`.

**Fixed — header handling**

- The MCP endpoint answers `403 origin_denied` to *any* `Origin` header while the
  OAuth endpoints require browser-shaped requests *including* `Origin`. The two
  paths now use separate header sets, and the bridge forwards an explicit small
  allowlist. `scripts/verify.mjs` asserts the rejection.

**Added**

- `scripts/verify.mjs`: 7 free checks (token present/valid, MCP initialize,
  `tools/list`, Origin rejection) and an opt-in `--generate` path.
- `scripts/build-model.mjs`: end-to-end image → upload grant → PUT → `image_to_model`
  → poll → download GLB.
- Single-flight token refresh, so parallel tool calls cannot invalidate each
  other's rotated refresh token.

## 0.1.0 — 2026-12-02

First version, extracted from a game-studio workspace. Plugins-page Connect
button, loopback bridge, browser-shaped OAuth requests.

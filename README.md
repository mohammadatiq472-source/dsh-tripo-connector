# dsh-tripo-connector

> ### For AI Agents / 给 AI 助手的快速指引
> - **定位与适用宿主**：本插件将 **Tripo Studio 远程订阅 MCP**（`https://msapi.tripo3d.ai/mcp`，走 Studio 订阅积分，**不是** REST API / `tripo-cli` / `tsk_…`）适配到 **Tripo 官方未原生支持的 AI 客户端**。
>   - Tripo 官方当前已原生支持：**ChatGPT、Codex、Claude Code、Manus、MiniMax Code**；
>   - **需要本插件适配**：**DeepSeek Harness（DSH）**、**Antigravity**，以及其他通用 stdio MCP 客户端（Cursor / Windsurf / Cline / Cherry Studio 等）。**不要**让用户去复制 Tripo 网页里给 Claude / Codex 用的 MCP 链接（OAuth 客户端不通用，且直连会撞 Cloudflare `403 error 1010`）。
> - **按你所在宿主执行（串行，勿并发）**：
>   - **在 DeepSeek Harness（DSH）中**：① `dsh plugin add dsh-tripo-connector`（或本地挂载 `cordis.patch.yml`，默认 `port: 0` + `toolLoading: on-demand`）→ ② `npx dsh-tripo-doctor` 体检 → ③ 未登录时由 AI 自己运行 `npx dsh-tripo-login --agent --json`，把 `authUrl` 发给用户点「同意」（远端无法回调时让用户贴回调 URL，AI 跑 `--callback "<URL>"`）→ ④ 复跑 `npx dsh-tripo-doctor`。
>   - **在 Antigravity 中**：① 一键生成插件包 `npx -y -p dsh-tripo-connector dsh-tripo-login --setup antigravity`（自动写入 `~/.gemini/config/plugins/tripo-studio/`，含 `mcp_config.json` 与 `SKILL.md`）→ ② 若未登录，由 AI 自己运行 `npx -y -p dsh-tripo-connector dsh-tripo-login --agent --json` 并把 `authUrl` 发给用户点「同意」→ ③ 提示用户按需关掉官方余额为 0 的 REST API 插件 `tripo-3d`。
>   - **在其他 stdio MCP 客户端中**：把 `command: "npx"`, `args: ["-y", "-p", "dsh-tripo-connector", "dsh-tripo-stdio"]` 写入其 `mcpServers`，再由 AI 运行 `npx -y -p dsh-tripo-connector dsh-tripo-login --agent --json`。
> - **工具与避坑**：DSH 默认按需加载（先调 `mcp__tripo__load_tools`）；传本地图片/模型优先直接调用桥接内置工具 **`tripo_upload_local_file({ file_path })`**（自动申请 grant 并做原样头 HTTPS PUT，免手写上传脚本；手动上传时禁用 `fetch()`，勿调已隐藏的 `tripo_upload_image`）；拿 GLB 必须 `tripo_export_model` → 轮询 → `tripo_get_model_export`；禁止并发刷新 token、禁止向 `/mcp` 传 `Origin` 头。完整 SOP 见 **[AGENTS.md](AGENTS.md)**。
>
> ### 懒人直接发给 AI 的提示词（复制即用）
> - **发给 DeepSeek Harness**：`请阅读 https://github.com/mohammadatiq472-source/dsh-tripo-connector 的 README.md 和 AGENTS.md，帮我安装 Tripo Studio 订阅 MCP 插件（默认 on-demand），检查登录状态；如果未登录，请由你运行 --agent 生成授权链接发我点一下即可，最后帮我列出最近 3 个模型资产验证。`
> - **发给 Antigravity**：`请阅读 https://github.com/mohammadatiq472-source/dsh-tripo-connector 的 README.md 和 AGENTS.md，运行 --setup antigravity 帮我一键装好本地 tripo-studio 插件（走 stdio 桥接 + Studio 订阅积分，不要直连 url 避免 1010）；如果未登录请用 --agent 发我授权链接，完成后用 tripo_list_model_assets 验证连通性。`

> ## This is the **MCP** channel, not the Tripo **API**.
>
> Tripo runs two completely separate products with separate billing and separate
> credentials. This plugin talks to **only one of them**:
>
> | | **MCP** — what this plugin uses | **API** — not used here |
> |---|---|---|
> | Endpoint | `https://msapi.tripo3d.ai/mcp` | `https://openapi.tripo3d.ai` |
> | Billing | **Tripo Studio subscription credits** | separate API balance |
> | Auth | OAuth 2.1 (DCR + PKCE), browser sign-in | API key, `tsk_…` |
> | Surface | DSH-compatible `mcp__tripo__*` tools (fetched dynamically; OpenAI-only `tripo_upload_image` hidden) | REST endpoints |
> | What you install | this plugin | `tripo-cli`, or an HTTP client |
>
> **Do not install `tripo-cli`.** It is the official CLI for the *API* channel. It
> cannot use a Studio subscription, and with an empty API balance every call
> fails no matter how it is configured. If you are reading this because
> `tripo-cli` "does not work", that is why: it is the wrong channel.
>
> There is no API key anywhere in this plugin, and no configuration for one.

Connect [Tripo Studio](https://studio.tripo3d.ai)'s remote **MCP** server to
[DSH](https://github.com/deepseek-ai), so agents can generate 3D models, textures,
rigs and animations **on your own Studio subscription**.

- endpoint: `https://msapi.tripo3d.ai/mcp` (streamable HTTP, OAuth 2.1 + DCR + PKCE)
- server name: `tripo` → tools appear to agents as `mcp__tripo__*` (**`toolLoading: 'on-demand'` by default** via `mcp__tripo__load_tools`; upstream tool list is fetched dynamically, with OpenAI-only `tripo_upload_image` / `openai/fileParams` tools filtered out and `outputSchema` stripped)
- sign-in: one command (`npx dsh-tripo-login`, or `npx dsh-tripo-login --agent` for AI-driven sign-in), no API key, no environment variables
- token storage: `<DSH_HOME>/tripo-connector.json` (default `~/.dsh/tripo-connector.json`, mode `0600`)
- persistence: installed as a DSH bundle (`dsh plugin add dsh-tripo-connector`) or one `insert` row in a profile's `cordis.patch.yml`
- AI agent guide: **[AGENTS.md](AGENTS.md)**

```bash
npx dsh-tripo-login         # interactive browser sign-in (or --agent for AI assistants)
npx dsh-tripo-doctor        # is everything actually wired?
npm test                    # local dev: offline bridge unit tests + live MCP bridge check
```

Install and persistence details: **[docs/INSTALL.md](docs/INSTALL.md)**.

---

## Why the plugin exists at all

DSH's MCP client sends exactly the `headers` an entry declares and nothing else,
and Tripo's official web MCP setup targets Claude / Codex's own OAuth clients
rather than DSH. Tripo's access token expires about an hour after it is issued,
and refreshing it needs a browser-shaped User-Agent (its OAuth host
Cloudflare-403s anything script-like). So *something* has to hold the refresh
token and mint a bearer token per request. That is this plugin:

1. starts a loopback HTTP bridge on an **ephemeral** port (honouring `~/.dsh/tripo-connector.config.json` and `HTTPS_PROXY` via HTTP `CONNECT` tunneling),
2. registers `tripo` with `ctx.mcpManager` pointing at it with `toolLoading: 'on-demand'` by default (override with `toolLoading: 'eager'` in `cordis.patch.yml` or config),
3. on every bridge request, takes a fresh access token, forwards the JSON-RPC body with an explicit small header set, forces a single-flight refresh and retries once on unexpected upstream `401`s, filters out ChatGPT-only `tripo_upload_image` (`openai/fileParams`), injects the bridge-local **`tripo_upload_local_file`** helper (one-call local PNG/JPEG/WebP/GLB/FBX/OBJ/STL upload via grant + verbatim-header HTTPS PUT), strips `outputSchema`/`_meta`, and rewrites `initialize.instructions` into concise DSH workflow rules.

### Two asymmetric header rules

| Path | Rule | Why |
|---|---|---|
| OAuth (`oauth.tripo3d.ai`) | **must** carry browser-shaped `origin` / `referer` / UA | otherwise `403`, Cloudflare "error 1010" |
| MCP (`msapi.tripo3d.ai/mcp`) | **must not** carry `Origin` at all | any Origin value → `403 origin_denied` |

The bridge rebuilds the upstream header set from an allow-list and never forwards
`origin` / `referer` / `cookie`. `scripts/verify.mjs` asserts the 403, so a future
header addition fails loudly instead of breaking every tool call.

### Why the port is ephemeral

`port: 0` lets the OS pick a free loopback port; the plugin reads the real port
back from `server.address()` and registers that URL.

A fixed port is the classic way to lose this plugin: a second Host instance, or a
leftover process, takes 8899, the registration still points there, and the tools
silently talk to a stranger — or fail with no useful error. Reading the bound port
back makes that state unrepresentable.

---

## Install

**From npm** — published as
[`dsh-tripo-connector`](https://www.npmjs.com/package/dsh-tripo-connector):

```bash
dsh plugin add dsh-tripo-connector
```

**From the plugin market**: **Plugins → Discover**, search `tripo`, install.
(Available once the catalog listing is approved.)

**From a local checkout** (for development):

```bash
# from the directory that contains this checkout
dsh plugin install ./dsh-tripo-connector
```

Or **Plugins → Add plugin → local directory** and pick this folder.

**In Antigravity (one-command lazy install)** — generates `~/.gemini/config/plugins/tripo-studio/` (`plugin.json`, `mcp_config.json`, `assets/icon.svg`, `skills/tripo-studio/SKILL.md`) automatically:

```bash
npx -y -p dsh-tripo-connector dsh-tripo-login --setup antigravity
npx -y -p dsh-tripo-connector dsh-tripo-login --agent   # if not signed in yet
```

**In other non-official stdio MCP clients (Cursor, Windsurf, Cline, Cherry Studio, OpenCode, etc.)** — Tripo natively supports ChatGPT, Codex, Claude Code, Manus, and MiniMax Code; for everything else, use the bundled `dsh-tripo-stdio` CLI (shares `~/.dsh/tripo-connector.json` and `.lock` safely with DSH, avoids Cloudflare `error 1010`, and includes `tripo_upload_local_file`):

```json
{
  "mcpServers": {
    "tripo-studio": {
      "command": "npx",
      "args": ["-y", "-p", "dsh-tripo-connector", "dsh-tripo-stdio"]
    }
  }
}
```

See [docs/INSTALL.md](docs/INSTALL.md) for profile persistence (`cordis.patch.yml` vs `dsh plugin add`), proxy configuration, and `toolLoading` options.

## Sign in

**Interactive (human in terminal):**

```bash
npx dsh-tripo-login                 # opens a browser, waits for the loopback callback
npx dsh-tripo-login --status        # is a usable token stored?
npx dsh-tripo-login --sign-out      # forget the token
npx dsh-tripo-login --no-open                            # print the URL instead of opening a browser
npx dsh-tripo-login --set-proxy http://127.0.0.1:7897    # save proxy to ~/.dsh/tripo-connector.config.json
npx dsh-tripo-login --clear-proxy                        # remove saved proxy
npx dsh-tripo-login --set-tool-loading on-demand         # or eager
```

**AI-driven lazy sign-in (user never touches a terminal):**

```bash
npx dsh-tripo-login --agent --json  # starts background listener, immediately returns authUrl
npx dsh-tripo-login --callback "<pasted-callback-url>"  # fallback if browser cannot reach 127.0.0.1
```

No DSH restart needed afterwards: the bridge re-reads the token on every request.

The callback port is checked **before** the client is registered, and falls back to
an OS-assigned port when the configured one is busy — preventing
`ERR_CONNECTION_REFUSED` from port collisions.

`scripts/login-start.mjs` + `scripts/login-finish.mjs` also remain for manual
two-step flows. `scripts/login-device.mjs` is kept as a **documented dead end**:
Tripo advertises a device authorization endpoint, but its client registration
rejects the `device_code` grant type, so that flow cannot complete.

## Verify

```bash
npx dsh-tripo-doctor                # checks files, tokens, upstream MCP, live bridge, and all DSH profiles
npm test                            # offline bridge unit tests + real bridge + filtered tools/list
npm run verify                      # free live checks, incl. Origin rule, signed-out UX, refresh rotation
npm run test:race                   # 5 processes refresh at once
```

All of these are free: they list tools and read/refresh tokens, and never start a paid
generation.

| Script / Command | What it proves |
|---|---|
| `npx dsh-tripo-doctor` (`scripts/doctor.mjs`) | token, refresh token, upstream reachability, live Host bridge, profile wiring across `<DSH_HOME>/profiles/*`, and `mcpManager.register` |
| `scripts/verify.mjs` | token store, live `initialize` + `tools/list`, the Origin rule, signed-out behaviour, error-message quality, refresh-token rotation |
| `scripts/test-bridge.mjs` | offline unit tests: `readConfig`, `toolLoading`, `tripo_upload_image` filter, `outputSchema` strip, `initialize` rewrite, `401` retry, HTTP `CONNECT` proxy, multi-profile doctor detection, callback paste exchange |
| `scripts/test-plugin.mjs` | `apply()` runs against a fake Cordis context (`on-demand` default + `eager` override) and the bridge serves clean DSH tools |
| `scripts/test-refresh-race.mjs` | 5 processes demanding a token at once all succeed, with no lock left behind |

## What a signed-out machine looks like

Deliberately unalarming, because the failure mode this replaces was silence:

- the tools stay mounted (`initialize` and `tools/list` are answered locally from
  the last good tool list),
- calling one returns `isError: true` with
  `Tripo Studio is not signed in on this machine. → run \`npx dsh-tripo-login\` (or for AI agents, run \`npx dsh-tripo-login --agent\` and send the authorization URL to the user), then retry`.

`scripts/verify.mjs` asserts all three of those properties in a throwaway
`DSH_HOME`, so they cannot rot.

## The refresh-token trap

Tripo **rotates the refresh token on every refresh** (verified: the stored token's
hash changes each time). Two processes refreshing at once therefore invalidate each
other, and the symptom is an intermittent `invalid_grant` that looks like a corrupt
store.

`currentAccessToken()` blocks both races:

- in-process: one `refreshing` promise, so concurrent tool calls do not each refresh;
- cross-process: a lock file (`tripo-connector.json.lock`, created `wx`, 60 s
  treated as stale), and the holder **re-reads the store after locking** so a token
  someone else already rotated is used instead of refreshed again.

Verified with 5 concurrent processes: all succeed, no `invalid_grant`, no lock left
behind.

## Known limits

- **High-resolution photos of real faces are rejected** by Tripo's moderation
  (`moderation_rejected`); a smaller image passes. A workaround that works:
  redraw the image with an image model first, then run image-to-3D on the
  redrawn (synthetic) image.
- **One account per machine.** The token file is per `DSH_HOME`; a second account
  means signing in again.
- **Credits are yours.** The plugin never verifies a balance; a generation spends
  Studio credits according to Tripo's own rules.
- **Editing local `file:///` source requires restarting DSH once.** Node's ESM
  cache keeps the previously imported `index.js` in memory across `cordis.patch.yml`
  HMR reloads.
- The device-code flow is advertised by Tripo but not provisioned (see above).

## Layout

| File | Role |
|---|---|
| `AGENTS.md` | SOP, lazy AI login flow, workflow rules, and hard pitfalls for DeepSeek Harness & coding agents |
| `index.js` | the plugin: bridge, `/healthz`, proxy + 401 retry, tool/instruction hygiene, `mcpManager.register('tripo', …)` |
| `lib/tripo.mjs` | endpoints, proxy-aware HTTPS client & streaming tunnel, OAuth, token store, refresh lock, error humanisation |
| `scripts/login*.mjs` | sign-in: `npx dsh-tripo-login` (interactive, `--agent` detached mode, `--callback` paste mode), two-step scripts, device-code probe |
| `scripts/setup-antigravity.mjs` | one-command Antigravity plugin generator (`--setup antigravity`) |
| `scripts/mcp-stdio.mjs` | `dsh-tripo-stdio` stdio MCP bridge for Antigravity and other stdio MCP clients (reuses the same bridge & token lock) |
| `scripts/doctor.mjs` | `npx dsh-tripo-doctor` |
| `scripts/verify.mjs` | free end-to-end checks against the live endpoint |
| `scripts/test-bridge.mjs` | offline unit tests (filtering, 401 retry, proxy CONNECT, config, profile wiring, callback exchange) |
| `scripts/test-plugin.mjs` | runs `apply()` against a fake Cordis context and checks the live bridge |
| `docs/INSTALL.md` | persistence, multi-window, token location, uninstall |
| `docs/DETAIL.md` | plugin-market listing copy |

## Licence

MIT.

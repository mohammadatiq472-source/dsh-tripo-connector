# dsh-tripo-connector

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
> | Surface | 39 MCP tools | REST endpoints |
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
- server name: `tripo` → tools appear to agents as `mcp__tripo__*` (**39 tools**)
- sign-in: one command, no API key, no environment variables
- token storage: `~/.dsh/tripo-connector.json` (mode `0600`)
- persistence: one `insert` row in the profile's `cordis.patch.yml`

```bash
npm run login     # browser sign-in once
npm run doctor    # is everything actually wired?
npm test          # real MCP through the bridge: 39 tools
```

Install and persistence details: **[docs/INSTALL.md](docs/INSTALL.md)**.

---

## Why the plugin exists at all

DSH's MCP client sends exactly the `headers` an entry declares and nothing else,
and it has no OAuth client for an MCP endpoint that answers
`401 authorization_required`. Tripo's access token expires about an hour after it
is issued, and refreshing it needs a browser-shaped User-Agent (its OAuth host
Cloudflare-403s anything script-like). So *something* has to hold the refresh
token and mint a bearer token per request. That is this plugin:

1. starts a loopback HTTP bridge on an **ephemeral** port,
2. registers `tripo` with `ctx.mcpManager` pointing at it,
3. on every bridge request, takes a fresh access token and forwards the JSON-RPC
   body to Tripo with an explicit, small header set.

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

The plugin's own `cordis.patch.yml` only mounts the row; it does **not** create the
profile entry that makes it persistent. See
[docs/INSTALL.md](docs/INSTALL.md) for the exact profile row, the junction used on
this machine, and why `file:///` is preferred over a package name.

## Sign in

```bash
npm run login                 # opens a browser, waits for the loopback callback
npm run login -- --status     # is a usable token stored?
npm run login -- --sign-out   # forget the token
npm run login -- --no-open    # print the URL instead of opening a browser
```

No restart needed afterwards: the bridge re-reads the token on every request.

The callback port is checked **before** the client is registered, and falls back to
an OS-assigned port when the configured one is busy — the old two-step flow could
register one port and listen on another, which is exactly the
`ERR_CONNECTION_REFUSED` people hit.

> **On the limits of our own testing.** The full browser sign-in flow (open tab →
> approve → callback → token exchange) has been verified in parts (port selection,
> error branches, token exchange logic) but not end-to-end in one run by the
> maintainer. If it fails at the callback step, the log at
> `~/.dsh/tripo-connector.log` names the exact step.

`scripts/login-start.mjs` + `scripts/login-finish.mjs` remain for the case where the
browser round-trip outlives the process. `scripts/login-device.mjs` is kept as a
**documented dead end**: Tripo advertises a device authorization endpoint, but its
client registration rejects the `device_code` grant type, so that flow cannot
complete. Run it to see the finding, not to sign in.

## Verify

```bash
npm run doctor                                                      # 12 checks, names the next step for each failure
npm test                                                            # plugin logic + real bridge + real tools/list
npm run verify                                                      # 16 free checks, incl. the Origin rule
npm run test:race                                                   # 5 processes refresh at once
```

All of these are free: they list tools and read tokens, and never start a paid
generation.

| Script | What it proves |
|---|---|
| `scripts/doctor.mjs` | token, refresh token, upstream reachability, the live Host bridge, the profile row, and that `mcpManager.register` actually fires |
| `scripts/verify.mjs` | token store, live `initialize` + `tools/list`, the Origin rule, signed-out behaviour, error-message quality, refresh-token rotation |
| `scripts/test-plugin.mjs` | `apply()` runs against a fake Cordis context and the bridge it started serves 39 tools |
| `scripts/test-refresh-race.mjs` | 5 processes demanding a token at once all succeed, with no lock left behind |

## What a signed-out machine looks like

Deliberately unalarming, because the failure mode this replaces was silence:

- the tools stay mounted (`initialize` and `tools/list` are answered locally from
  the last good tool list),
- calling one returns `isError: true` with
  `Tripo Studio is not signed in on this machine. → run \`npm run login\` in the
  connector folder, then retry`.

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
  (`moderation_rejected`); a smaller image (around 457×671) passes. A workaround that
  works: redraw the image with an image model first, then run image-to-3D on the
  redrawn (synthetic) image.
- **One account per machine.** The token file is per `DSH_HOME`; a second account
  means signing in again.
- **Credits are yours.** The plugin never verifies a balance; a generation spends
  Studio credits according to Tripo's own rules.
- **`npm run doctor` cannot see a Host that predates this version.** A running DSH
  started before 0.4.0 has no bridge marker, so the bridge check warns until DSH is
  restarted once.
- The device-code flow is advertised by Tripo but not provisioned (see above).

## Layout

| File | Role |
|---|---|
| `index.js` | the plugin: bridge, `/healthz`, tool-list cache, `mcpManager.register('tripo', …)` |
| `lib/tripo.mjs` | endpoints, proxy-aware HTTPS client, OAuth, token store, refresh lock, error humanisation |
| `scripts/login*.mjs` | sign-in: one-shot (default), two-step, and a device-code dead-end probe |
| `scripts/doctor.mjs` | `npm run doctor` |
| `scripts/verify.mjs` | 16 free checks against the live endpoint |
| `scripts/test-plugin.mjs` | runs `apply()` against a fake Cordis context |
| `scripts/test-refresh-race.mjs` | proves the cross-process refresh lock |
| `docs/INSTALL.md` | persistence, multi-window, token location, uninstall |
| `docs/DETAIL.md` | plugin-market listing copy |

## Licence

MIT.

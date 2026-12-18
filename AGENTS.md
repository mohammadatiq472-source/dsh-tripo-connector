# AGENTS.md — DeepSeek Harness & Coding Agent 操作手册

> 本文件面向 DeepSeek Harness（DSH）及所有代码 Agent。拿到本仓库或 npm 包名 `dsh-tripo-connector` 后，请严格按以下边界、标准流程与避坑清单执行。

## 1. 角色与边界

- **这是什么**：DSH 的 **Tripo Studio 远程 MCP 桥接插件**（`dsh-tripo-connector`）。它在本地起一个回环 HTTP 桥接并向 `ctx.mcpManager` 注册 `tripo` 服务（工具命名空间 `mcp__tripo__*`）。
- **计费与认证通道**：只接 **MCP 通道**（`https://msapi.tripo3d.ai/mcp`，消耗用户自己的 **Tripo Studio 订阅积分**，走 OAuth 2.1 + PKCE 浏览器授权，token 存于 `<DSH_HOME>/tripo-connector.json`，默认 `~/.dsh/tripo-connector.json`）。
- **明确边界**：
  - **不是** Tripo REST API（`https://openapi.tripo3d.ai` / `tsk_…` API key）。**禁止安装或改用 `tripo-cli`**，也不要向用户索要 API key。
  - **不要向用户索要 Tripo Studio 网页里给 Claude / Codex 用的 MCP 配置或链接**：那个入口绑定的是 Claude / Codex 各自的 OAuth 客户端，与 DSH 不通用。请直接用本插件自带的 `npx dsh-tripo-login --agent` 完成授权。
- **适用宿主矩阵**：
  - Tripo 官方当前原生支持：**ChatGPT、Codex、Claude Code、Manus、MiniMax Code**（这些客户端直接走官方入口即可）；
  - **本插件专门适配官方未原生支持的客户端**：**DeepSeek Harness（DSH）**、**Antigravity**，以及其他通用 stdio MCP 宿主（Cursor / Windsurf / Cline / Cherry Studio / OpenCode 等），全部共用同一份 `<DSH_HOME>/tripo-connector.json` 与 `.lock` 锁，自动规避 `oauth.tripo3d.ai` 的 Cloudflare `403 error 1010` 与 `/mcp` 的 `403 origin_denied`，并自带 `tripo_upload_local_file`。
- **桥接层行为**：
  - 默认以 `toolLoading: 'on-demand'` 注册（可在 `cordis.patch.yml` 的 `config` 或 `~/.dsh/tripo-connector.config.json` 改为 `eager`），避免每轮对话把全套大 Schema 一次性灌给模型导致选错工具或 token 暴涨。
  - 上游工具列表为动态拉取；桥接层会自动过滤依赖 ChatGPT/OpenAI `openai/fileParams` 的不兼容工具（如 `tripo_upload_image`），剥离冗余 `outputSchema` / `_meta`，并将 `initialize.instructions` 精简为 DSH 专用规则。

## 2. 标准作业流程（SOP，全程串行执行）

1. **按你当前所在宿主安装插件**（若尚未安装）：
   - **DeepSeek Harness（DSH）**：直接运行 `dsh plugin add dsh-tripo-connector`（或从插件市场搜索安装；本地源码则按 `docs/INSTALL.md` 挂载到对应 profile 的 `cordis.patch.yml`，推荐 `port: 0`、`toolLoading: on-demand`）。
   - **Antigravity**：一键运行 `npx -y -p dsh-tripo-connector dsh-tripo-login --setup antigravity`（自动在 `~/.gemini/config/plugins/tripo-studio/` 生成完整插件包：含 `plugin.json`、`mcp_config.json`、`assets/icon.svg`、`skills/tripo-studio/SKILL.md`；本地源码开发可加 `--local`）。完成后顺手提醒用户在 `[tripo-3d](customization://tripo-3d)` 关掉余额为 0 的官方 REST API 插件。
   - **其他 stdio MCP 客户端（Cursor / Windsurf / Cline / Cherry Studio 等）**：在对应 MCP 配置里写入 `command: "npx"`, `args: ["-y", "-p", "dsh-tripo-connector", "dsh-tripo-stdio"]`。
2. **先跑体检**：运行 `npx dsh-tripo-doctor`（本地源码开发也可用 `npm run doctor`）。
   - 它会自动扫描 `<DSH_HOME>/profiles/*`（支持所有 profile、同时识别 `package.json` bundle 安装与 `cordis.patch.yml` 挂载），并检查 token、上游连通性、Origin 规则与活桥接状态。
3. **检查持久化配置**：
   - 若 `profile entry` 未通过，运行 `dsh plugin add dsh-tripo-connector`，或在目标 profile 的 `cordis.patch.yml`（先备份）加入：
     ```yaml
     - insert:
         - id: tripo-connector
           name: dsh-tripo-connector
           config:
             port: 0
             toolLoading: on-demand
     ```
   - 若处于代理环境，直接运行 `npx dsh-tripo-login --set-proxy http://127.0.0.1:<port>`（或设置 `HTTPS_PROXY`），桥接和 OAuth 会统一走该代理；取消代理可用 `--clear-proxy`，切换工具加载模式可用 `--set-tool-loading on-demand|eager`。
4. **懒人化自动引导登录（无需用户敲终端命令）**：
   - 若 `doctor` 提示未登录、缺少 refresh token 或 `invalid_grant`，**不要伪造或绕过登录，也不要让用户手动去敲命令**；由 **AI 自己直接执行**：
     ```bash
     npx dsh-tripo-login --agent --json
     ```
   - 该命令会在 1–2 秒内立即返回（不阻塞）：
     - 若返回 `status: "already_connected"`：无需登录，直接进入下一步。
     - 若返回 `status: "pending_user_authorization"`：它已经在本地后台挂好了 10 分钟有效的回环监听端口，并返回 `authUrl`。
   - **接下来 AI 只需把 `authUrl` 发给用户**：
     1. 提示用户点击该链接并在浏览器里点「同意授权」（点完关掉网页即可，token 自动落盘，无需重启 DSH）。
     2. 顺带说明兜底方案：如果用户在远程机器/手机浏览器打开，跳转后出现 `ERR_CONNECTION_REFUSED`，直接把浏览器地址栏里的完整回调链接（`http://127.0.0.1:.../callback?code=...&state=...`）复制发给 AI，由 AI 执行：
        ```bash
        npx dsh-tripo-login --callback "<用户粘贴的回调URL>"
        ```
   - 用户确认完成后，AI 运行 `npx dsh-tripo-login --status` 与 `npx dsh-tripo-doctor` 复核。
5. **最终验证**：
   - 确认 `npx dsh-tripo-doctor` 全部通过（如在本地源码仓库开发，另跑 `npm test` 与 `npm run verify`）。
   - 注意：若改动了通过 `file:///` 加载的本地 `index.js` / `lib/tripo.mjs`，由于 Node ESM 模块缓存，需重启一次 DSH 让 Host 加载新源码。

## 3. 使用 Tripo MCP 工具时的调用规则

- **按需加载工具**：默认 `on-demand` 模式下，系统提示只列工具目录；先调用 `mcp__tripo__load_tools` 加载本次需要的原始工具名（例如 `["tripo_list_model_assets"]`），不要一次性全加载。
- **上传本地图片 / 模型**：优先直接调用桥接内置的 **`tripo_upload_local_file({ file_path })`**（支持 PNG/JPEG/WebP ≤ 20 MiB、GLB/FBX/OBJ/STL ≤ 100 MiB；桥接会在本地自动申请 upload grant 并用原样 `required_headers` 完成 HTTPS `PUT`，直接返回 `object_key`，且绝不泄露签名 URL）。如需手动上传，必须先调 `tripo_create_image_upload_grant`（或 `tripo_create_model_upload_grant`），再用 `node:https` **原样携带 `upload_grant.required_headers`** 做 HTTP `PUT`。绝不传 `result_key`，也不要调用已被隐藏的 `tripo_upload_image`。
- **导出下载 3D 模型（GLB/FBX/OBJ）**：`tripo_get_model_asset` 只返回预览图 `image_url`、`part_names` 和动画，**绝不返回模型文件**。下载文件必须按顺序走：`tripo_export_model` → 轮询 `tripo_get_model_task` 到终态 `success` → 用 `task.export_id` 调 `tripo_get_model_export` 取 `download_url`。
- **轮询异步任务**：`status="submit"` 仍是非终态，必须轮询 `tripo_get_model_task` / `tripo_get_image_task` 直到 `success` / `fail` / `expire` / `cancel`。同一生成意图复用稳定的 `idempotency_key`。

## 4. 硬性避坑清单（严禁违反）

1. **禁止并发触发 token 刷新**：Tripo 每次 refresh 都会**轮换** refresh token，旧 refresh token 立刻作废。虽然 `currentAccessToken()` 已有进程内单飞与跨进程 `.lock` 锁，仍禁止并发跑多个可能触发刷新的命令（`npx dsh-tripo-doctor`、`npm run verify`、`npm run test:race` 必须串行）。
2. **禁止用 `fetch()` 直接做 S3 预签名 `PUT`**：`fetch()` 会重算或追加请求头，导致 S3 返回 `SignatureDoesNotMatch`。必须用 `node:https` 原样发送 `grant.required_headers`。
3. **禁止向 `/mcp` 发送 `Origin` 头**：`https://msapi.tripo3d.ai/mcp` 对任何 `Origin` 值都返回 `403 origin_denied`。桥接层只按白名单转发头，严禁透传 `origin` / `referer` / `cookie`。
4. **OAuth 请求必须保持浏览器形态头**：`https://oauth.tripo3d.ai` 位于 Cloudflare 后方，非浏览器 `User-Agent` 或缺少 `Origin`/`Referer` 会触发 `403 error 1010`。OAuth 路径与 `/mcp` 路径的头集合绝不可混用。
5. **保护用户凭据与额度**：绝不在日志、聊天回复或 git 提交中打印 `<DSH_HOME>/tripo-connector.json` 中的 `accessToken` / `refreshToken` 或预签名 URL；绝不发起未经用户明确同意的付费生成调用。

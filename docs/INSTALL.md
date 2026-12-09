# 安装与持久化（desktop profile）

这份文档回答一个问题：**怎么让 `mcp__tripo__*` 这 39 个工具在 DSH 重启之后还在，而且其他窗口也能用。**

> **这个插件接的是 MCP，不是 API。**
> MCP 端点 `https://msapi.tripo3d.ai/mcp` 走 Tripo Studio 订阅积分；
> API 端点 `openapi.tripo3d.ai` 是另一套独立计费、要 `tsk_…` key 的服务，本插件完全不碰。
> 所以**不要装 `tripo-cli`** —— 那是 API 通道的官方 CLI，用不了订阅积分。

## 一句话结论

插件本身只做两件事：起一个回环桥接（注入 Bearer、不转发 Origin），然后 `ctx.mcpManager.register('tripo', …)`。
**持久化不是插件做的，是 profile 的 `cordis.patch.yml` 做的** —— 加载器每次 Host 启动都会重新组合这棵树，所以只要那一行还在，重启后 `apply()` 就会再跑一次。

## 已经装好的状态

`%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 末尾（下面的用户名换成本机实际的）：

```yaml
- insert:
    - id: tripo-connector
      name: 'file:///C:/Users/<you>/.dsh/plugins/dsh-tripo-connector/index.js'
      config:
        port: 0
```

`%USERPROFILE%\.dsh\plugins\dsh-tripo-connector` 是指向本仓库 checkout 的目录联接（junction）：

```cmd
mklink /J "%USERPROFILE%\.dsh\plugins\dsh-tripo-connector" "<这个仓库的绝对路径>"
```

> **⚠️ Windows 下创建 junction 需要管理员权限，或开启「开发者模式」**
> （设置 → 系统 → 开发者选项）。没有权限时命令会报
> **「您没有足够的权限执行此操作」** —— 这不是插件的问题。
>
> 两种解法：
> 1. 用「以管理员身份运行」的终端执行上面的 `mklink /J`；
> 2. 或者打开开发者模式后，在普通终端重跑同一条命令。

**没有权限也不想开管理员时的备选方案**：直接把整个目录复制过去。

```cmd
xcopy /E /I /Y "<这个仓库的绝对路径>" "%USERPROFILE%\.dsh\plugins\dsh-tripo-connector"
```

代价是**改源码不再自动生效**：复制出来的是快照，`plugins-src` 里再改代码，跑的仍是 `~/.dsh` 里那份旧的。
每次改完要重新 `xcopy` 一次，并让 DSH 重新加载（改 `cordis.patch.yml` 触发 HMR，或重启 DSH）。
所以复制只适合"装一次就不再动"，日常开发还是用 junction。

**为什么优先用联接而不是复制**：改源码立刻生效（HMR 会重新组合），而且只有一份代码，不会出现"改了 `plugins-src` 但跑的是 `~/.dsh` 里那份旧代码"。
**为什么 `name` 用 `file:///` 绝对路径而不是包名**：包名要求这个包在 profile 的 `node_modules` 里被 pnpm 正确链接。`file:///` 由加载器直接 `import()`，不经过 pnpm 解析，少一个失败面。

## 端口为什么是 0

`port: 0` 让操作系统分配一个空闲回环端口，插件从 `server.address()` 读回真实端口再注册。

固定端口（原来的 8899）是个陷阱：第二个 Host 实例、或者一个没退干净的旧进程占着 8899 时，新 Host 的 `listen` 失败，但注册仍然指向 8899 —— 工具会安静地打到别人的桥接上，或者直接连不上。用 0 就没有这个状态。

要固定端口（调试代理时）就写 `port: 8899`。

插件会把绑定的 URL 写进 `~/.dsh/tripo-connector.bridge.json`，`npm run doctor` 靠它探活
（桥接还额外提供 `GET /healthz`，返回 pid、登录状态、缓存工具数）。

## 怎么验证（不花 Tripo 额度）

```bash
cd <这个仓库的绝对路径>

npm run doctor          # 12 项体检，每条失败都打印修复命令
npm test                # 假 Cordis 上下文 + 真桥接 + 真 tools/list（39 工具）
npm run verify          # 16 项免费检查（含 Origin 规则、未登录行为、刷新轮换）
npm run test:race       # 5 进程并发刷新（会真的刷新一次，token 会轮换）
```

看运行中的 Host 有没有真的加载：

```bash
tail -20 ~/.dsh/tripo-connector.log
# 期望看到：
#   tripo: apply (proxy=none bridge=http://127.0.0.1:<port>/mcp sign-in=fresh)
#   tripo: MCP server "tripo" registered at http://127.0.0.1:<port>/mcp
```

看工具在不在（在 DSH 里跑）：`cordis_inspect_query(platform=host, provider=Tool, method=listTools)`，搜 `mcp__tripo__`。

## 生效时机：三种情况

| 改动 | 生效方式 |
|---|---|
| 改 `index.js` / `lib/tripo.mjs` | HMR 检测到已链接包的文件变化，下次重新组合时替换，**不用重启** |
| 改 `cordis.patch.yml` | `dsh-hmr` 监听 profile 的 patch 文件，自动重新组合，**不用重启** |
| 改 `package.json` 的 `dsh.profile.bundles` | 需要重启 |

HMR 由 `dsh-base` 在 `profileContext` 存在时启用（`root: []`），desktop 走的就是这条路。
如果哪天发现改了 patch 文件没反应，重启 DSH 一定生效 —— 这是保底，不是常规路径。

## 多窗口

**所有 DSH 窗口共享同一个 Host 进程。** 实测：desktop Host（PID 36732）一个人持有 `55763`–`55767` 五个回环端口，也就是五个窗口的 Web 服务都在这一个进程里。

所以：

- **不需要**为每个窗口单独装插件、单独起桥接。`mcpManager` 只有一份注册表，`tripo` 注册一次，所有窗口的 agent 都能看到 `mcp__tripo__*`。
- 反过来，这也意味着**插件只加载一次**，日志里每次启动只应出现一行 `apply`。如果看到同一个时间点出现两行，说明起了两个 Host（通常是残留进程），那才会有端口和 token 的竞争。
- 新开的窗口能直接看到工具，是因为工具列表是从 Host 的注册表算出来的，不是每个窗口自己连 MCP。

## token 存在哪，为什么

`%USERPROFILE%\.dsh\tripo-connector.json`（0600，原子写）。

**没有**写进 DSH 的 `credentials` 服务（`~/.dsh/.credentials.yaml`）。理由：

1. 登录脚本（`scripts/login.mjs`）在 Cordis 上下文之外跑，拿不到 `ctx.credentials`。硬要写进去就得在 CLI 里重新实现一遍 `.credentials.yaml` 的格式、锁和 0600 检查 —— 那是把 DSH 内部格式复制一份，版本一升就碎。
2. 插件和 CLI 都要读它，一个双方都能读的 JSON 文件比两个系统简单。
3. `credentials` 的 `GrantRecord` 是给 OAuth 授权流程用的，Tripo 的刷新流程在 `lib/tripo.mjs` 里，不在 DSH 的 OAuth 客户端里。

**代价**：token 是明文 JSON（权限 0600）。`credentials` 服务在本机也是明文 YAML，安全等级一样，所以这不是降级。

**共用**：因为所有窗口在同一个 Host 里、读同一个文件，所以 token 天然共用。不需要每个窗口各登录一次。

**同一目录下还会出现的文件**（都可安全删除，删了会自动重建）：

| 文件 | 作用 |
|---|---|
| `tripo-connector.json.lock` | 刷新锁；60 秒视为陈旧，可手删 |
| `tripo-connector.bridge.json` | 运行中桥接的端口，给 doctor 用 |
| `tripo-connector.tools.json` | 上一次成功的工具列表缓存（未登录时也能显示工具） |
| `tripo-connector.log` | 日志，不含 token 与正文 |
| `tripo-connector.url` / `.pending.json` | 仅登录过程中存在 |

## 一个必须知道的坑：refresh token 会轮换

实测确认：每次刷新，Tripo 都会**换发一个新的 refresh token**（存盘文件的哈希每次都变）。

这意味着**两个进程同时刷新会互相打死** —— 后写的那个把前一个刚拿到的 refresh token 顶掉，下一个请求就是 `invalid_grant`。

`currentAccessToken()` 用两层单飞挡住它：

- 进程内 `refreshing` promise（同一个 Host 里的并发工具调用不会各刷一次）；
- 跨进程锁文件 `tripo-connector.json.lock`（`wx` 创建，60 秒视为陈旧可回收），拿到锁之后**重新读一遍**，别人已经刷过就直接用。

实测：5 个进程同时要求 token，5 个都成功，没有 `invalid_grant`，锁文件没有残留。

## 登录（token 过期且 refresh 也失效时）

```bash
cd <这个仓库的绝对路径>
npm run login                 # 打开浏览器完成授权
npm run login -- --status     # 只看状态
npm run login -- --sign-out   # 清除 token
```

登录完不用重启 —— 桥接每次请求都会重新取 token。

**回调端口**在注册 client **之前**就选好：配置里的 8901 被占用时自动改用系统分配的端口，
并且监听的就是注册时用的那个端口。旧的两步流程会注册一个端口、监听另一个，这正是
`ERR_CONNECTION_REFUSED` 的来源。

`scripts/login-start.mjs` + `login-finish.mjs` 保留给"浏览器往返比进程活得久"的场景。
`scripts/login-device.mjs` 是**记录下来的死路**：Tripo 的 discovery 文档里有
`device_authorization_endpoint`，但 client 注册拒绝 `device_code` grant type
（`400 invalid_client_metadata`），用普通 code client 去调又返回 `400 invalid_grant`。
跑它会直接告诉你这个结论，不要在那里耗时间。

## 未登录时是什么样

不吓人，也不静默：

- 工具仍然挂着（`initialize` 和 `tools/list` 由桥接本地回答，工具列表来自上一次缓存）；
- 调用工具返回 `isError: true`，正文是
  `Tripo Studio is not signed in on this machine. → run \`npm run login\` in the connector folder, then retry`。

`npm run verify` 会在一个临时 `DSH_HOME` 里把这三条都断言一遍。

## 卸载

删掉 `cordis.patch.yml` 里那段 `insert` 就行（HMR 会立刻把 server 和 39 个工具撤掉）。
`~/.dsh/plugins/dsh-tripo-connector` 联接、`~/.dsh/tripo-connector*` 可以一起删。

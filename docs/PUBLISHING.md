# 上架清单

> 目标：把 `dsh-tripo-connector` 发布到 npm，并收录进 awesome-dsh-plugin（DSH 插件市场索引）

---

## 一、收录机制（已查证）

**不是直接 PR 到 dshmarket**。`dshmarket` 只是市场 UI，目录来自另一个仓库：

- 目录仓库：`awesome-dsh-plugin/awesome-dsh-plugin`
- 市场索引：`https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json`（format-1 index，从 npm 提供）
- **提交方式**：在目录仓库加**一个文件** `data/plugins/<owner>__<repo>.yml`
- README 是自动生成的，不要手改

### 硬性要求（每条都会被自动检查）

| 要求 | 我们 | 状态 |
|---|---|---|
| `package.json` 声明 `dsh.bundle` manifest | `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` | ✅ |
| 仓库至少 **1 天**年龄 | 创建于 2026-12-09 04:39Z | ⏳ **需等满 24h** |
| 仓库带 `dsh-plugin` topic | 已有 | ✅ |
| **发布到 npm**（index 只收录 npm 上有版本的） | 包名 `dsh-tripo-connector` 可用，未登录 | ⏳ **需 npm 登录并发布** |

> `dsh.client` 单独存在**不算**可安装，必须是 `dsh.bundle`。我们是 bundle，没问题。

---

## 二、上架前要做的事（按顺序）

### 1. npm 登录

```bash
npm login
npm whoami        # 应打印用户名
```

### 2. 确认包名和版本

```bash
npm view dsh-tripo-connector version   # 应 404（说明名字可用）
node -p "require('./package.json').version"   # 0.4.0
```

### 3. 发布前自检

```bash
npm pack --dry-run
```

**必须确认输出里没有**：
- `~/.dsh/tripo-connector.json`（真实 token）
- 任何 `.log` / `.lock`
- 任何 `tsk_` 开头的字符串

当前实测：21 个文件、42 KB、无上述内容。✅

### 4. 发布

```bash
npm publish --access public
```

### 5. 验证 npm 上的包

```bash
npm view dsh-tripo-connector
npx -y dsh-tripo-connector@latest  # 可选：确认能拉下来
```

### 6. 提 PR 到目录仓库

Fork `awesome-dsh-plugin/awesome-dsh-plugin`，加文件
`data/plugins/mohammadatiq472-source__dsh-tripo-connector.yml`：

```yaml
url: https://github.com/mohammadatiq472-source/dsh-tripo-connector
name: mohammadatiq472-source/dsh-tripo-connector
category: tools
description:
  en: Connect Tripo Studio's remote MCP server to DSH — on-demand mcp__tripo__* tools for image/text-to-3D, PBR textures, rigging and animation, billed to your Studio subscription (MCP channel, not the Tripo API).
  zh: 接入 Tripo Studio 的远程 MCP 服务，按需加载兼容 DSH 的 mcp__tripo__* 工具（图生/文生 3D、PBR 贴图、绑骨、动画），走 Studio 订阅积分（MCP 通道，不是 Tripo API）。
```

**category 可选值**：`ui` / `tools` / `model` / `theme` / `integration` 等 ——
提 PR 前看一眼目录里已有的文件用的什么值，跟着用。

### 7. 等合并

README 在 PR 合并后自动重新生成，通常一天内市场就能搜到。

---

## 三、已验证的测试结果（2026-12-09）

```
npm test            → PASS  plugin registers tripo and the bridge serves the tools
                      tool count = 39
npm run verify      → 17 passed, 0 failed
npm run doctor      → 11 passed, 1 warning, 0 failed
npm run test:race   → 8 passed, 0 failed
真实 DSH 内调用     → mcp__tripo__tripo_list_model_assets 返回真实模型列表
```

**唯一那条 warning**：`running bridge — no bridge marker`。
原因是 DSH 进程还在跑旧代码（插件更新后没重启）。
**不是缺陷**，但上架前最好重启一次 DSH 让它变绿。

---

## 四、上架后要做的事

1. **README 里换掉「本地目录」安装说明**（已改，加了 npm 和 market 两条）
2. 在仓库 README 加市场徽章：
   ```markdown
   [![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)
   ```
3. 更新 CHANGELOG，记下「首次发布到 npm + 收录进市场」

---

## 五、已知未验证项（诚实记录）

来自插件开发时的实测，这些**没有**被端到端验证过：

1. **完整的浏览器登录流程**没跑通一次完整闭环。验证了端口选择、错误分支、
   token 交换逻辑，但「点浏览器授权 → 回调 → 换 token」这一整条只在代码层改过。
   README 里已经写明这个边界。
2. **设备码流程是死路**，已实测确认：DCR 拒绝 `device_code` grant type
   （`400 invalid_client_metadata`），用 code client 调 device 端点返回
   `400 invalid_grant`。`login-device.mjs` 已改成直接说明结论并退出。
3. **多窗口并发**只验证了「同一 Host 进程共享注册表」这一条，
   没有在两个真实 DSH 窗口里同时调用工具做压测。

---

## 六、如果 npm 发布卡住

| 症状 | 原因 | 处理 |
|---|---|---|
| `E401 Unauthorized` | 没登录 | `npm login` |
| `E403 You do not have permission` | 包名被占 | `npm view <name>` 确认，换 scope |
| `E402 Payment Required` | 私有包需付费 | 加 `--access public` |
| `EPUBLISHCONFLICT` | 版本已存在 | 改 `version` 再发 |

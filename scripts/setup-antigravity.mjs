#!/usr/bin/env node
/**
 * One-command Antigravity plugin installer for Tripo Studio (Subscription MCP).
 *
 * Creates `~/.gemini/config/plugins/tripo-studio/` with:
 *   - `plugin.json`
 *   - `mcp_config.json` (wiring `dsh-tripo-stdio` via `npx`, or `--local` script)
 *   - `assets/icon.svg`
 *   - `skills/tripo-studio/SKILL.md`
 *   - `README.md`
 *
 * Usage:
 *   npx -y -p dsh-tripo-connector dsh-tripo-login --setup antigravity
 *   node scripts/setup-antigravity.mjs [--local] [--json]
 */
import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = join(here, '..')

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version ?? '1.3.0'
  } catch {
    return '1.3.0'
  }
}

export function geminiHome() {
  return process.env.GEMINI_HOME || join(homedir(), '.gemini')
}

export function installAntigravityPlugin({ targetGeminiHome = geminiHome(), local = false } = {}) {
  const version = readPackageVersion()
  const pluginDir = join(targetGeminiHome, 'config', 'plugins', 'tripo-studio')
  const assetsDir = join(pluginDir, 'assets')
  const skillDir = join(pluginDir, 'skills', 'tripo-studio')

  mkdirSync(assetsDir, { recursive: true })
  mkdirSync(skillDir, { recursive: true })

  const pluginJson = {
    name: 'tripo-studio',
    displayName: 'Tripo Studio (Subscription MCP)',
    description:
      'Connect Tripo Studio\'s remote MCP server (msapi.tripo3d.ai/mcp) to Antigravity using your Studio subscription credits via the local OAuth + stdio bridge, with one-call local file upload.',
    version,
    logo: 'assets/icon.svg',
    suggestedPrompts: [
      'List my recent Tripo Studio 3D model assets',
      'Upload a local reference image with tripo_upload_local_file and generate a 3D model',
      'Export one of my Tripo Studio models to GLB and download it locally',
    ],
    author: {
      name: 'mohammadatiq472-source',
      url: 'https://github.com/mohammadatiq472-source',
    },
    homepage: 'https://github.com/mohammadatiq472-source/dsh-tripo-connector#readme',
    repository: {
      type: 'git',
      url: 'https://github.com/mohammadatiq472-source/dsh-tripo-connector.git',
    },
  }

  const stdioScript = join(packageRoot, 'scripts', 'mcp-stdio.mjs').replaceAll('\\', '/')
  const serverEntry = local
    ? { command: process.execPath, args: [stdioScript] }
    : { command: 'npx', args: ['-y', '-p', 'dsh-tripo-connector', 'dsh-tripo-stdio'] }

  const mcpConfig = {
    mcpServers: {
      'tripo-studio': serverEntry,
    },
  }

  const readme = `# Tripo Studio (Subscription MCP) for Antigravity

Connects Tripo Studio's personal subscription MCP server (\`https://msapi.tripo3d.ai/mcp\`) to Antigravity through \`dsh-tripo-connector\`'s stdio OAuth bridge (\`dsh-tripo-stdio\`).

## Why a stdio bridge instead of direct \`url\`?

- \`https://oauth.tripo3d.ai\` is fronted by Cloudflare and returns \`403 error 1010\` to non-browser OAuth HTTP clients.
- \`https://msapi.tripo3d.ai/mcp\` rejects any \`Origin\` header with \`403 origin_denied\`.
- Using the stdio bridge shares your existing \`~/.dsh/tripo-connector.json\` OAuth grant (safely coordinated with DSH via \`.lock\`), supports HTTP proxies and \`401\` forced-refresh retry, strips \`outputSchema\` bloat, hides ChatGPT-only \`tripo_upload_image\`, and adds the one-call \`tripo_upload_local_file\` helper.

## Quick Commands

\`\`\`bash
npx -y -p dsh-tripo-connector dsh-tripo-login --agent     # non-blocking browser sign-in
npx -y -p dsh-tripo-connector dsh-tripo-doctor            # verify token and upstream MCP health
npx -y -p dsh-tripo-connector dsh-tripo-login --set-proxy http://127.0.0.1:7897
\`\`\`
`

  writeFileSync(join(pluginDir, 'plugin.json'), `${JSON.stringify(pluginJson, null, 2)}\n`)
  writeFileSync(join(pluginDir, 'mcp_config.json'), `${JSON.stringify(mcpConfig, null, 2)}\n`)
  copyFileSync(join(packageRoot, 'icon.svg'), join(assetsDir, 'icon.svg'))
  copyFileSync(join(packageRoot, 'templates', 'antigravity', 'SKILL.md'), join(skillDir, 'SKILL.md'))
  writeFileSync(join(pluginDir, 'README.md'), readme)

  return {
    pluginDir,
    version,
    mode: local ? 'local' : 'npx',
    files: [
      join(pluginDir, 'plugin.json'),
      join(pluginDir, 'mcp_config.json'),
      join(assetsDir, 'icon.svg'),
      join(skillDir, 'SKILL.md'),
      join(pluginDir, 'README.md'),
    ],
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]).toLowerCase() === realpathSync(fileURLToPath(import.meta.url)).toLowerCase()
  } catch {
    return false
  }
})()

if (isMain) {
  const args = new Set(process.argv.slice(2))
  const result = installAntigravityPlugin({ local: args.has('--local') })
  if (args.has('--json')) {
    console.log(JSON.stringify({ status: 'installed', ...result }, null, 2))
  } else {
    console.log(`Installed Antigravity plugin "tripo-studio" (${result.version}, mode=${result.mode})`)
    console.log(`  dir  : ${result.pluginDir}`)
    console.log('  next : run `npx -y -p dsh-tripo-connector dsh-tripo-login --agent` if not signed in yet')
    console.log('  tip  : disable the separate REST API plugin "tripo-3d" in Antigravity Customizations if unused')
  }
}

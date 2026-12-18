---
name: tripo-studio
description: Use Tripo Studio's personal subscription MCP server (`msapi.tripo3d.ai/mcp`) via the `tripo-studio` MCP server to list assets, upload local images/models, generate 3D models, texture, segment, rig, animate, and export GLB/FBX/OBJ files on Studio subscription credits (not the separate `tripo-3d` REST OpenAPI plugin).
---

# Tripo Studio MCP Workflow (Subscription Channel)

This skill drives the **`tripo-studio`** MCP server backed by `https://msapi.tripo3d.ai/mcp` via `dsh-tripo-connector`'s stdio OAuth bridge (`dsh-tripo-stdio`).

## Channel Distinction (Read First)

- **`tripo-studio` (this plugin)**: connects to `https://msapi.tripo3d.ai/mcp` and spends **Tripo Studio subscription credits** (OAuth 2.1 token stored in `~/.dsh/tripo-connector.json`, safely shared with DSH via `.lock`).
- **`tripo-3d` (official Marketplace plugin)**: connects to `https://openapi-mcp.tripo3d.ai/mcp` and requires a separate REST OpenAPI balance (`tsk_…`). Do **not** mix task IDs or model IDs across the two channels.

## Credit Guardrail

- Read-only inspection tools (`tripo_list_*`, `tripo_get_*`, `tripo_upload_local_file`, `tripo_create_*_upload_grant`) spend **0 credits**.
- Before calling any generation, retexturing, segmentation, rigging, animation, or remesh tool that spends Studio credits, confirm the user's intent and key parameters (model family/version, face limit, texture/PBR) unless the user already gave explicit go-ahead.

## Standard Workflows

### 1. Upload a Local Image or 3D Model

Always prefer the bridge-local helper tool:

```json
tripo_upload_local_file({ "file_path": "/absolute/path/to/reference.png" })
```

- Supports images (`PNG`, `JPEG`, `WebP` up to 20 MiB) and 3D models (`GLB`, `FBX`, `OBJ`, `STL` up to 100 MiB).
- Automatically requests the upload grant and executes a verbatim-header HTTPS `PUT` (proxy-aware, never logs signed URLs) and returns `object_key`.
- Pass `object_key` to `tripo_image_to_model`, `tripo_multiview_to_model`, `tripo_texture_model`, or `tripo_import_model`. Never pass `result_key` as an ID/key.

### 2. Async Task Polling & Idempotency

- Supply one stable `idempotency_key` per operation intent (use a new key when changing parameters).
- Poll `tripo_get_model_task` or `tripo_get_image_task` until `task.status` reaches a terminal state (`success`, `fail`, `expire`, or `cancel`). Note that `status: "submit"` is **non-terminal**.
- On `success`, read `task.model_ids`, `task.image_ids`, `task.motion_id`, or `task.export_id`.

### 3. Export and Download 3D Files (GLB / FBX / OBJ)

`tripo_get_model_asset` **never** returns a downloadable 3D mesh file — it only returns preview `image_url`, `part_names`, and animations.

To download a model locally:
1. Call `tripo_export_model` (`source_model_id`, `format`: `"glb"` / `"fbx"` / `"obj"`, `idempotency_key`).
2. Poll `tripo_get_model_task` until `status === "success"` and read `task.export_id`.
3. Call `tripo_get_model_export({ export_id })` to obtain `download_url`.
4. Download `download_url` to the requested local path (never log signed URLs or tokens).

## Authentication & Troubleshooting

- If any tool returns `Tripo Studio is not signed in` or `invalid_grant`:
  1. Run `npx -y -p dsh-tripo-connector dsh-tripo-login --agent --json` (starts a 10-minute loopback callback listener and returns `authUrl` immediately).
  2. Send `authUrl` to the user to click **Authorize** in their browser (no restart needed).
  3. If the user's browser cannot reach `127.0.0.1`, ask them to paste the final callback URL and run `npx -y -p dsh-tripo-connector dsh-tripo-login --callback "<url>"`.
- Never run multiple token-refreshing CLI scripts concurrently (Tripo rotates the refresh token on every refresh).
- Proxy settings live in `~/.dsh/tripo-connector.config.json` and can be updated via `npx -y -p dsh-tripo-connector dsh-tripo-login --set-proxy http://127.0.0.1:<port>`.

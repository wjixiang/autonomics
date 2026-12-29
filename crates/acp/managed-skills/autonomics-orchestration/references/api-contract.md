# Autonomics Orchestration — ACP Daemon HTTP API Contract

Authoritative live schema: `GET {base}/api/v1/api-docs/openapi.json`.

## Connection & Auth

Resolve `{base}` in order:
1. User-specified URL.
2. `AUTONOMICS_API_BASE_URL` (auto-injected into standard ACP sessions) or `AUTONOMICS_HTTP_API_ADDR` (prepend `http://` if bare `host:port`).
3. `<state_dir>/gateway.addr` (`AUTONOMICS_STATE_DIR`, default `~/.autonomics` on Linux/macOS or `%LOCALAPPDATA%\Autonomics` on Windows).
4. `http://127.0.0.1:8765`.

Auth & proxy rules:
- **Every `/api/v1/acp/*` and `/api/v1/events` endpoint requires** `Authorization: Bearer <token>`.
- Token source: `AUTONOMICS_HTTP_API_TOKEN` if non-empty, else `<state_dir>/gateway.token` (trimmed).
- Never print, echo, log, or persist the token.
- Bypass proxies for loopback (`NO_PROXY=127.0.0.1,localhost,::1` or `curl --noproxy '*'`).

Auto-injected non-sensitive environment variables in standard ACP sessions:
- `AUTONOMICS_API_BASE_URL` — daemon origin (e.g., `http://127.0.0.1:8765`).
- `AUTONOMICS_SESSION_ID` — current ACP session UUID.
- `AUTONOMICS_HARNESS_ID` — current harness UUID.
- `AUTONOMICS_WORKSPACE_ID` — current workspace UUID (set only when the session belongs to a workspace).

---

## Core Endpoints

### Health & Schema

| Method | Path | Status | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/health` | `200` | Unauthenticated liveness check (`{"status": "ok", "gateway": true}`). |
| `GET` | `/api/v1/gateway/status` | `200` | Authenticated daemon version, pid, and uptime metadata. |
| `GET` | `/api/v1/api-docs/openapi.json` | `200` | Authoritative OpenAPI 3.1 schema for all gateway routes. |

### Harnesses & Account Usage

| Method | Path | Status | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/v1/acp/harnesses` | `200` | List configured `HarnessConfig[]` (`id`, `name`, `preset`, `enabled`, `permission_mode`, `description`, `tags`, `attach_mcp`, `mcp_access`). |
| `POST` | `/api/v1/acp/harnesses/{id}/probe` | `200` | Probe harness liveness & capabilities (`ProbeResult`: `ok`, `latency_ms`, `agent_info`, `capabilities`, `error`). |
| `GET` | `/api/v1/acp/usage` | `200` | Read cached `AccountUsageState` across providers (rate-limit windows, quota status) without forcing a refresh. |
| `POST` | `/api/v1/acp/usage/refresh` | `200` | Optionally trigger an account usage refresh. |

### Sessions Lifecycle & Dialogue

| Method | Path | Status | Request Body / Notes |
| --- | --- | --- | --- |
| `POST` | `/api/v1/acp/complete` | `200` | One text turn with `{prompt, harness_id?}`. Uses the global default or sole enabled harness if unspecified. Returns `{text, harness_id, stop_reason}`. Treat `max_tokens` as truncated. No saved session, workspace context or gateway tools. |
| `GET` | `/api/v1/acp/sessions` | `200` | List `SessionSummary[]`. Optional query params: `include_archived` (`bool`, default `false`), `workspace_id` (filter to one workspace), `include_worktrees` (`bool`, default `false`; expands `workspace_id` to its parent and sibling/child Git worktrees), `status` (`stopped`\|`starting`\|`idle`\|`running`\|`waiting_permission`\|`error`), `exclude_session_id` (omit your own `AUTONOMICS_SESSION_ID`). |
| `POST` | `/api/v1/acp/sessions` | `201` | Create `SessionDetail`. Body: `CreateAcpSessionRequest` (`harness_id` UUID required unless `workspace_id` has `default_harness_id`). |
| `GET` | `/api/v1/acp/sessions/{id}` | `200` | Full `SessionDetail`: summary + `config_options`, `modes`, `models`, `available_commands`, `plan`, `usage`, `pending_permissions`, `queued_prompts`, `stderr`, `events`. |
| `GET` | `/api/v1/acp/sessions/{id}/events` | `200` | Lightweight `SessionEventsPage`: live status + `activity` + bounded tail of timeline `events` without scanning skills or dumping full transcripts. Query params: `after_seq` (`i64`, default `0`), `limit` (`1..=200`, default `50`), `kinds` (comma-separated, e.g. `user_prompt,assistant_message,tool_call,turn_end,error`), `max_payload_chars` (optional JSON truncation cap). |
| `PATCH` | `/api/v1/acp/sessions/{id}` | `200` | Update `title`, `permission_mode`, `attach_mcp`, `mcp_access`, `linked_skill_roots`, `standing_instructions`. |
| `DELETE` | `/api/v1/acp/sessions/{id}` | `204` | Permanently delete session and its transcript (avoid unless user explicitly asks). |
| `POST` | `/api/v1/acp/sessions/{id}/start` | `200` | Boot the harness process and return hydrated `SessionDetail` (populates `config_options`, `modes`, `models`, `capabilities`). |
| `POST` | `/api/v1/acp/sessions/{id}/stop` | `200` | Cleanly shut down the harness child process while keeping full history. Returns `SessionSummary`. |
| `POST` | `/api/v1/acp/sessions/{id}/prompt` | `202` | Submit prompt (`PromptRequest`: `text`, optional `attachments`, optional future `scheduled_at` unix ms). Returns `{"turn_id": "...", "queued": bool}`. Auto-starts stopped sessions. |
| `POST` | `/api/v1/acp/sessions/{id}/cancel` | `204` | Cancel the active turn without stopping the harness process. |
| `POST` | `/api/v1/acp/sessions/{id}/btw` | `200` | Synchronous side question (`{"question": "..."}`, max 16 KiB) answered from saved transcript with no tools and zero mutation to source session. Returns `{"answer": "..."}`. |
| `POST` | `/api/v1/acp/sessions/{id}/fork` | `200` | Fork into a new `SessionDetail` (`{"through_seq"?, "through_turn_id"?, "title"?}`). Omit both cursors to fork from latest finished turn. |
| `POST` | `/api/v1/acp/sessions/{id}/handoff` | `200` | Hand off to another harness (`{"harness_id": "<id|name|unique preset>", "through_seq"?, "through_turn_id"?}`). Without cursors: switches idle session in-place; with cursors: creates a new session on the target harness. |
| `GET` | `/api/v1/acp/sessions/{id}/rewind-checkpoint?seq=<n>` | `200` | Check whether workspace Git files can be restored for a `user_prompt` event `seq`. |
| `POST` | `/api/v1/acp/sessions/{id}/rewind` | `200` | Rewind transcript (`{"seq", "expected_last_seq"?, "restore_files"?}`). |

### Session Configuration, Queue & Permissions

| Method | Path | Status | Request Body / Notes |
| --- | --- | --- | --- |
| `PUT` | `/api/v1/acp/sessions/{id}/config` | `200` | Set ACP v1 config option (`{"config_id": "...", "value": "..."}`). Preferred for model/mode/reasoning when advertised in `config_options`. |
| `PUT` | `/api/v1/acp/sessions/{id}/model` | `200` | Legacy model setter (`{"model_id": "..."}`) when `models` is used instead of `config_options`. |
| `PUT` | `/api/v1/acp/sessions/{id}/mode` | `200` | Legacy mode setter (`{"mode_id": "..."}`) when `modes` is used instead of `config_options`. |
| `PATCH` | `/api/v1/acp/sessions/{id}/queue/{turn_id}` | `200` | Edit a queued prompt's text (`{"text": "..."}`). Returns updated `QueuedPrompt[]`. |
| `DELETE` | `/api/v1/acp/sessions/{id}/queue/{turn_id}` | `200` | Remove a queued prompt. Returns updated `QueuedPrompt[]`. |
| `PUT` | `/api/v1/acp/sessions/{id}/queue/reorder` | `200` | Reorder queued prompts (`{"ids": ["turn_id_1", ...]}`). |
| `POST` | `/api/v1/acp/sessions/{id}/queue/{turn_id}/steer` | `200` | Promote/steer a queued prompt ahead of normal FIFO order. |
| `POST` | `/api/v1/acp/sessions/{id}/permissions/{request_id}` | `204` | Deliver `PermissionDecision`. **Do not auto-approve dangerous tool permissions**; reserve tool approvals for the human user. |

### Workspaces, Worktrees & Outputs

| Method | Path | Status | Request Body / Notes |
| --- | --- | --- | --- |
| `GET` | `/api/v1/acp/workspaces` | `200` | List `WorkspaceView[]` (`?include_archived=false`). |
| `POST` | `/api/v1/acp/workspaces` | `201` | Create workspace (`CreateWorkspaceInput`: `name`, `kind`: `"managed"` or `"local"`, `root_path` for local, optional `mounts`, `default_harness_id`, `permission_mode`, `standing_instructions`, `wiki_entry_id`, `created_by_agent`). |
| `GET` | `/api/v1/acp/workspaces/{id}` | `200` | Read one `Workspace`. |
| `DELETE` | `/api/v1/acp/workspaces/{id}` | `204` | Delete workspace (`?delete_files=false&force=false&delete_branch=false`). Require user approval before destructive file/branch deletion. |
| `POST` | `/api/v1/acp/workspaces/{id}/worktrees` | `201` | Derive an isolated Git worktree workspace (`{"branch": "...", "base_branch"?, "reuse_branch"?: false, "name"?}`). |
| `GET` | `/api/v1/acp/workspaces/{id}/outputs` | `200` | List deliverables under a managed workspace's `outputs/`. |
| `GET` | `/api/v1/acp/workspaces/{id}/git` | `200` | Inspect Git branch/status summary for a workspace. |
| `GET` | `/api/v1/acp/workspaces/{id}/git/diff` | `200` | Inspect Git diff for a workspace (`?path=...&staged=false`). |
| `GET` | `/api/v1/acp/workspaces/{id}/files` | `200` | List workspace files (`?path=...&search=...`). |
| `GET` | `/api/v1/acp/workspaces/{id}/file?path=...` | `200` | Read a file inside the workspace sandbox. |

### Real-Time SSE Event Stream

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/v1/events` | `text/event-stream`. Optional `Last-Event-ID` header or `?last_event_id=<seq>` query param. Emits `event: acp` frames whose JSON data is tagged by `"kind"`. |

---

## Key Payload Schemas

### `CreateAcpSessionRequest` (`POST /api/v1/acp/sessions`)
```json
{
  "harness_id": "<enabled harness UUID>",
  "title": "Code review: auth middleware",
  "workspace_id": "<optional workspace UUID>",
  "cwd": "<optional host dir; omit when workspace_id is set>",
  "additional_dirs": [],
  "permission_mode": "auto_allow_workspace",
  "attach_mcp": null,
  "mcp_access": null,
  "created_by_agent": "acp:<AUTONOMICS_SESSION_ID>",
  "wiki_entry_id": null,
  "linked_skill_roots": [],
  "standing_instructions": "You are a delegated leaf worker. Do not spawn additional ACP sessions.",
  "auto_start": false
}
```
- `permission_mode`: `"ask"` | `"auto_allow_workspace"` | `"auto_allow_all"`. Always keep at or below the target harness's configured `permission_mode`.
- `mcp_access`: `"read_only"` | `"curate"` | `"full"`.

### `SessionStatus` Values
- `"stopped"` — process not running (persisted transcript intact).
- `"starting"` — harness process booting and running ACP `initialize` / `session/new`.
- `"idle"` — process alive, ready for prompts.
- `"running"` — actively executing a turn.
- `"waiting_permission"` — blocked on a pending permission or structured question in `pending_permissions`.
- `"error"` — session failed (`last_error` explains why).

### `SessionActivitySummary` (`summary.activity`, present on live sessions)
- `turn_started_at` / `last_activity_at` (unix ms)
- `plan_total`, `plan_completed`, `current_step`
- `last_tool_title`, `last_tool_kind`, `last_tool_status`
- `last_message_preview`
- `pending_question_count`, `pending_attention_title`

Note: `activity` is `null` for `stopped` sessions; inspect recent persisted actions via `GET /api/v1/acp/sessions/{id}/events` or `POST /api/v1/acp/sessions/{id}/btw`.

### `SessionEventsPage` (`GET /api/v1/acp/sessions/{id}/events`)
```json
{
  "session_id": "<uuid>",
  "workspace_id": "<uuid or omitted>",
  "status": "running",
  "live": true,
  "pending_permissions_count": 0,
  "activity": { "...": "SessionActivitySummary when live" },
  "total_matching_events": 12,
  "skipped_older_events": 0,
  "last_seq": 48,
  "events": [ { "seq": 45, "session_id": "...", "turn_id": "...", "kind": "tool_call", "payload": {}, "created_at": 0 } ]
}
```
Pass `after_seq=<last_seq>` on subsequent polls to read only new events.

### `StoredSessionEvent` (`detail.events[]` and `page.events[]`)
Each item has `{ "seq", "session_id", "turn_id", "kind", "payload", "created_at" }`.

Common `kind` values:
- `"user_prompt"` — `payload.text`
- `"assistant_message"` — `payload.text` (concatenate all matching `turn_id` in `seq` order for the full reply)
- `"thought"` — `payload.text` (reasoning/thinking chunks)
- `"tool_call"` — `payload.toolCallId`, `payload.title`, `payload.kind`, `payload.status` (`pending` | `in_progress` | `completed` | `failed`), `payload.rawInput`, `payload.rawOutput`, `payload.content`
- `"permission_request"` / `"permission_resolved"` — approval lifecycle
- `"turn_end"` — `payload.stop_reason` (`"end_turn"` | `"stop_sequence"` | `"max_tokens"` | `"cancelled"`)
- `"error"` — `payload.message`
- `"harness_switched"` — handoff boundary (`from_harness_id`, `to_harness_id`, `restored`)
- `"notice"` — host lifecycle notice (`payload.message`)

### `PermissionDecision` (`POST /api/v1/acp/sessions/{id}/permissions/{request_id}`)
- Cancel: `{"outcome": "cancelled"}`
- Answer structured question (`permission.question != null`): `{"outcome": "answered", "content": { ... }}`
- Select permission option (`permission.question == null`): `{"outcome": "selected", "option_id": "..."}` — **reserve for the human user**.

### Key `AcpGatewayEvent` Kinds on `GET /api/v1/events` (`event: acp`)
- `turn_finished`: `{ "kind": "turn_finished", "session_id", "turn_id", "stop_reason", "error" }`
- `permission_requested`: `{ "kind": "permission_requested", "session_id", "permission" }`
- `permission_resolved` / `question_resolved`
- `session_updated`: `{ "kind": "session_updated", "session": SessionSummary }`
- `tool_call` / `plan_updated` / `message_chunk` / `thought_chunk` / `stderr_line`

---

## Error Handling

- `400 Bad Request`: invalid field, disabled harness, mismatched `cwd` vs `workspace_id`, or invalid `scheduled_at`. Fix inputs and retry.
- `401 Unauthorized`: missing/stale bearer token. Re-read `AUTONOMICS_HTTP_API_TOKEN` or `<state_dir>/gateway.token` once; do **not** loop on `401`.
- `404 Not Found`: unknown harness/session/workspace/queued prompt ID (remember `POST /sessions` requires harness UUID, not display name).
- `409 Conflict`: session busy (e.g., in-place `handoff` while running, stale rewind cursor, or conflicting worktree branch). Re-read state before acting.
- `502 Bad Gateway` / `504 Gateway Timeout`: external harness process crashed, failed ACP handshake, or timed out. Inspect `detail.last_error` and `detail.stderr` before deciding whether to retry or report failure.

---
name: autonomics-orchestration
description: Orchestrate, schedule, and run multi-turn conversations or delegated agent tasks across external Autonomics ACP harnesses (e.g., Codex, Claude Code, Gemini, Pi, OpenCode) via the local daemon HTTP API (/api/v1/acp/*), and inspect peer agent sessions or activity in the same workspace or sibling Git worktrees. Use during planning and decision-making whenever a task benefits from cross-harness collaboration, checking what other agents in the same workspace are doing to coordinate or avoid conflicting edits, a second opinion or independent code/design review from another harness, specialized model capabilities, parallel fan-out across isolated Git worktrees or managed workspaces, multi-agent dialogue/debate, session forking, harness handoff, or non-disruptive side questions (btw). Do not use for simple single-step local reads or edits you can finish directly.
---

# Autonomics Cross-Harness Orchestration (ACP Daemon HTTP API)

Use Autonomics's local ACP daemon HTTP API (`/api/v1/acp/*`) to think, decide, and coordinate conversations or delegated agent tasks across enabled external harnesses. No MCP tools are required.

Read [references/api-contract.md](references/api-contract.md) for exact endpoints, request/response schemas, and event kinds, and [references/patterns.md](references/patterns.md) for reusable execution, dialogue, fan-out, and handoff scripts.

## 1. Thinking & Decision Gate

Before spawning or contacting another harness, decide whether cross-harness orchestration actually helps:

- **Execute locally (do not orchestrate)** when the task is a quick read, localized single-file edit, or straightforward question where coordination overhead exceeds doing the work directly.
- **Orchestrate across harnesses** when one or more of the following hold:
  1. **Independent second opinion / review / dialogue**: the user asks another harness (or an independent model) to review code, critique an architecture/manuscript, challenge assumptions, or hold a multi-turn technical debate.
  2. **Harness specialization**: another enabled harness (check `preset`, `description`, `tags`, and account quota via `/api/v1/acp/usage`) is better suited for the subtask.
  3. **Parallelism with isolation**: the work splits into 2+ independent streams that can run concurrently in separate Git worktrees or managed workspaces.
  4. **Stateful branching or handoff**: you need to fork from a finished checkpoint, hand a conversation over to another harness with budgeted transcript context, or ask a non-disruptive side question (`btw`) against an existing session.
  5. **Same-workspace peer awareness**: the user asks what other agents in the same workspace (or sibling worktrees) are doing or recently did, or you need to check for concurrent active agents before editing shared files.

### Choose the Right ACP Primitive

| Need | Primary Primitive | Notes |
| --- | --- | --- |
| Check other agents' status & recent activity in the same workspace | `GET /api/v1/acp/sessions?workspace_id=...&exclude_session_id=...&include_worktrees=true` → `GET /sessions/{id}/events` | Read-only peer awareness; inspect `summary.activity` first, then bounded `/events` (or `/btw`) instead of loading full transcripts. |
| Quick Q&A over a session's transcript without touching it | `POST /api/v1/acp/sessions/{id}/btw` | Synchronous (`200`), read-only, no tools, 120s timeout. |
| Delegate a subtask or hold a multi-turn conversation | `POST /sessions` → (`POST /start`) → `POST /prompt` → poll/SSE → `POST /stop` | Keep session alive across follow-up turns; stop when finished. |
| Cross-harness debate / peer review | Two sessions on distinct harnesses (or current session + peer harness session) | Relay concise structured prompts/critiques turn-by-turn; cap at 3–5 rounds. |
| Parallel code changes on a Git repo | `POST /workspaces/{id}/worktrees` per worker → parallel sessions | **Never** let two write-capable workers edit the same working directory concurrently. |
| Parallel research / analysis deliverables | `POST /workspaces` (`kind: "managed"`, read-only mounts) → inspect `/outputs` | Workers keep `inputs/` unchanged, scratch in `work/`, write deliverables in `outputs/`. |
| Move an idle session (or branch a checkpoint) to another harness | `POST /api/v1/acp/sessions/{id}/handoff` | Automatically packs up to 36K chars of transcript + 8K chars of tool evidence. |
| Explore an alternative path on the same harness | `POST /api/v1/acp/sessions/{id}/fork` | Native `session/fork` when supported, else portable transcript copy. |
| One-shot non-interactive CLI run (optional) | `autonomics run --harness <name> --json ...` | Fails fast if the harness requests interactive permission. |

## 2. Connection, Auth & Self-Identity

Resolve `{base}` in order:
1. User-specified base URL.
2. `AUTONOMICS_API_BASE_URL` (auto-injected into standard ACP sessions) or `AUTONOMICS_HTTP_API_ADDR` (prefix `http://` if bare `host:port`).
3. `<state_dir>/gateway.addr` (`AUTONOMICS_STATE_DIR`, defaulting to `~/.autonomics` on Linux/macOS or `%LOCALAPPDATA%\Autonomics` on Windows).
4. Default loopback `http://127.0.0.1:8765`.

**Authentication (required for all `/api/v1/acp/*` routes):**
- Unlike `/api/v1/wiki/*` and `/api/v1/bib/*`, `/api/v1/acp/*` and `/api/v1/events` **always** require `Authorization: Bearer <token>`.
- Read `<token>` from `AUTONOMICS_HTTP_API_TOKEN` if set, otherwise `<state_dir>/gateway.token` (trimmed).
- **Never** print, echo, log, commit, or write the token into files or worker prompts.
- Bypass HTTP proxies for loopback (`NO_PROXY=127.0.0.1,localhost,::1` or `curl --noproxy '*'`).

**Self-identity (auto-injected into standard ACP sessions):**
- `AUTONOMICS_SESSION_ID`: your own ACP session ID. **Never** cancel, stop, delete, rewind, or send prompts to your own session.
- `AUTONOMICS_HARNESS_ID`: your own harness ID. Compare against `GET /api/v1/acp/harnesses` when selecting a *different* harness for an independent perspective.
- `AUTONOMICS_WORKSPACE_ID`: your current workspace ID (when opened in a workspace), useful for querying sibling agents in the same workspace (`GET /api/v1/acp/sessions?workspace_id=$AUTONOMICS_WORKSPACE_ID&exclude_session_id=$AUTONOMICS_SESSION_ID&include_worktrees=true`), creating sibling worktrees (`POST /api/v1/acp/workspaces/{id}/worktrees`), or sharing context.

Verify connectivity first with `GET {base}/api/health` (`"gateway": true`). If the daemon is unreachable or returns `401`, report the address and error and stop — do not start, kill, or modify the daemon process unless explicitly asked.

## 3. Standard Orchestration Workflow

### Step 1 — Discover Harnesses, Quota & Workspaces
1. `GET /api/v1/acp/harnesses`: list configured harnesses and keep only `enabled: true`. Inspect `id`, `name`, `preset`, `description`, `tags`, `permission_mode`, `attach_mcp`, `mcp_access`.
   - Note: `POST /api/v1/acp/sessions` requires the exact harness `id` (UUID). `POST /sessions/{id}/handoff` accepts `id`, `name`, or unique `preset`.
   - If the user named a specific harness that is missing or disabled, report the available enabled harnesses instead of silently substituting another.
2. Optionally check `GET /api/v1/acp/usage` to avoid rate-limited or exhausted providers, and `POST /api/v1/acp/harnesses/{id}/probe` if a harness has not been verified recently.
3. `GET /api/v1/acp/workspaces`: inspect existing workspaces before creating new ones.

### Step 2 — Prepare Isolation (When Writing Files)
- **Read-only review / Q&A / dialogue**: reuse the existing `workspace_id` (or `cwd`) and explicitly constrain the worker to read-only analysis in its prompt and `standing_instructions`.
- **Concurrent code edits in a Git repo**: create one worktree per writer via `POST /api/v1/acp/workspaces/{parent_workspace_id}/worktrees` with a unique `branch` name.
- **Independent research / data analysis**: create a `managed` workspace via `POST /api/v1/acp/workspaces` (mounting shared inputs with `access: "read_only"`).

### Step 3 — Create & Configure Worker Session(s)
Call `POST /api/v1/acp/sessions` with:
- `harness_id`: target enabled harness UUID.
- `title`: clear, concise label describing the delegated role/task.
- `workspace_id` (preferred) or `cwd` (do not pass a `cwd` that conflicts with `workspace_id`).
- `created_by_agent`: `"acp:<AUTONOMICS_SESSION_ID>"` when `AUTONOMICS_SESSION_ID` is known (enables lineage tracing).
- `standing_instructions`: role, scope, output format, and **leaf-worker guardrail** (e.g., `"You are a delegated leaf worker. Stay within the requested scope and do not spawn additional ACP sessions."`).
- `permission_mode`: omit to inherit the harness/workspace default, or pass a **strictly less permissive** mode (`"ask"` or `"auto_allow_workspace"`). Never escalate above the harness's configured `permission_mode`.
- If you need to choose a specific model, mode, or reasoning level before prompting: call `POST /api/v1/acp/sessions/{id}/start`, inspect `config_options` / `modes` / `models`, then call `PUT .../config`, `PUT .../mode`, or `PUT .../model`.

### Step 4 — Dispatch, Monitor & Converse
1. Send a self-contained brief via `POST /api/v1/acp/sessions/{id}/prompt` (`{"text": "..."}`). It returns `202 Accepted` with `{"turn_id": "...", "queued": false|true}`.
   - Include: **Objective**, **Context & exact file/resource paths**, **Constraints** (read-only vs write, no nested spawning), **Deliverables & verification checks**.
2. Wait for completion using either:
   - **SSE stream**: `GET /api/v1/events` (`event: acp`), watching for `kind == "turn_finished"` matching `session_id` + `turn_id` and `kind == "permission_requested"`. Always confirm final transcript via `GET /api/v1/acp/sessions/{id}`.
   - **Bounded polling**: poll `GET /api/v1/acp/sessions/{id}` every 2–5 seconds up to a hard wall-clock budget (e.g., 180–600s depending on task size).
3. Determine turn outcome from `detail.events` filtered by `turn_id`:
   - Completed when an event has `kind == "turn_end"` (check `payload.stop_reason`: `"end_turn"` / `"stop_sequence"` / `"max_tokens"` / `"cancelled"`).
   - Failed when `kind == "error"` (`payload.message`) or `!detail.live || detail.status == "error"` before `turn_end`.
   - Extract assistant output by concatenating `payload.text` across all `kind == "assistant_message"` events for that `turn_id` in ascending `seq` order.
4. For **multi-turn dialogue / iterative refinement**, send follow-up prompts to the *same* `session_id` (preserving full native context) until convergence or the round cap is reached.
5. For **steering or aborting** an active run:
   - Queue a follow-up with `POST .../prompt` or promote a queued item with `POST .../queue/{turn_id}/steer`.
   - Interrupt a stuck or off-track turn with `POST .../cancel` (keeps the session alive for a corrective prompt).

### Step 5 — Verify, Synthesize & Clean Up
1. Inspect actual workspace files, `GET /api/v1/acp/workspaces/{id}/outputs`, or `GET /api/v1/acp/workspaces/{id}/git/diff` rather than trusting worker claims alone.
2. Stop finished ephemeral worker sessions with `POST /api/v1/acp/sessions/{id}/stop` so child harness processes exit cleanly (the transcript and history remain saved in Autonomics for inspection). Leave sessions open only if the user explicitly expects to continue chatting in them.
3. In your final response, summarize: which harness(es) and `session_id`(s) ran, key findings/decisions, verified artifacts/diffs, and any unresolved disagreements, permission blocks, or timeouts.

### Peer Awareness — Inspecting Other Agents in the Same Workspace (Read-Only)
When asked what other agents in the same workspace are doing, or when checking for concurrent work before touching shared files:
1. Query `GET /api/v1/acp/sessions?workspace_id=$AUTONOMICS_WORKSPACE_ID&exclude_session_id=$AUTONOMICS_SESSION_ID&include_worktrees=true` (omit `include_worktrees=true` if you only want exact workspace matches, or add `&status=running` to focus on active runs).
2. Inspect each peer's `status`, `live`, `workspace_id`, `harness_name`, `title`, `pending_permissions_count`, and live `activity` snapshot (`current_step`, `plan_completed`/`plan_total`, `last_tool_title`, `last_tool_kind`, `last_tool_status`, `last_message_preview`, `last_activity_at`).
3. For deeper detail — or for `stopped` peers whose `activity` is `null` — prefer the lightweight bounded timeline endpoint `GET /api/v1/acp/sessions/{id}/events?limit=20&kinds=user_prompt,assistant_message,tool_call,turn_end,error&max_payload_chars=1500` (pass `after_seq=<last_seq>` on subsequent polls), or ask a read-only question via `POST /api/v1/acp/sessions/{id}/btw`.
4. **Do not interfere with peer sessions you did not create**: never cancel, stop, prompt, rewind, or delete another user-owned session unless the user explicitly instructs you to. If another active agent is editing overlapping files in the same workspace, isolate your edits in a worktree or report the overlap to the user.

## 4. Safety & Governance Guardrails

- **No self-targeting**: never mutate, prompt, cancel, stop, rewind, or delete `$AUTONOMICS_SESSION_ID`.
- **Anti-recursion & budget limits**: mark delegated workers as leaf workers (`Do not spawn further ACP sessions`) unless the user explicitly authorizes nested orchestration. Cap parallel fan-out (default ≤ 4 concurrent workers), dialogue rounds (default ≤ 4 rounds), and per-turn timeouts.
- **Permission gate discipline**:
  - **Never** silently auto-approve dangerous shell/file/delete permission requests via `POST /api/v1/acp/sessions/{id}/permissions/{request_id}`.
  - When `detail.status == "waiting_permission"` or `detail.pending_permissions` is non-empty:
    - If `permission.question` is `null` (a tool/command permission prompt): **do not approve it yourself**. Report the `session_id`, `harness_name`, `request_id`, `title`, and `locations` to the user so they can review and approve/reject it in Autonomics, or cancel the turn if the worker requested an unintended action.
    - If `permission.question` is present (a structured agent question card): answer via `{"outcome": "answered", "content": ...}` only when the user's original instructions unambiguously supply the answer; otherwise escalate the question to the user.
- **No silent harness substitution**: if the requested harness is unavailable, disabled, or fails handshake, surface the exact error and list enabled alternatives.
- **Live OpenAPI fallback**: if any field name or status behavior differs from [references/api-contract.md](references/api-contract.md), inspect `GET {base}/api/v1/api-docs/openapi.json` as the authoritative contract.

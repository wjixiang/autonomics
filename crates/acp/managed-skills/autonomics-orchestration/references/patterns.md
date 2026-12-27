# Autonomics Orchestration — Cross-Harness Patterns & Playbooks

Use Python 3 standard library (`urllib.request`, `json`, `os`, `time`, `concurrent.futures`) rather than complex shell quoting so tokens stay in process memory, JSON payloads are valid, and loopback proxies are bypassed cleanly.

## Reusable Helper Bootstrap

Embed or adapt this minimal client helper when running orchestration scripts:

```python
import json, os, pathlib, time, urllib.error, urllib.request

def resolve_state_dir() -> pathlib.Path:
    if d := os.environ.get("AUTONOMICS_STATE_DIR", "").strip():
        return pathlib.Path(d).expanduser()
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA") or str(pathlib.Path.home())
        return pathlib.Path(local) / "Autonomics"
    return pathlib.Path.home() / ".autonomics"

def resolve_base_url() -> str:
    for key in ("AUTONOMICS_API_BASE_URL", "AUTONOMICS_HTTP_API_ADDR"):
        val = os.environ.get(key, "").strip()
        if val:
            return val if val.startswith(("http://", "https://")) else f"http://{val}"
    addr_file = resolve_state_dir() / "gateway.addr"
    if addr_file.is_file():
        val = addr_file.read_text(encoding="utf-8").strip()
        if val:
            return val if val.startswith(("http://", "https://")) else f"http://{val}"
    return "http://127.0.0.1:8765"

def resolve_token() -> str:
    if tok := os.environ.get("AUTONOMICS_HTTP_API_TOKEN", "").strip():
        return tok
    tok_file = resolve_state_dir() / "gateway.token"
    if tok_file.is_file():
        tok = tok_file.read_text(encoding="utf-8").strip()
        if tok:
            return tok
    raise RuntimeError("Missing gateway bearer token (AUTONOMICS_HTTP_API_TOKEN or <state_dir>/gateway.token)")

BASE = resolve_base_url().rstrip("/")
TOKEN = resolve_token()
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # bypass HTTP proxies for loopback

def api(method: str, path: str, body=None, timeout: int = 60):
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Authorization": f"Bearer {TOKEN}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{BASE}{path}", data=data, headers=headers, method=method)
    with OPENER.open(req, timeout=timeout) as resp:
        raw = resp.read()
        return json.loads(raw) if raw else None

def wait_turn(session_id: str, turn_id: str, timeout_s: int = 300, poll_s: float = 2.5):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        detail = api("GET", f"/api/v1/acp/sessions/{session_id}")
        events = [e for e in detail.get("events", []) if e.get("turn_id") == turn_id]
        text = "".join(
            e.get("payload", {}).get("text", "")
            for e in events
            if e.get("kind") == "assistant_message"
        )
        for e in events:
            if e.get("kind") == "turn_end":
                return {
                    "state": "completed",
                    "stop_reason": e.get("payload", {}).get("stop_reason"),
                    "text": text,
                    "detail": detail,
                }
            if e.get("kind") == "error":
                return {
                    "state": "error",
                    "error": e.get("payload", {}).get("message"),
                    "text": text,
                    "detail": detail,
                }
        pending = [
            p for p in detail.get("pending_permissions", [])
            if p.get("turn_id") in (None, turn_id)
        ]
        if pending or detail.get("status") == "waiting_permission":
            return {"state": "waiting_permission", "pending": pending, "text": text, "detail": detail}
        if not detail.get("live") or detail.get("status") == "error":
            return {
                "state": "stopped_or_error",
                "error": detail.get("last_error") or "session stopped before turn_end",
                "text": text,
                "detail": detail,
            }
        time.sleep(poll_s)
    api("POST", f"/api/v1/acp/sessions/{session_id}/cancel")
    return {"state": "timeout", "error": f"cancelled after {timeout_s}s"}
```

---

## Pattern 1: Single Delegated Task (with Optional Model Selection)

Use when delegating a focused task to a specific enabled harness:

1. Find the enabled harness UUID from `GET /api/v1/acp/harnesses`.
2. Create the session with `created_by_agent: f"acp:{os.environ.get('AUTONOMICS_SESSION_ID', 'unknown')}"` and leaf-worker `standing_instructions`.
3. Optional: if a specific model/mode is required, call `POST /api/v1/acp/sessions/{id}/start`, inspect `config_options` (look for `category == "model"` or `id == "model"`) or `models`, and apply `PUT .../config` or `PUT .../model`.
4. Submit prompt (`POST .../prompt`), call `wait_turn(session_id, turn_id)`.
5. If `state == "waiting_permission"`, **stop and escalate** the `session_id`, `request_id`, `title`, and `locations` to the user — do not auto-approve dangerous tool calls.
6. Verify outputs/files, then call `POST /api/v1/acp/sessions/{id}/stop` to release the child process.

---

## Pattern 2: Multi-Turn Cross-Harness Dialogue / Peer Review

Use when two harnesses should critique, debate, or iteratively refine a design, proof, manuscript, or patch:

1. Pick a peer harness distinct from `AUTONOMICS_HARNESS_ID` (e.g., Codex reviewing Claude Code's plan, or Gemini critiquing Codex's implementation).
2. Create a persistent peer session (`permission_mode: "ask"` or `"auto_allow_workspace"`, read-only instructions if reviewing).
3. Run a bounded dialogue loop (`max_rounds = 3` or `4`):
   - **Round 1**: Send the artifact/proposal + explicit review rubric (correctness, edge cases, risks, concrete counter-proposals).
   - **Round k (k ≥ 2)**: Evaluate the peer's critique locally; test or verify claims against the real files/code; send back a focused response stating what you accepted, what you modified, and any remaining point of disagreement.
   - **Stop early** once both sides converge or no new substantive issues remain.
4. Call `POST /api/v1/acp/sessions/{peer_id}/stop` when finished.
5. Present the synthesized decision, noting both converged points and any open trade-offs for the user.

---

## Pattern 3: Parallel Fan-Out with Isolated Worktrees / Workspaces

Use when splitting a task into 2–4 independent workstreams:

### 3A. Concurrent Code Changes (Git Worktrees)
1. Identify the Git workspace (`AUTONOMICS_WORKSPACE_ID` or `GET /api/v1/acp/workspaces`).
2. For each independent subtask `i`, create a dedicated worktree:
   ```json
   POST /api/v1/acp/workspaces/{parent_workspace_id}/worktrees
   {
     "branch": "agent/subtask-a",
     "base_branch": null,
     "reuse_branch": false,
     "name": "Subtask A"
   }
   ```
3. Create one ACP session per worktree (`workspace_id: wt["id"]`) on the chosen harness(es).
4. Submit prompts to all sessions first (each `POST .../prompt` returns `202` immediately), then monitor all `(session_id, turn_id)` pairs concurrently (e.g., `ThreadPoolExecutor` or a single polling loop).
5. Inspect each worktree's `GET /api/v1/acp/workspaces/{wt_id}/git/diff` and run tests before merging or cherry-picking changes back.
6. Stop all finished worker sessions (`POST .../stop`). Do not delete worktrees with uncommitted changes unless the user authorizes cleanup.

### 3B. Concurrent Research / Analysis (Managed Workspaces)
1. For each parallel analysis stream, create a managed workspace:
   ```json
   POST /api/v1/acp/workspaces
   {
     "name": "Analysis Stream A",
     "kind": "managed",
     "mounts": [
       { "path": "/abs/path/to/dataset", "alias": "dataset", "access": "read_only" }
     ],
     "standing_instructions": "Leaf worker: keep inputs/ read-only, put scratch in work/, and write final deliverables to outputs/. Do not spawn additional ACP sessions."
   }
   ```
2. Dispatch sessions in parallel, wait for completion, inspect `GET /api/v1/acp/workspaces/{ws_id}/outputs`, verify actual output files, and stop worker sessions.

---

## Pattern 4: Handoff, Fork, and Side Question (`btw`)

- **Ask a side question on a running or finished session without interrupting it**:
  ```json
  POST /api/v1/acp/sessions/{id}/btw
  { "question": "Which files did you modify and what test command passed?" }
  ```
- **Branch a finished checkpoint onto a different harness** (leaves original session untouched):
  ```json
  POST /api/v1/acp/sessions/{id}/handoff
  { "harness_id": "codex", "through_turn_id": "<finished turn_id>" }
  ```
- **Switch an idle worker session in-place to another harness**:
  ```json
  POST /api/v1/acp/sessions/{id}/handoff
  { "harness_id": "claude-code" }
  ```
  Then send the next prompt via `POST /api/v1/acp/sessions/{id}/prompt`; Autonomics automatically prepends the budgeted prior transcript and tool evidence.
- **Fork a session on the same harness to try an alternative hypothesis**:
  ```json
  POST /api/v1/acp/sessions/{id}/fork
  { "through_turn_id": "<finished turn_id>", "title": "Alternative approach B" }
  ```

---

## Pattern 5: Peer Awareness — Inspecting Other Agents in the Same Workspace

Use when checking what other agents in the same workspace (or sibling Git worktrees) are currently doing or recently finished, without interrupting them or loading full transcripts:

```python
import os, urllib.parse

ws_id = os.environ.get("AUTONOMICS_WORKSPACE_ID", "").strip()
my_sid = os.environ.get("AUTONOMICS_SESSION_ID", "").strip()
if not ws_id:
    raise RuntimeError("AUTONOMICS_WORKSPACE_ID is unset; pass a workspace_id explicitly")

qs = urllib.parse.urlencode({
    "workspace_id": ws_id,
    "include_worktrees": "true",
    **({"exclude_session_id": my_sid} if my_sid else {}),
})
peers = api("GET", f"/api/v1/acp/sessions?{qs}")

for peer in peers:
    act = peer.get("activity") or {}
    print(
        f"{peer['id']} [{peer['status']}] ({peer['harness_name']}) "
        f"ws={peer.get('workspace_id')} title={peer['title']!r} "
        f"step={act.get('current_step')!r} last_tool={act.get('last_tool_title')!r}"
    )
    # Inspect compact recent timeline for active or recently stopped peers:
    ev_qs = urllib.parse.urlencode({
        "limit": 15,
        "kinds": "user_prompt,assistant_message,tool_call,turn_end,error",
        "max_payload_chars": 1500,
    })
    page = api("GET", f"/api/v1/acp/sessions/{peer['id']}/events?{ev_qs}")
    print(f"  last_seq={page['last_seq']} recent_events={len(page['events'])}/{page['total_matching_events']}")
```

Tips:
- For incremental monitoring of a specific peer, store `page["last_seq"]` and pass `after_seq=<last_seq>` on the next poll (or subscribe to `GET /api/v1/events` and filter `event: acp` frames by `session_id`).
- If you want a natural-language summary of what a peer discovered or modified without scanning raw tool events, call `POST /api/v1/acp/sessions/{peer_id}/btw`.

---

## Pattern 6: Recovery & Headless CLI Fallback

- **Worker stalled or going off-track**: call `POST /api/v1/acp/sessions/{id}/cancel` to abort only the active turn, inspect the partial transcript, and either send a corrective follow-up prompt or `POST .../stop`.
- **Rewinding a bad turn on a worker**: check `GET /api/v1/acp/sessions/{id}/rewind-checkpoint?seq=<user_prompt_seq>`, then `POST /api/v1/acp/sessions/{id}/rewind` with `expected_last_seq` (and `restore_files: true` only when `can_restore_files == true`).
- **One-shot headless CLI alternative** (creates a fresh session, runs one turn, stops the session; fails immediately if interactive permission is requested):
  ```bash
  autonomics run --harness "<enabled harness name or id>" \
    --workspace "<optional workspace_id>" \
    --timeout 300 --json -o /tmp/worker-last-message.md \
    "Your self-contained task prompt"
  ```

# Autonomics browser troubleshooting

Errors arrive as `<code>: <message>` on stderr, followed by `next:` lines. The same text is available as `autonomics browser guide --topic troubleshooting`.

| Code | Meaning | What to do |
| --- | --- | --- |
| `bridge_unavailable` (exit 3) | No descriptor, the desktop app that wrote it has exited, or the saved credential was rejected | Ask the user to open the Autonomics desktop app, then retry |
| `bridge_transport` (exit 1) | The bridge answered outside the protocol | Report it; this is a bug |
| `browser_not_shared` | No grant for this tab or action (e.g. tab not shared, `mayCreate` off, or closing a user-owned tab) | Ask the user to share a tab or grant permission. Do not try to bypass this |
| `browser_share_revoked` | Access was revoked while a command was queued or running | Stop browser actions and inform the user |
| `browser_no_tab` | A grant exists but no live web page tab is available | Run `tab create` (if permitted) or ask the user to open a page |
| `browser_target_ambiguous` | Multiple tabs are shared and `--page` was omitted | Run `tab list`, then pass `--page <id>` |
| `browser_tab_not_found` | `--page` names a tab that is not shared with this agent | Run `tab list` |
| `browser_stale_ref` | Element reference is from an earlier snapshot or navigation | Run `snapshot` to obtain fresh references |
| `browser_element_not_interactable` | Element is hidden, disabled, read-only, occluded by another element, or wrong type | Run `snapshot` and pick an enabled, unobstructed element |
| `browser_page_loading` | The main document is still loading, or `wait` timed out | Wait for load (`wait --load load`) or increase `--timeout` |
| `browser_dialog_open` | A JavaScript `alert`, `confirm`, or `prompt` is blocking the page | Run `dialog accept` (with `--text` for prompts) or `dialog dismiss` |
| `browser_user_busy` | The user is actively typing in this tab | Wait briefly and retry, or switch to another shared tab |
| `browser_url_mismatch` | `--expect-url` is not contained in the page URL | Read the page again; it is not the page you expected |
| `browser_busy` | Too many commands are queued for this tab, or DevTools is occupying the debugger | Wait for earlier actions to finish or close DevTools, then retry |
| `invalid_argument` (exit 2) | Unknown command or invalid argument | Run `autonomics browser guide --topic commands` |

## The user is watching

The tab is the user's own browser tab. Prefer `read` and `snapshot` over actions, and confirm before anything that submits, deletes, pays or sends.

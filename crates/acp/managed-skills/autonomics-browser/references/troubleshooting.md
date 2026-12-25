# Autonomics browser troubleshooting

Errors arrive as `<code>: <message>` on stderr, followed by `next:` lines. The same text is available as `autonomics browser guide --topic troubleshooting`.

| Code | Meaning | What to do |
| --- | --- | --- |
| `bridge_unavailable` (exit 3) | No descriptor, the desktop app that wrote it has exited, or the saved credential was rejected | Ask the user to open the Autonomics desktop app, then retry |
| `bridge_transport` (exit 1) | The bridge answered outside the protocol | Report it; this is a bug |
| `browser_not_shared` | No tab is shared with this agent | Ask the user to share a tab from the browser tab menu. Do not try to bypass this |
| `browser_no_tab` | A tab is shared but it is closed, or it is not showing a web page | Ask the user to open a page in it |
| `browser_tab_not_found` | `--page` names a tab that is not shared with this agent | Run `tab list` |
| `browser_page_loading` | The main document is still loading | Retry once it finishes |
| `browser_url_mismatch` | `--expect-url` is not contained in the page URL | Read the page again; it is not the page you expected |
| `browser_busy` | Another action is running on this tab | Retry shortly |
| `invalid_argument` (exit 2) | Unknown command or argument | Run `autonomics browser guide --topic commands` |

## The user is watching

The tab is the user's own browser tab. Prefer `read` and `snapshot` over actions, and confirm before anything that submits, deletes, pays or sends.

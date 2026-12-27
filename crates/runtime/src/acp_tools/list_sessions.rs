use std::sync::Arc;

use async_trait::async_trait;
use research_tools::ToolResult;
use research_tools::tool;
use research_tools::tools::{ToolError, ToolFunction};
use serde_json::json;

const DEFAULT_LIMIT: usize = 20;
const MAX_LIMIT: usize = 100;

#[tool(
    name = "acp_list_sessions",
    description = "List persisted and live external ACP sessions (optionally scoped to a workspace \
                   and its Git worktree family) so you can inspect peer agent activity, reuse an \
                   existing warm session, or check which sessions are running or waiting for permission."
)]
pub(super) struct AcpListSessionsInput {
    /// Optional workspace UUID filter.
    #[serde(default)]
    workspace_id: Option<String>,
    /// When `workspace_id` is set, also include sessions in parent/sibling/child Git worktrees.
    #[serde(default)]
    include_worktrees: Option<bool>,
    /// Optional session ID to exclude (for example, your own session ID).
    #[serde(default)]
    exclude_session_id: Option<String>,
    /// Optional harness ID or display name filter.
    #[serde(default)]
    harness: Option<String>,
    /// Optional status filter: stopped, starting, idle, running, waiting_permission, error.
    #[serde(default)]
    status: Option<String>,
    /// Optional Wiki entry UUID filter.
    #[serde(default)]
    wiki_entry_id: Option<String>,
    /// When true, return only sessions created by this built-in agent.
    #[serde(default)]
    only_mine: Option<bool>,
    /// Include archived sessions (default: false).
    #[serde(default)]
    include_archived: Option<bool>,
    /// Maximum number of sessions to return (default: 20, max: 100).
    #[serde(default)]
    limit: Option<usize>,
}

pub(super) struct AcpListSessionsTool {
    pub(super) acp: Arc<acp::AcpManager>,
    pub(super) caller_path: String,
}

#[async_trait]
impl ToolFunction for AcpListSessionsTool {
    type Input = AcpListSessionsInput;

    async fn run(&self, input: AcpListSessionsInput) -> Result<ToolResult, ToolError> {
        let status_filter = match input
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) => match acp::SessionStatus::try_parse(raw) {
                Some(parsed) => Some(parsed),
                None => {
                    return Ok(ToolResult::error(format!(
                        "Invalid status `{raw}`: expected one of stopped, starting, idle, running, waiting_permission, error"
                    )));
                }
            },
            None => None,
        };
        let filter = acp::SessionListFilter {
            include_archived: input.include_archived.unwrap_or(false),
            workspace_id: input.workspace_id,
            include_worktrees: input.include_worktrees.unwrap_or(false),
            status: status_filter,
            exclude_session_id: input.exclude_session_id,
        };
        let sessions = match self.acp.list_sessions_with_filter(&filter).await {
            Ok(list) => list,
            Err(err) => {
                return Ok(ToolResult::error(format!(
                    "Failed to list ACP sessions: {err}"
                )));
            }
        };
        let harness_filter = input
            .harness
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let wiki_filter = input
            .wiki_entry_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let only_mine = input.only_mine.unwrap_or(false);
        let limit = input.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);

        let matched: Vec<_> = sessions
            .into_iter()
            .filter(|s| {
                if let Some(hf) = harness_filter
                    && s.harness_id != hf
                    && !s.harness_name.eq_ignore_ascii_case(hf)
                {
                    return false;
                }
                if let Some(wf) = wiki_filter
                    && s.wiki_entry_id.as_deref() != Some(wf)
                {
                    return false;
                }
                if only_mine && s.created_by_agent.as_deref() != Some(self.caller_path.as_str()) {
                    return false;
                }
                true
            })
            .collect();

        let total_matched = matched.len();
        let truncated = total_matched > limit;
        let items: Vec<_> = matched.into_iter().take(limit).collect();

        Ok(ToolResult::success_json(json!({
            "total_matched": total_matched,
            "truncated": truncated,
            "sessions": items,
        })))
    }
}

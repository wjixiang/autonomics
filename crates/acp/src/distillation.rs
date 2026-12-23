//! Idle-triggered Wiki experience distillation helpers: configuration, prompt
//! synthesis, result parsing, and non-blocking permission policy for forked
//! distillation sessions.

use serde::Deserialize;

use crate::types::{DistillationStatus, DistilledWikiEntry, PendingPermission, PermissionDecision};

/// Live configuration governing automatic idle-triggered Wiki experience
/// distillation (synced from `wiki.distillation` in `autonomics-config`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DistillationConfig {
    pub enabled: bool,
    pub idle_threshold_secs: u64,
    pub min_turns_since_last: u64,
    pub cooldown_secs: u64,
    pub max_concurrent: u64,
    pub default_tags: Vec<String>,
    pub prompt_template: String,
}

impl Default for DistillationConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            idle_threshold_secs: 600,
            min_turns_since_last: 1,
            cooldown_secs: 300,
            max_concurrent: 1,
            default_tags: vec!["experience".to_string(), "distilled".to_string()],
            prompt_template: String::new(),
        }
    }
}

/// Parsed outcome of a distillation fork's assistant response combined with
/// MCP-observed Wiki mutations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedDistillationResult {
    pub status: DistillationStatus,
    pub summary: Option<String>,
    pub entries: Vec<DistilledWikiEntry>,
}

/// Build the instruction prompt sent to a forked distillation session.
pub fn build_distillation_prompt(
    source_title: &str,
    workspace_name: Option<&str>,
    previous_distilled_seq: i64,
    tags: &[String],
    custom_template: &str,
) -> String {
    let tags_display = if tags.is_empty() {
        "experience, distilled".to_string()
    } else {
        tags.join(", ")
    };
    let scope_note = if previous_distilled_seq > 0 {
        "Focus primarily on the new turns completed since the previous distillation, while using earlier turns only as supporting context."
    } else {
        "Review the conversation so far."
    };
    let workspace_line = workspace_name
        .filter(|name| !name.trim().is_empty())
        .map(|name| format!("- Workspace: `{name}`\n"))
        .unwrap_or_default();

    let mut prompt = format!(
        "You are running in an isolated forked session to distill reusable experience and knowledge into the Autonomics Wiki.\n\
         - Source session: `{source_title}`\n\
         {workspace_line}\
         - Scope: {scope_note}\n\
         - Default Wiki tags for new or updated experience entries: `{tags_display}`\n\n\
         Instructions:\n\
         1. Identify durable, reusable knowledge worth preserving in the Wiki: root causes and verified fixes, architectural or algorithmic insights, experimental/analytical findings, pitfalls and workarounds, reusable workflows, or verified commands/configurations. Ignore trivial chit-chat, transient progress updates, or unverified guesses.\n\
         2. Do NOT modify any workspace source files. Only read context if needed and write to the Wiki.\n\
         3. Before writing, search the existing Wiki (`wiki_search`, or `GET /api/v1/wiki/search` if MCP is unavailable) for related entries so you avoid duplicates.\n\
         4. If a relevant Wiki entry already exists, read it first (`wiki_get`) and incrementally update/append the new experience (`wiki_edit`, `wiki_patch`, or `wiki_write_cell`), preserving existing content. Otherwise create a concise, well-structured Wiki entry (`wiki_create`) tagged with [{tags_display}].\n\
         5. If the conversation contains no reusable experience worth saving, skip writing to the Wiki.\n\
         6. End your final response with a fenced JSON block in this exact format:\n\
         ```wiki-distillation-result\n\
         {{\"status\":\"completed\",\"summary\":\"One-sentence summary of what was distilled\",\"entries\":[{{\"id\":\"<wiki-entry-uuid>\",\"title\":\"<Entry Title>\",\"action\":\"created\"}}]}}\n\
         ```\n\
         Use `\"action\":\"updated\"` for updated entries, or `\"status\":\"skipped\"` with `\"entries\":[]` if nothing needed distilling."
    );

    let extra = custom_template.trim();
    if !extra.is_empty() {
        prompt.push_str("\n\nAdditional user instructions:\n");
        prompt.push_str(extra);
    }
    prompt
}

#[derive(Debug, Deserialize)]
struct RawDistillationFooter {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    entries: Vec<RawDistilledEntry>,
}

#[derive(Debug, Deserialize)]
struct RawDistilledEntry {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    action: Option<String>,
}

fn extract_footer_json(text: &str) -> Option<RawDistillationFooter> {
    // Prefer the last ```wiki-distillation-result ... ``` block.
    let marker = "```wiki-distillation-result";
    if let Some(start) = text.rfind(marker) {
        let rest = &text[start + marker.len()..];
        let body = rest.split("```").next().unwrap_or(rest).trim();
        if let Ok(parsed) = serde_json::from_str::<RawDistillationFooter>(body) {
            return Some(parsed);
        }
    }
    // Fallback: scan the last fenced ```json block containing `"entries"` or `"status"`.
    for block in text.rsplit("```json").skip(1) {
        let body = block.split("```").next().unwrap_or(block).trim();
        if (body.contains("\"entries\"") || body.contains("\"status\""))
            && let Ok(parsed) = serde_json::from_str::<RawDistillationFooter>(body)
        {
            return Some(parsed);
        }
    }
    None
}

fn compact_summary(text: &str, max_chars: usize) -> Option<String> {
    let cleaned = text
        .split("```wiki-distillation-result")
        .next()
        .unwrap_or(text)
        .trim();
    if cleaned.is_empty() {
        return None;
    }
    let single_line = cleaned
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if single_line.is_empty() {
        return None;
    }
    if single_line.chars().count() <= max_chars {
        Some(single_line)
    } else {
        let truncated: String = single_line
            .chars()
            .take(max_chars.saturating_sub(1))
            .collect();
        Some(format!("{truncated}…"))
    }
}

/// Merge MCP-observed Wiki writes with the structured footer in the assistant
/// response to produce the final distillation outcome.
pub fn parse_distillation_result(
    assistant_text: &str,
    observed_writes: &[DistilledWikiEntry],
) -> ParsedDistillationResult {
    let footer = extract_footer_json(assistant_text);

    // Start with MCP-observed writes (authoritative IDs & titles).
    let mut entries: Vec<DistilledWikiEntry> = Vec::new();
    for item in observed_writes {
        if item.id.trim().is_empty() && item.title.trim().is_empty() {
            continue;
        }
        if let Some(existing) = entries
            .iter_mut()
            .find(|e| !item.id.is_empty() && e.id == item.id)
        {
            if !item.title.trim().is_empty() {
                existing.title = item.title.clone();
            }
            if existing.action != "created" && item.action == "created" {
                existing.action = "created".to_string();
            }
        } else {
            entries.push(item.clone());
        }
    }

    // Merge any entries reported in the footer (e.g. written via Daemon HTTP API).
    if let Some(ref raw) = footer {
        for item in &raw.entries {
            let id = item.id.trim().to_string();
            let title = item.title.trim().to_string();
            if id.is_empty() && title.is_empty() {
                continue;
            }
            let action = match item.action.as_deref().map(str::trim) {
                Some("created") => "created",
                Some("updated") => "updated",
                _ => "updated",
            }
            .to_string();
            let duplicate = entries.iter().any(|existing| {
                (!id.is_empty() && existing.id == id)
                    || (!title.is_empty()
                        && existing.title.eq_ignore_ascii_case(&title)
                        && (id.is_empty() || existing.id.is_empty()))
            });
            if !duplicate {
                entries.push(DistilledWikiEntry { id, title, action });
            }
        }
    }

    let summary = footer
        .as_ref()
        .and_then(|f| f.summary.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| compact_summary(assistant_text, 240));

    let explicit_status = footer
        .as_ref()
        .and_then(|f| f.status.as_deref())
        .map(|s| s.trim().to_ascii_lowercase());

    let status = if !entries.is_empty() {
        DistillationStatus::Completed
    } else if explicit_status.as_deref() == Some("completed") {
        DistillationStatus::Completed
    } else {
        DistillationStatus::Skipped
    };

    ParsedDistillationResult {
        status,
        summary,
        entries,
    }
}

/// Deterministic, non-blocking permission policy for background Wiki
/// experience distillation forks.
///
/// Allows read-only inspection and reversible Wiki curation calls (MCP `wiki_*`
/// or loopback `/api/v1/wiki`), while denying destructive Wiki operations and
/// workspace file mutations so a background fork can never hang waiting for
/// human approval or alter user source files.
pub fn evaluate_distillation_permission(permission: &PendingPermission) -> PermissionDecision {
    let pick_allow = || {
        permission
            .options
            .iter()
            .find(|opt| opt.kind == "allow_once")
            .or_else(|| {
                permission
                    .options
                    .iter()
                    .find(|opt| opt.kind == "allow_always")
            })
            .map(|opt| PermissionDecision::Selected {
                option_id: opt.option_id.clone(),
            })
            .unwrap_or(PermissionDecision::Cancelled)
    };

    let title_lower = permission.title.to_ascii_lowercase();
    let input_lower = permission
        .raw_input
        .as_ref()
        .map(|v| v.to_string().to_ascii_lowercase())
        .unwrap_or_default();
    let combined = format!("{title_lower} {input_lower}");

    // Always deny destructive Wiki operations.
    if combined.contains("wiki_purge")
        || combined.contains("wiki_detach")
        || combined.contains("wiki_delete")
        || combined.contains("/purge")
    {
        return PermissionDecision::Cancelled;
    }

    let kind = permission.kind.as_deref().unwrap_or("other");
    match kind {
        "read" | "search" | "think" => pick_allow(),
        "edit" | "delete" | "move" => PermissionDecision::Cancelled,
        "execute" => {
            // Allow loopback Wiki HTTP API curl calls only (no arbitrary shell writes).
            let is_wiki_http = combined.contains("/api/v1/wiki")
                || combined.contains("/api/health")
                || combined.contains("autonomics_api_base_url");
            let looks_destructive = combined.contains("rm ")
                || combined.contains("git push")
                || combined.contains("git reset")
                || combined.contains("delete");
            if is_wiki_http && !looks_destructive {
                pick_allow()
            } else {
                PermissionDecision::Cancelled
            }
        }
        // MCP calls frequently arrive with kind = "other" or "fetch" and empty filesystem locations.
        _ => {
            let is_wiki_mcp = combined.contains("wiki_")
                || combined.contains("autonomics-research")
                || combined.contains("autonomics_research");
            if is_wiki_mcp || permission.locations.is_empty() {
                pick_allow()
            } else {
                PermissionDecision::Cancelled
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{PermissionOption, ToolCallLocation};
    use serde_json::json;

    fn allow_options() -> Vec<PermissionOption> {
        vec![
            PermissionOption {
                option_id: "allow-once".into(),
                name: "Allow once".into(),
                kind: "allow_once".into(),
            },
            PermissionOption {
                option_id: "reject-once".into(),
                name: "Reject".into(),
                kind: "reject_once".into(),
            },
        ]
    }

    #[test]
    fn prompt_includes_tags_scope_and_custom_instructions() {
        let prompt = build_distillation_prompt(
            "RNA-seq pipeline debug",
            Some("Genomics"),
            42,
            &["experience".into(), "bio".into()],
            "Focus on Snakemake pitfalls.",
        );
        assert!(prompt.contains("RNA-seq pipeline debug"));
        assert!(prompt.contains("Genomics"));
        assert!(prompt.contains("since the previous distillation"));
        assert!(prompt.contains("experience, bio"));
        assert!(prompt.contains("Focus on Snakemake pitfalls."));
        assert!(prompt.contains("```wiki-distillation-result"));
    }

    #[test]
    fn parses_footer_and_merges_observed_mcp_writes() {
        let text = "Updated the entry.\n```wiki-distillation-result\n{\"status\":\"completed\",\"summary\":\"Captured Turso WAL lock fix\",\"entries\":[{\"id\":\"entry-1\",\"title\":\"Turso WAL\",\"action\":\"updated\"},{\"id\":\"entry-2\",\"title\":\"New Guide\",\"action\":\"created\"}]}\n```";
        let observed = vec![DistilledWikiEntry {
            id: "entry-1".into(),
            title: "Turso WAL Locking".into(),
            action: "updated".into(),
        }];
        let parsed = parse_distillation_result(text, &observed);
        assert_eq!(parsed.status, DistillationStatus::Completed);
        assert_eq!(
            parsed.summary.as_deref(),
            Some("Captured Turso WAL lock fix")
        );
        assert_eq!(parsed.entries.len(), 2);
        assert_eq!(parsed.entries[0].title, "Turso WAL Locking");
        assert_eq!(parsed.entries[1].id, "entry-2");
    }

    #[test]
    fn parses_skipped_distillation_when_no_writes() {
        let text = "Nothing reusable.\n```wiki-distillation-result\n{\"status\":\"skipped\",\"summary\":\"Only small talk\",\"entries\":[]}\n```";
        let parsed = parse_distillation_result(text, &[]);
        assert_eq!(parsed.status, DistillationStatus::Skipped);
        assert_eq!(parsed.summary.as_deref(), Some("Only small talk"));
        assert!(parsed.entries.is_empty());
    }

    #[test]
    fn distillation_permission_policy_allows_wiki_and_blocks_workspace_edits() {
        let make_perm = |title: &str, kind: &str, locations: Vec<ToolCallLocation>, raw_input| {
            PendingPermission {
                request_id: "r1".into(),
                session_id: "s1".into(),
                turn_id: Some("t1".into()),
                tool_call_id: None,
                title: title.into(),
                kind: Some(kind.into()),
                locations,
                raw_input,
                options: allow_options(),
                question: None,
                question_source: None,
                created_at: 0,
            }
        };

        let wiki_create = make_perm("wiki_create", "other", vec![], None);
        assert!(matches!(
            evaluate_distillation_permission(&wiki_create),
            PermissionDecision::Selected { .. }
        ));

        let wiki_purge = make_perm("wiki_purge", "other", vec![], None);
        assert_eq!(
            evaluate_distillation_permission(&wiki_purge),
            PermissionDecision::Cancelled
        );

        let file_edit = make_perm(
            "Edit src/main.rs",
            "edit",
            vec![ToolCallLocation {
                path: "/tmp/ws/src/main.rs".into(),
                line: Some(10),
            }],
            None,
        );
        assert_eq!(
            evaluate_distillation_permission(&file_edit),
            PermissionDecision::Cancelled
        );

        let wiki_curl = make_perm(
            "curl wiki",
            "execute",
            vec![],
            Some(json!({"command": "curl -s http://127.0.0.1:8765/api/v1/wiki/search?q=test"})),
        );
        assert!(matches!(
            evaluate_distillation_permission(&wiki_curl),
            PermissionDecision::Selected { .. }
        ));

        let arbitrary_sh = make_perm(
            "Run shell",
            "execute",
            vec![],
            Some(json!({"command": "rm -rf /tmp/something"})),
        );
        assert_eq!(
            evaluate_distillation_permission(&arbitrary_sh),
            PermissionDecision::Cancelled
        );
    }
}

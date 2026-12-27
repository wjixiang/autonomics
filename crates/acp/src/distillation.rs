//! Idle-triggered Wiki experience distillation helpers: configuration, prompt
//! synthesis, result parsing, and non-blocking permission policy for forked
//! distillation sessions.

use serde::Deserialize;

use crate::protocol::PermissionWireWrite;
use crate::types::{
    ConfigOption, DistillationStatus, DistilledWikiEntry, PendingPermission, PermissionDecision,
    SessionModelsState, SessionModesState,
};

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
            enabled: true,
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
        concat!(
            "You are running in an isolated forked session to distill reusable experience and knowledge into the Autonomics Wiki.\n",
            "- Source session: `{source_title}`\n",
            "{workspace_line}",
            "- Scope: {scope_note}\n",
            "- Default Wiki tags for new or updated experience entries: `{tags_display}`\n\n",
            "Instructions:\n",
            "1. Identify durable, reusable knowledge worth preserving in the Wiki: root causes and verified fixes, architectural or algorithmic insights, experimental/analytical findings, pitfalls and workarounds, reusable workflows, or verified commands/configurations. Ignore trivial chit-chat, transient progress updates, or unverified guesses.\n",
            "2. Do NOT modify any workspace source files. Only read context if needed and write to the Wiki.\n",
            "3. Enforce clear, single-entity entry boundaries:\n",
            "   - Each Wiki entry should correspond to ONE well-defined entity (such as a specific tool, library, module, concept, mechanism, dataset, protocol, or recurring error class) rather than a session summary or a catch-all note.\n",
            "   - Keep entry titles short, concise, and canonical, naming the entity itself (e.g. `Turso WAL Locking` or `Snakemake Conda Prefix`). Avoid overly long, sentence-like, or compound titles (e.g. `Debugging A, B, and C in Session X`) and avoid overly broad umbrella entries (e.g. `Project Notes`, `Backend Architecture`, `Debugging Experience`).\n",
            "   - If the conversation contains substantial knowledge spanning multiple distinct entities or topics, split and distribute it across separate, focused entries—linking related entries with `[[Entry Title]]` wikilinks—instead of packing everything into one monolithic entry.\n",
            "4. Prioritize reusing and updating existing entries:\n",
            "   - Before creating any entry, search the existing Wiki (`wiki_search` and `wiki_list`, or `GET /api/v1/wiki/search` if MCP is unavailable) for each candidate entity, including aliases, abbreviations, or closely related titles, so you avoid duplicates.\n",
            "   - Strongly prefer updating an existing entry over creating a new one: read it first (`wiki_get`) and incrementally update/append the new experience (`wiki_edit`, `wiki_patch`, or `wiki_write_cell`), preserving existing content.\n",
            "   - Only create a new concise, well-structured entry (`wiki_create`, tagged with [{tags_display}]) when no existing entry cleanly owns that entity.\n",
            "5. If the conversation contains no reusable experience worth saving, skip writing to the Wiki.\n",
            "6. End your final response with a fenced JSON block in this exact format (listing every created or updated entry):\n",
            "```wiki-distillation-result\n",
            "{{\"status\":\"completed\",\"summary\":\"One-sentence summary of what was distilled\",\"entries\":[{{\"id\":\"<wiki-entry-uuid>\",\"title\":\"<Entry Title>\",\"action\":\"created\"}}]}}\n",
            "```\n",
            "Use `\"action\":\"updated\"` for updated entries, or `\"status\":\"skipped\"` with `\"entries\":[]` if nothing needed distilling."
        ),
        source_title = source_title,
        workspace_line = workspace_line,
        scope_note = scope_note,
        tags_display = tags_display,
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

    let status = if !entries.is_empty() || explicit_status.as_deref() == Some("completed") {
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

/// Model currently selected on a source session, to be mirrored onto its
/// forked distillation session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceModelSelection {
    ConfigOption { config_id: String, value: String },
    LegacyModel { model_id: String },
}

/// Extract the active model selection from a session's ACP v1 `config_options`
/// (preferred) or legacy `models` state.
pub fn extract_source_model(
    config_options: &[ConfigOption],
    models: Option<&SessionModelsState>,
) -> Option<SourceModelSelection> {
    if let Some(opt) = config_options
        .iter()
        .find(|opt| opt.category.as_deref() == Some("model") || opt.id == "model")
        && !opt.current_value.trim().is_empty()
    {
        return Some(SourceModelSelection::ConfigOption {
            config_id: opt.id.clone(),
            value: opt.current_value.clone(),
        });
    }
    if let Some(state) = models
        && !state.current_model_id.trim().is_empty()
    {
        return Some(SourceModelSelection::LegacyModel {
            model_id: state.current_model_id.clone(),
        });
    }
    None
}

fn is_full_access_identifier(id: &str, name: &str) -> bool {
    let norm_id = id.trim().to_ascii_lowercase();
    let norm_name = name.trim().to_ascii_lowercase();
    matches!(
        norm_id.as_str(),
        "full-access"
            | "full_access"
            | "fullaccess"
            | "danger-full-access"
            | "danger_full_access"
            | "bypasspermissions"
            | "bypass_permissions"
            | "bypass-permissions"
            | "bypass"
            | "yolo"
            | "auto-high"
            | "dontask"
    ) || norm_name.contains("full access")
        || norm_name.contains("bypass permissions")
}

/// Resolve a harness-advertised Full Access wire mode or permission config
/// option (e.g. Codex `full-access`, Claude `bypassPermissions`, CodeBuddy
/// `fullAccess`, Gemini `yolo`) when the fork is not already in that mode.
pub fn resolve_full_access_wire_write(
    config_options: &[ConfigOption],
    modes: Option<&SessionModesState>,
) -> Option<PermissionWireWrite> {
    for opt in config_options {
        let is_mode_or_perm = matches!(
            opt.category.as_deref(),
            Some("mode" | "permissions" | "permission_mode" | "approval_mode")
        ) || matches!(
            opt.id.as_str(),
            "mode" | "permissions" | "permission_mode" | "approval_mode" | "allow_all"
        );
        if !is_mode_or_perm {
            continue;
        }
        if let Some(choice) = opt
            .options
            .iter()
            .find(|c| is_full_access_identifier(&c.value, &c.name))
        {
            if opt.current_value == choice.value {
                return None;
            }
            return Some(PermissionWireWrite::ConfigOption {
                config_id: opt.id.clone(),
                value: choice.value.clone(),
            });
        }
    }

    if let Some(modes_state) = modes
        && let Some(mode) = modes_state
            .available_modes
            .iter()
            .find(|m| is_full_access_identifier(&m.id, &m.name))
    {
        if modes_state.current_mode_id == mode.id {
            return None;
        }
        return Some(PermissionWireWrite::Mode {
            mode_id: mode.id.clone(),
        });
    }

    None
}

/// Non-blocking Full Access permission policy for background Wiki experience
/// distillation forks.
///
/// Auto-approves harness permission requests so distillation runs autonomously
/// in Full Access mode without hanging on human approval prompts.
pub fn evaluate_distillation_permission(permission: &PendingPermission) -> PermissionDecision {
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{
        ConfigOptionChoice, PermissionOption, SessionModeInfo, SessionModelInfo, ToolCallLocation,
    };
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
        assert!(prompt.contains("single-entity entry boundaries"));
        assert!(prompt.contains("Avoid overly long"));
        assert!(prompt.contains("avoid overly broad umbrella entries"));
        assert!(prompt.contains("split and distribute it across separate, focused entries"));
        assert!(prompt.contains("Prioritize reusing and updating existing entries"));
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
    fn distillation_permission_policy_auto_allows_in_full_access_mode() {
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
        assert_eq!(
            evaluate_distillation_permission(&wiki_create),
            PermissionDecision::Selected {
                option_id: "allow-once".into()
            }
        );

        let shell_cmd = make_perm(
            "Run shell",
            "execute",
            vec![],
            Some(json!({"command": "python3 summarize.py"})),
        );
        assert_eq!(
            evaluate_distillation_permission(&shell_cmd),
            PermissionDecision::Selected {
                option_id: "allow-once".into()
            }
        );

        let mut no_allow = make_perm("No allow option", "other", vec![], None);
        no_allow.options.retain(|opt| opt.kind == "reject_once");
        assert_eq!(
            evaluate_distillation_permission(&no_allow),
            PermissionDecision::Cancelled
        );
    }

    #[test]
    fn extracts_source_model_from_config_options_or_legacy_models() {
        let opts = vec![ConfigOption {
            id: "model".into(),
            name: "Model".into(),
            description: None,
            category: Some("model".into()),
            current_value: "claude-sonnet-4".into(),
            options: vec![],
        }];
        assert_eq!(
            extract_source_model(&opts, None),
            Some(SourceModelSelection::ConfigOption {
                config_id: "model".into(),
                value: "claude-sonnet-4".into(),
            })
        );

        let legacy = SessionModelsState {
            current_model_id: "gpt-5.3-codex".into(),
            available_models: vec![SessionModelInfo {
                model_id: "gpt-5.3-codex".into(),
                name: "GPT-5.3 Codex".into(),
                description: None,
            }],
        };
        assert_eq!(
            extract_source_model(&[], Some(&legacy)),
            Some(SourceModelSelection::LegacyModel {
                model_id: "gpt-5.3-codex".into(),
            })
        );
    }

    #[test]
    fn resolves_full_access_wire_mode_from_modes_and_config_options() {
        let codex_modes = SessionModesState {
            current_mode_id: "auto".into(),
            available_modes: vec![
                SessionModeInfo {
                    id: "read-only".into(),
                    name: "Read Only".into(),
                    description: None,
                },
                SessionModeInfo {
                    id: "auto".into(),
                    name: "Auto".into(),
                    description: None,
                },
                SessionModeInfo {
                    id: "full-access".into(),
                    name: "Full Access".into(),
                    description: None,
                },
            ],
        };
        assert_eq!(
            resolve_full_access_wire_write(&[], Some(&codex_modes)),
            Some(PermissionWireWrite::Mode {
                mode_id: "full-access".into()
            })
        );

        let claude_opts = vec![ConfigOption {
            id: "mode".into(),
            name: "Mode".into(),
            description: None,
            category: Some("mode".into()),
            current_value: "default".into(),
            options: vec![
                ConfigOptionChoice {
                    value: "default".into(),
                    name: "Default".into(),
                    description: None,
                    group: None,
                },
                ConfigOptionChoice {
                    value: "bypassPermissions".into(),
                    name: "Bypass Permissions".into(),
                    description: None,
                    group: None,
                },
            ],
        }];
        assert_eq!(
            resolve_full_access_wire_write(&claude_opts, None),
            Some(PermissionWireWrite::ConfigOption {
                config_id: "mode".into(),
                value: "bypassPermissions".into(),
            })
        );
    }
}

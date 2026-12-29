//! Retain edit evidence, not an ACP transcript. Only completed edits are
//! projected into the subset of ACP payloads understood by the diff renderer.
use super::*;
use crate::TurnDiffSnapshot;

const REPLACEMENTS: &[&str] = &[
    "old_string",
    "new_string",
    "oldString",
    "newString",
    "oldText",
    "newText",
    "old_text",
    "new_text",
    "Target",
    "Replacement",
    "TargetContent",
    "ReplacementContent",
];

fn strings(value: &Value, keys: &[&str]) -> serde_json::Map<String, Value> {
    keys.iter()
        .filter_map(|&key| {
            let text = value.get(key)?.as_str()?;
            Some((key.into(), Value::String(text.into())))
        })
        .collect()
}

// Extract the patch itself, never the shell script, environment or command output.
fn embedded_patch(input: &Value, shell: bool) -> Option<&str> {
    let mut candidates = std::iter::once(input)
        .chain(
            ["input", "command", "cmd", "script", "patch", "arguments"]
                .iter()
                .filter_map(|key| input.get(*key)),
        )
        .flat_map(|v| v.as_array().map_or(std::slice::from_ref(v), Vec::as_slice))
        .filter_map(Value::as_str);
    let patch = candidates.clone().find_map(|text| {
        let start = text.find("*** Begin Patch")?;
        let end = text[start..].find("*** End Patch")? + start + "*** End Patch".len();
        Some(&text[start..end])
    })?;
    if shell
        && !candidates.any(|text| {
            let name = text.to_ascii_lowercase();
            name.contains("apply_patch") || name.contains("applypatch")
        })
    {
        return None;
    }
    Some(patch)
}

fn edit_payload(raw: &Value) -> Option<Value> {
    if !matches!(
        raw["status"].as_str()?.to_ascii_lowercase().as_str(),
        "completed" | "success" | "succeeded" | "done"
    ) {
        return None;
    }
    let blocks = raw["content"].as_array();
    if let Some(blocks) = blocks {
        let diffs: Vec<_> = blocks
            .iter()
            .filter(|b| {
                b["type"] == "diff" && b["path"].as_str().is_some_and(|p| !p.trim().is_empty())
            })
            .map(|b| strings(b, &["type", "path", "oldText", "newText"]))
            .collect();
        if !diffs.is_empty() {
            return Some(json!({"kind":"edit","content":diffs}));
        }
    }
    let input = raw
        .get("rawInput")
        .or_else(|| raw.get("raw_input"))
        .unwrap_or(&Value::Null);
    let kind = raw["kind"].as_str().unwrap_or_default();
    let name = raw["title"]
        .as_str()
        .or_else(|| raw["name"].as_str())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .replace([' ', '-'], "_");
    let tool = match kind {
        "edit" => "edit_file",
        "delete" => "delete_file",
        "move" => "move_file",
        "execute" => "bash",
        "" | "other" if name == "fs" => match input["op"].as_str()? {
            op @ ("patch" | "write" | "edit" | "rm" | "mv") => op,
            _ => return None,
        },
        "" | "other" => name.as_str(),
        _ => return None,
    };
    let shell = matches!(
        tool,
        "bash"
            | "run_bash"
            | "exec"
            | "shell"
            | "local_shell"
            | "exec_command"
            | "run_command"
            | "execute_command"
    );
    if (shell || matches!(tool, "apply_patch" | "patch" | "edit_file"))
        && let Some(patch) = embedded_patch(input, shell)
    {
        return Some(json!({"title":"apply_patch","rawInput":{"patch":patch}}));
    }

    let mut saved = strings(
        input,
        &["file_path", "path", "filePath", "Path", "TargetFile"],
    );
    if saved.is_empty()
        && let Some(path) = input["locations"]
            .as_array()
            .or_else(|| raw["locations"].as_array())
            .and_then(|locations| {
                locations
                    .iter()
                    .find_map(|loc| loc["path"].as_str().or_else(|| loc.as_str()))
            })
    {
        saved.insert("path".into(), path.into());
    }
    if let Some(changes) = input["changes"].as_array() {
        let changes: Vec<_> = changes
            .iter()
            .filter(|c| c["path"].is_string() && c["diff"].is_string())
            .map(|c| {
                let mut change = strings(c, &["path", "diff", "movePath", "kind"]);
                if c["kind"].is_object() {
                    change.insert(
                        "kind".into(),
                        Value::Object(strings(&c["kind"], &["type", "move_path"])),
                    );
                }
                change
            })
            .collect();
        if !changes.is_empty() {
            return Some(json!({"title":"apply_patch","rawInput":{"changes":changes}}));
        }
    }
    match tool {
        "move_file" | "rename_file" | "mv" => saved.extend(strings(
            input,
            &["src", "dst", "old_path", "new_path", "from", "to"],
        )),
        "delete_file" | "remove_file" | "rm" => (),
        "edit"
        | "edit_file"
        | "str_replace"
        | "replace_file_content"
        | "multi_replace_file_content"
        | "write"
        | "write_file"
        | "write_to_file"
        | "create_file"
        | "multiedit"
        | "multi_edit"
        | "apply_patch"
        | "patch"
        | "diff" => {
            saved.extend(strings(input, REPLACEMENTS));
            saved.extend(strings(input, &["content", "file_text", "patch", "diff"]));
            if input["Overwrite"] == false {
                saved.insert("Overwrite".into(), Value::Bool(false));
                saved.extend(strings(input, &["CodeContent"]));
            }
            if input["command"] == "create" {
                saved.insert("command".into(), "create".into());
            }
            if let Some(chunks) = input["edits"]
                .as_array()
                .or_else(|| input["ReplacementChunks"].as_array())
            {
                saved.insert(
                    "edits".into(),
                    Value::Array(
                        chunks
                            .iter()
                            .map(|chunk| Value::Object(strings(chunk, REPLACEMENTS)))
                            .collect(),
                    ),
                );
            }
            if !saved.contains_key("patch") && !saved.contains_key("diff") {
                let output = blocks
                    .into_iter()
                    .flatten()
                    .filter_map(|b| {
                        b.pointer("/content/text")
                            .or_else(|| b.get("text"))?
                            .as_str()
                    })
                    .chain(raw["rawOutput"].as_str())
                    .chain(raw["raw_output"].as_str())
                    .find(|s| {
                        s.starts_with("diff --git ")
                            || s.starts_with("--- ")
                            || s.starts_with("@@ ")
                    });
                if let Some(diff) = output {
                    saved.insert("diff".into(), diff.into());
                }
            }
        }
        _ => return None,
    }
    (!saved.is_empty()).then(|| json!({"title":tool,"rawInput":saved}))
}

impl TurnDiffSnapshot {
    pub(super) fn capture<'a>(calls: impl Iterator<Item = &'a Value>) -> Self {
        let edits = calls.filter_map(edit_payload).collect();
        Self { edits }
    }

    pub fn from_events(
        session: &str,
        turn: &str,
        events: &[StoredSessionEvent],
    ) -> (Self, Vec<String>) {
        let events: Vec<_> = events
            .iter()
            .filter(|e| e.session_id == session && e.turn_id.as_deref() == Some(turn))
            .collect();
        let calls = crate::handoff::tool_calls(&events);
        let mut paths = Vec::new();
        for (_, call) in &calls {
            for path in extract_tool_call_digest(call).locations {
                if !paths.contains(&path) {
                    paths.push(path);
                }
            }
        }
        (Self::capture(calls.iter().map(|(_, call)| call)), paths)
    }
}

impl AcpManager {
    pub async fn stored_turn_diff(
        &self,
        workspace: &str,
        session: &str,
        turn: &str,
    ) -> Result<Option<TurnDiffSnapshot>> {
        let Some(row) = self.storage.get_session(session).await? else {
            return Ok(None);
        };
        if row.workspace_id.as_deref() != Some(workspace) {
            return Ok(None);
        }
        let events = self
            .storage
            .list_events_in_range(session, 0, None, Some(turn))
            .await?;
        Ok((!events.is_empty()).then(|| TurnDiffSnapshot::from_events(session, turn, &events).0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retains_edits_without_unrelated_tool_data() {
        let calls = [
            json!({"kind":"read","status":"completed","rawOutput":"private read"}),
            json!({"kind":"edit","status":"failed","rawInput":{"path":"failed","content":"private"}}),
            json!({"kind":"edit","status":"completed","rawInput":{"TargetFile":"a.py",
                "ReplacementChunks":[{"TargetContent":"a","ReplacementContent":"b","reason":"private"}],
                "env":"private"},"rawOutput":"private"}),
            json!({"kind":"execute","status":"completed","rawInput":{"command":
                "private; apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: f\n+foo\n*** End Patch\nEOF\nprivate"}}),
            json!({"kind":"edit","status":"completed","content":[
                {"type":"content","text":"private"},
                {"type":"diff","path":"b","oldText":"old","newText":"new","extra":"private"}]}),
        ];
        let snapshot = TurnDiffSnapshot::capture(calls.iter());
        assert_eq!(snapshot.edits.len(), 3);
        assert_eq!(
            snapshot.edits[0]["rawInput"]["edits"][0]["ReplacementContent"],
            "b"
        );
        assert_eq!(
            snapshot.edits[1]["rawInput"]["patch"],
            "*** Begin Patch\n*** Add File: f\n+foo\n*** End Patch"
        );
        assert_eq!(snapshot.edits[2]["content"][0]["oldText"], "old");
        assert!(
            !serde_json::to_string(&snapshot)
                .unwrap()
                .contains("private")
        );
    }

    #[test]
    fn keeps_renames_and_changes_but_does_not_treat_printing_a_patch_as_an_edit() {
        let calls = [
            json!({"title":"fs","status":"completed","rawInput":{"op":"mv","src":"a","dst":"b"}}),
            json!({"kind":"execute","status":"completed","rawInput":{"command":
                "echo '*** Begin Patch\n*** Add File: x\n+preview\n*** End Patch'"}}),
            json!({"kind":"edit","status":"completed","rawInput":{"changes":[
                {"kind":{"type":"add"},"path":"new.md","diff":"text","log":"extra"}
            ]}}),
        ];
        let diff = TurnDiffSnapshot::capture(calls.iter());
        assert_eq!(
            diff.edits,
            [
                json!({"title":"mv","rawInput":{"src":"a","dst":"b"}}),
                json!({"title":"apply_patch","rawInput":{"changes":[{"kind":{"type":"add"},"path":"new.md","diff":"text"}]}})
            ]
        );
    }

    #[test]
    fn restores_only_completed_edits_from_the_bound_turn_in_call_order() {
        let event = |turn: &str, payload| StoredSessionEvent {
            session_id: "s".into(),
            turn_id: Some(turn.into()),
            kind: "tool_call".into(),
            payload,
            seq: 1,
            created_at: 0,
        };
        let events = [
            event(
                "a",
                json!({"toolCallId":"1","kind":"edit","status":"in_progress","rawInput":{"path":"one","content":"abc"}}),
            ),
            event(
                "a",
                json!({"toolCallId":"2","kind":"delete","status":"completed","locations":[{"path":"two"}]}),
            ),
            event("a", json!({"toolCallId":"1","status":"completed"})),
            event(
                "b",
                json!({"toolCallId":"1","kind":"edit","status":"completed","rawInput":{"path":"other","content":"secret"}}),
            ),
        ];
        let (diff, paths) = TurnDiffSnapshot::from_events("s", "a", &events);
        assert_eq!(paths, ["one", "two"]);
        assert_eq!(diff.edits[0]["rawInput"]["content"], "abc");
        assert_eq!(diff.edits[1]["title"], "delete_file");
        assert_eq!(diff.edits.len(), 2);
    }
}

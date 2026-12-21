//! Evidence of a skill read in a merged ACP tool call. Titles, command
//! strings and tool output text can mention any path, so never infer a
//! read from them. A successful read does not imply workflow compliance.

use std::path::Path;

use serde_json::Value;

pub(crate) fn confirmed_read(
    call: &Value,
    cwd: &Path,
    name: &str,
    markdown_path: Option<&Path>,
) -> bool {
    if call["status"] != "completed" {
        return false;
    }
    let output = call.get("rawOutput").unwrap_or(&call["raw_output"]);
    let claude = &call["_meta"]["claudeCode"];
    if !claude["nonExecutionKind"].is_null()
        || output["isError"] == true
        || output["is_error"] == true
        || !output["error"].is_null()
        || ["exit_code", "exitCode"]
            .iter()
            .any(|&key| output[key].as_i64().is_some_and(|code| code != 0))
    {
        return false;
    }

    let input = call.get("rawInput").unwrap_or(&call["raw_input"]);
    // Claude Code's native Skill call reports the invocation name instead
    // of a path. Preserve plugin namespaces to avoid matching a namesake.
    let tool = call.get("name").unwrap_or(&claude["toolName"]);
    if tool == "Skill" && call["_meta"]["is_mcp_tool_call"] != true {
        return !name.is_empty() && input["skill"] == name;
    }
    if call["kind"] != "read" {
        return false;
    }

    let Some(markdown_path) = markdown_path else {
        return false;
    };
    let matches = |path: &str| cwd.join(path) == markdown_path;
    if let Some(path) = ["file_path", "filePath", "path"]
        .iter()
        .find_map(|&key| input[key].as_str())
    {
        return matches(path);
    }
    // Codex classifies a single file-read command as "read" and supplies
    // the path via locations, even when it omits rawInput and file text.
    call["locations"].as_array().is_some_and(|locations| {
        locations
            .iter()
            .any(|loc| loc["path"].as_str().is_some_and(matches))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn observed(call: Value) -> bool {
        let cwd = std::env::temp_dir();
        confirmed_read(&call, &cwd, "demo", Some(&cwd.join("skills/demo/SKILL.md")))
    }

    #[test]
    fn matches_only_completed_reads_of_the_recommended_file() {
        let mut call = json!({
            "kind": "read",
            "locations": [{"path": "skills/demo/SKILL.md"}],
            "rawOutput": {"exit_code": 0},
        });
        for status in ["pending", "in_progress", "failed", "cancelled"] {
            call["status"] = json!(status);
            assert!(!observed(call.clone()));
        }
        call["status"] = json!("completed");
        assert!(observed(call.clone()));
        assert!(!confirmed_read(&call, Path::new("."), "demo", None));
        call["rawInput"] = json!({"file_path": "other/demo/SKILL.md"});
        assert!(!observed(call.clone()));
        call["rawInput"] = json!({"file_path": std::env::temp_dir().join("skills/demo/SKILL.md")});
        assert!(observed(call.clone()));
        call["rawOutput"] = json!({"exit_code": 1});
        assert!(!observed(call));
    }

    #[test]
    fn ignores_mentions_in_shell_commands_titles_and_output() {
        let mut call = json!({
            "kind": "execute", "status": "completed",
            "title": "Read skills/demo/SKILL.md",
            "rawInput": {"command": "echo skills/demo/SKILL.md"},
            "rawOutput": "skills/demo/SKILL.md",
        });
        assert!(!observed(call.clone()));
        call["kind"] = json!("read");
        assert!(!observed(call));
    }

    #[test]
    fn native_skill_must_match_the_full_name_and_succeed() {
        let mut call = json!({
            "status": "completed", "kind": "other",
            "_meta": {"claudeCode": {"toolName": "Skill"}},
            "rawInput": {"skill": "plugin:demo"}
        });
        assert!(!observed(call.clone()));
        call["rawInput"]["skill"] = json!("demo");
        assert!(observed(call.clone()));
        assert!(confirmed_read(&call, Path::new("."), "demo", None));
        call["rawOutput"] = json!({"isError": true});
        assert!(!observed(call.clone()));
        call["rawOutput"] = Value::Null;
        call["name"] = json!("mcp__other__Skill");
        assert!(!observed(call));
    }
}

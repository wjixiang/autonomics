//! Session evidence is recorded with the turn. Never infer the version of a
//! historical read from today's inventory or from a matching command name.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::install::{SkillInstallSource, SkillScope, library::verify_read, list_installed};
use super::observations::confirmed_read;
use super::routing::valid_name;
use crate::types::{AvailableCommand, CommandKind, CommandSource};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SkillEvidence {
    pub name: String,
    pub session_id: String,
    pub session_title: String,
    pub turn_id: String,
    pub harness_id: String,
    pub preset: Option<String>,
    pub cwd: String,
    pub created_at: i64,
    /// recommended, explicit, invoked or read. Explicit input alone is not a read.
    pub kind: String,
    pub reason: String,
    pub recommended: bool,
    pub explicit: bool,
    pub read: bool,
    pub reported: bool,
    pub scanned: bool,
    pub muted: bool,
    pub installation_id: Option<String>,
    pub revision: Option<String>,
    pub source: Option<SkillInstallSource>,
    pub scope: Option<SkillScope>,
    pub version: Option<String>,
    pub commit: Option<String>,
    pub tree: Option<String>,
    pub digest: Option<String>,
    pub executable: Option<Vec<String>>,
}

/// Capture the eligible paths *before* dispatch. An intervening update,
/// repair, reinstall or modified tree makes the version unconfirmed.
#[derive(Default)]
pub(crate) struct SkillTurn {
    base: SkillEvidence,
    pub(super) reported: HashSet<String>,
    pub(super) scanned: HashMap<PathBuf, String>,
    revisions: HashMap<PathBuf, (String, String)>,
    seen: HashSet<(String, PathBuf)>,
}

impl SkillTurn {
    pub(super) fn new(
        base: SkillEvidence,
        ledger_dir: &Path,
        commands: &[AvailableCommand],
    ) -> Self {
        let mut turn = Self {
            base,
            ..Self::default()
        };
        for command in commands {
            if command.source == CommandSource::Reported
                && !command.builtin
                && command.kind == CommandKind::Skill
            {
                turn.reported.insert(normalize(&command.name).to_owned());
            }
        }
        for record in list_installed(ledger_dir).unwrap_or_default() {
            for dir in std::iter::once(&record.canonical_path)
                .chain(record.placements.iter().map(|p| &p.skill_path))
            {
                let entry = turn
                    .revisions
                    .entry(dir.join("SKILL.md"))
                    .or_insert_with(|| (record.name.clone(), record.operation_id.clone()));
                if entry.1 != record.operation_id {
                    entry.1.clear();
                }
            }
        }
        turn
    }

    fn evidence(&self, name: &str, kind: &str) -> SkillEvidence {
        SkillEvidence {
            name: name.to_owned(),
            kind: kind.to_owned(),
            explicit: kind == "explicit",
            recommended: kind == "recommended",
            read: matches!(kind, "read" | "invoked"),
            reported: self.reported.contains(name),
            scanned: self.scanned.values().any(|n| n == name),
            ..self.base.clone()
        }
    }

    pub fn explicit(&self, token: &str, commands: &[AvailableCommand]) -> Option<SkillEvidence> {
        let preset = self.base.preset.as_deref();
        let name = if let Some(command) = commands
            .iter()
            .find(|c| token.strip_prefix(&c.invoke_prefix) == Some(c.invoke_name.as_str()))
        {
            if command.builtin || command.kind != CommandKind::Skill {
                return None;
            }
            normalize(&command.name)
        } else {
            let invocation = token.strip_prefix(crate::dialect::invoke_prefix(preset))?;
            let name = normalize(invocation);
            if !self.scanned.values().any(|n| n == name)
                || invocation != crate::dialect::invoke_name(preset, name, CommandKind::Skill)
            {
                return None;
            }
            name
        };
        valid_name(name).then(|| self.evidence(name, "explicit"))
    }

    pub fn recommendation(&mut self, name: &str, path: Option<&Path>, task: &str) -> SkillEvidence {
        if let Some(path) = path {
            self.scanned.insert(path.into(), name.to_owned());
        }
        let mut event = self.evidence(name, "recommended");
        event.reason = if super::ranking::term_position(&task.to_lowercase(), &name.to_lowercase())
            .is_some()
        {
            "name"
        } else {
            "task"
        }
        .to_owned();
        event
    }

    pub fn observe(&mut self, call: &Value, cwd: &Path) -> Vec<SkillRead> {
        if self.base.session_id.is_empty() || call["status"] != "completed" {
            return vec![];
        }
        let input = call.get("rawInput").unwrap_or(&call["raw_input"]);
        let id = call
            .get("toolCallId")
            .unwrap_or(&call["tool_call_id"])
            .as_str()
            .unwrap_or_default();
        if let Some(name) = input["skill"].as_str()
            && valid_name(name)
            && confirmed_read(call, cwd, name, None)
        {
            if !self.seen.insert((id.into(), PathBuf::from(name))) {
                return vec![];
            }
            return vec![SkillRead {
                event: self.evidence(name, "invoked"),
                file: None,
            }];
        }
        if call["kind"] != "read" {
            return vec![];
        }
        let paths = ["file_path", "filePath", "path"]
            .iter()
            .find_map(|&key| input[key].as_str())
            .map_or_else(
                || {
                    call["locations"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|loc| loc["path"].as_str())
                        .collect()
                },
                |p| vec![p],
            );
        paths
            .into_iter()
            .filter_map(|path| {
                let file = cwd.join(path);
                let revision = self.revisions.get(&file);
                let name = self.scanned.get(&file).or_else(|| revision.map(|r| &r.0))?;
                if !valid_name(name)
                    || !confirmed_read(call, cwd, name, Some(&file))
                    || !self.seen.insert((id.into(), file.clone()))
                {
                    return None;
                }
                Some(SkillRead {
                    event: self.evidence(name, "read"),
                    file: revision
                        .filter(|(n, rev)| n == name && !rev.is_empty())
                        .map(|(_, rev)| (file, rev.clone())),
                })
            })
            .collect()
    }
}

fn normalize(name: &str) -> &str {
    name.strip_prefix("skill:").unwrap_or(name)
}

pub(crate) struct SkillRead {
    event: SkillEvidence,
    file: Option<(PathBuf, String)>,
}

impl SkillRead {
    pub async fn resolve(self, ledger_dir: PathBuf) -> SkillEvidence {
        if let Some((file, revision)) = self.file {
            let mut event = self.event.clone();
            if let Ok(event) = tokio::task::spawn_blocking(move || {
                verify_read(&ledger_dir, &file, &revision, &mut event);
                event
            })
            .await
            {
                return event;
            }
        }
        self.event
    }
}

/// Recommendation updates are cumulative snapshots. Coalesce them without
/// turning a repeated snapshot into a new use or changing its timestamp.
#[derive(Default)]
pub(crate) struct History(HashMap<(String, String, String), Vec<SkillEvidence>>);

impl History {
    pub fn record(&mut self, base: SkillEvidence, kind: &str, payload: Value, name: Option<&str>) {
        let items = if kind == "skill_recommendations" {
            payload["skills"].as_array().cloned().unwrap_or_default()
        } else {
            vec![payload]
        };
        for item in items {
            let Ok(mut event) = serde_json::from_value::<SkillEvidence>(item) else {
                continue;
            };
            if !valid_name(&event.name)
                || name.is_some_and(|name| name != event.name)
                || (!event.session_id.is_empty() && event.session_id != base.session_id)
            {
                continue;
            }
            if kind == "skill_recommendations" {
                event.recommended = true;
                if event.kind.is_empty() {
                    event.kind = if event.read { "read" } else { "recommended" }.into();
                }
            }
            event.session_id.clone_from(&base.session_id);
            event.session_title.clone_from(&base.session_title);
            event.turn_id.clone_from(&base.turn_id);
            event.created_at = base.created_at;
            if event.harness_id.is_empty() {
                event.harness_id.clone_from(&base.harness_id);
                event.cwd.clone_from(&base.cwd);
            }
            let entries = self
                .0
                .entry((
                    event.session_id.clone(),
                    event.turn_id.clone(),
                    event.name.clone(),
                ))
                .or_default();
            if let Some(old) = entries.last_mut() {
                if !event.read
                    || (old.read
                        && (kind == "skill_recommendations"
                            || old.revision == event.revision && old.kind == event.kind))
                {
                    continue;
                }
                event.explicit |= old.explicit;
                event.recommended |= old.recommended;
                event.reason.clone_from(&old.reason);
                event.scanned |= old.scanned;
                event.reported |= old.reported;
                if event.preset.is_none() {
                    event.preset.clone_from(&old.preset);
                }
                if !old.read || old.revision.is_none() {
                    *old = event;
                    continue;
                }
            }
            entries.push(event);
        }
    }

    pub fn finish(self, muted: &HashSet<(String, String)>, recent: bool) -> Vec<SkillEvidence> {
        let mut items: Vec<_> = self.0.into_values().flatten().collect();
        items.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then(a.name.cmp(&b.name))
                .then(a.turn_id.cmp(&b.turn_id))
        });
        if recent {
            items.truncate(50);
        }
        for item in &mut items {
            item.muted = muted.contains(&(item.session_id.clone(), item.name.clone()));
        }
        items
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn native_invocation_and_host_report_do_not_identify_an_installation() {
        let dir = tempfile::tempdir().unwrap();
        let command: AvailableCommand = serde_json::from_value(json!({
            "name":"plugin:demo", "kind":"skill", "source":"reported",
            "invoke_prefix":"/", "invoke_name":"plugin:demo",
        }))
        .unwrap();
        let mut turn = SkillTurn::new(
            SkillEvidence {
                session_id: "s".into(),
                ..Default::default()
            },
            dir.path(),
            std::slice::from_ref(&command),
        );
        let explicit = turn
            .explicit("/plugin:demo", std::slice::from_ref(&command))
            .unwrap();
        assert!(explicit.reported && !explicit.scanned && !explicit.read);
        assert!(turn.explicit("/demo", &[command]).is_none());

        let mut call = json!({
            "toolCallId":"native-1", "name":"Skill", "status":"completed",
            "rawInput":{"skill":"plugin:demo"}, "rawOutput":{"isError":true},
        });
        assert!(turn.observe(&call, dir.path()).is_empty());
        call["rawOutput"]["isError"] = json!(false);
        let event = turn
            .observe(&call, dir.path())
            .pop()
            .unwrap()
            .resolve(dir.path().to_owned())
            .await;
        assert!(event.reported && event.read && event.kind == "invoked");
        assert_eq!(event.name, "plugin:demo");
        assert_eq!(event.revision, None);
        assert!(turn.observe(&call, dir.path()).is_empty());
    }

    #[test]
    fn repeated_snapshots_and_forked_events_do_not_create_extra_reads() {
        let mut history = History::default();
        for (ts, read) in [(1, false), (2, true), (3, true)] {
            history.record(
                SkillEvidence {
                    session_id: "current".into(),
                    turn_id: "t".into(),
                    created_at: ts,
                    ..Default::default()
                },
                "skill_recommendations",
                json!({"skills":[
                    {"name":"legacy","read":read},
                    {"name":"inherited","read":true,"session_id":"parent"},
                ]}),
                None,
            );
        }
        let items = history.finish(&Default::default(), false);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].created_at, 2);
        assert!(items[0].read && items[0].recommended);
        assert!(items[0].revision.is_none());
    }
}

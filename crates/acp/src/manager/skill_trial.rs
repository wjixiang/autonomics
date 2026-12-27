//! Keep the trial workspace for the lifetime of its ACP session. A trial tests
//! one exact draft revision without installing it into any provider directory.
use super::*;
use crate::skills::install::studio::{Trial, TrialRequest, TrialStarted, is_trial_dir};
use std::io::Write;

const OWNER: &str = ".autonomics-trial-owner";
const MAX_TASK_BYTES: usize = 8192;
const MAX_RESULT_BYTES: usize = 64 * 1024;

fn trial_result(outcome: std::result::Result<TurnOutcome, oneshot::error::RecvError>) -> String {
    let mut text = match outcome {
        Err(_) => "The trial ended before the harness reported a result.".into(),
        Ok(result) => match result.error {
            Some(error) => format!("{}: {error}\n{}", result.stop_reason, result.assistant_text),
            None if result.stop_reason == "end_turn"
                && !result.assistant_text.trim().is_empty() =>
            {
                result.assistant_text
            }
            None => format!("{}\n{}", result.stop_reason, result.assistant_text),
        },
    };
    if text.len() > MAX_RESULT_BYTES {
        text.truncate(text.floor_char_boundary(MAX_RESULT_BYTES));
        text.push_str("\n… Open the session for the full output.");
    }
    text
}

impl AcpManager {
    pub async fn trial_skill_draft(
        self: &Arc<Self>,
        request: TrialRequest,
    ) -> Result<TrialStarted> {
        let TrialRequest {
            name,
            revision,
            harness_id,
            task,
        } = request;
        let task = task.trim().to_owned();
        if task.is_empty() || task.len() > MAX_TASK_BYTES || task.contains('\0') {
            return Err(AcpError::InvalidConfig(
                "Provide a trial task of 1–8192 bytes.".into(),
            ));
        }
        let dir = {
            let name = name.clone();
            let revision = revision.clone();
            self.skill_management()
                .locked(move |ctx| ctx.studio_trial_path(&name, &revision))
                .await?
        };
        let cwd = dir.path().to_str().ok_or_else(|| {
            AcpError::InvalidConfig("The trial directory must have a UTF-8 path.".into())
        })?;
        let session = self
            .create_session(CreateSessionRequest {
                harness_id: harness_id.clone(),
                title: Some(format!("Skill trial · {name}")),
                cwd: Some(cwd.into()),
                workspace_id: None,
                additional_dirs: vec![],
                permission_mode: Some(PermissionMode::Ask),
                attach_mcp: Some(false),
                mcp_access: Some(McpAccessMode::ReadOnly),
                created_by_agent: None,
                wiki_entry_id: None,
                linked_skill_roots: vec![],
                standing_instructions: Some(String::new()),
                auto_start: false,
            })
            .await?;
        let session_id = session.summary.id;
        if let Err(error) = std::fs::File::create_new(dir.path().join(OWNER))
            .and_then(|mut file| file.write_all(session_id.as_bytes()))
        {
            let _ = self.delete_session(&session_id).await;
            return Err(AcpError::Storage(format!(
                "Create trial owner marker: {error}"
            )));
        }
        let _ = dir.keep();
        let prompt = format!(
            "Test the draft skill {name} in this working directory. Read ./{name}/SKILL.md before starting. Use only this copy of the skill and keep trial files within this directory. Report the result and any problems you encounter.\n\nExample task:\n{task}"
        );
        let tracked = match self.send_prompt_tracked(&session_id, prompt).await {
            Ok(turn) => turn,
            Err(error) => {
                let _ = self.delete_session(&session_id).await;
                return Err(error);
            }
        };
        let started = TrialStarted {
            session_id: session_id.clone(),
            turn_id: tracked.turn_id,
        };
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            let result = trial_result(tracked.outcome.await);
            let trial = Trial {
                revision,
                session_id,
                harness_id,
                task,
                result,
                created_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            };
            // A competing publish/repair can hold the ledger lock when the
            // turn finishes. Never retry a replaced or deleted draft.
            for attempt in 0..=100 {
                let name = name.clone();
                let trial = trial.clone();
                match manager
                    .skill_management()
                    .locked(move |ctx| ctx.studio_record_trial(&name, trial).map(|_| ()))
                    .await
                {
                    Err(AcpError::Busy(_)) if attempt < 100 => {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                    Err(error) => {
                        tracing::warn!(%error, "Could not save the skill trial result");
                        break;
                    }
                    Ok(()) => {
                        manager.emit_skills_changed();
                        break;
                    }
                }
            }
        });
        Ok(started)
    }

    pub(super) fn is_skill_trial(&self, row: &StoredSessionRow) -> bool {
        is_trial_dir(&self.state_dir, Path::new(&row.cwd))
    }

    pub(super) async fn skill_trial_dir(&self, id: &str) -> Option<PathBuf> {
        let row = self.storage.get_session(id).await.ok()??;
        self.is_skill_trial(&row).then(|| PathBuf::from(row.cwd))
    }

    pub(super) async fn cleanup_skill_trial(&self, id: &str, dir: &Path) {
        // A fork can still need this directory. Leave it alone when ownership
        // is uncertain, the workspace changed, or any path became a link.
        let Ok(sessions) = self.storage.list_sessions().await else {
            return;
        };
        let Ok(workspaces) = self.workspaces.list(true).await else {
            return;
        };
        let shared = sessions.iter().any(|row| {
            std::iter::once(&row.cwd)
                .chain(&row.additional_dirs)
                .chain(&row.linked_skill_roots)
                .chain(&row.read_only_dirs)
                .any(|path| Path::new(path).starts_with(dir))
        }) || workspaces
            .iter()
            .any(|ws| Path::new(&ws.root_path).starts_with(dir));
        if shared {
            return;
        }
        let Ok(root) = self.skill_management().studio_root() else {
            return;
        };
        if dir.parent() != Some(&root) || !dir.canonicalize().is_ok_and(|resolved| resolved == dir)
        {
            return;
        }
        let marker = dir.join(OWNER);
        if tokio::fs::symlink_metadata(&marker)
            .await
            .is_ok_and(|m| m.is_file() && m.len() == id.len() as u64)
            && tokio::fs::read_to_string(&marker)
                .await
                .is_ok_and(|owner| owner == id)
        {
            let _ = tokio::fs::remove_dir_all(dir).await;
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::skills::install::studio::StudioRequest;
    use std::fs;

    #[tokio::test]
    async fn tracked_trial_uses_a_private_snapshot_and_saves_the_matching_result() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().canonicalize().unwrap();
        let manager = AcpManager::with_skill_paths(
            AcpStorage::open_in_memory().await.unwrap(),
            home.clone(),
            home.join("state"),
            None,
            home.clone(),
            BTreeMap::new(),
            home.join("managed"),
        )
        .await
        .unwrap();
        let script = r#"
            IFS= read -r line
            printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"name":"trial-mock","version":"1.0"},"agentCapabilities":{"sessionCapabilities":{"close":{}}},"authMethods":[]}}'
            IFS= read -r line
            printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ext-trial"}}'
            IFS= read -r prompt
            case "$prompt" in
                *./draft-notes/SKILL.md*example-request*)
                    if grep -q 'name: draft-notes' draft-notes/SKILL.md; then
                        echo changed > draft-notes/SKILL.md
                        printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ext-trial","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Trial completed."}}}}'
                    fi ;;
            esac
            printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
            IFS= read -r line
            printf '%s\n' '{"jsonrpc":"2.0","id":4,"result":{}}'
        "#;
        let harness = manager
            .create_harness(&HarnessInput {
                name: "Trial mock".into(),
                preset: Some("codex".into()),
                command: "sh".into(),
                args: vec!["-c".into(), script.into()],
                env: BTreeMap::new(),
                env_remove: vec![],
                default_cwd: None,
                auth_method: None,
                permission_mode: Some(PermissionMode::AutoAllowAll),
                description: None,
                tags: vec![],
                attach_mcp: true,
                mcp_access: McpAccessMode::Curate,
                enabled: true,
            })
            .await
            .unwrap();
        let draft = manager
            .edit_skill_draft(StudioRequest::Create {
                name: "draft-notes".into(),
                description: None,
                from: None,
                revision: None,
            })
            .await
            .unwrap();
        let request = |task: &str| TrialRequest {
            name: draft.name.clone(),
            revision: draft.revision.clone(),
            task: task.into(),
            harness_id: harness.id.clone(),
        };
        assert!(manager.trial_skill_draft(request(" ")).await.is_err());
        let mut events = manager.subscribe();
        let turn = manager
            .trial_skill_draft(request("example-request"))
            .await
            .unwrap();
        assert!(!turn.turn_id.is_empty());
        tokio::time::timeout(Duration::from_secs(10), async {
            while !matches!(events.recv().await.unwrap(), AcpGatewayEvent::SkillsChanged) {}
        })
        .await
        .expect("trial result was not saved");
        let reopened = manager
            .edit_skill_draft(StudioRequest::Open {
                name: draft.name.clone(),
                file: None,
            })
            .await
            .unwrap();
        assert_eq!(reopened.manifest, draft.manifest);
        assert_eq!(reopened.trials.len(), 1);
        let trial = &reopened.trials[0];
        assert_eq!(trial.revision, draft.revision);
        assert_eq!(trial.session_id, turn.session_id);
        assert_eq!(trial.harness_id, harness.id);
        assert_eq!(trial.task, "example-request");
        assert_eq!(trial.result, "Trial completed.");
        let session = manager.get_session(&turn.session_id).await.unwrap().summary;
        assert_eq!(session.permission_mode, PermissionMode::Ask);
        assert!(!session.attach_mcp && !session.mcp_attached);
        assert!(session.workspace_id.is_none());
        let cwd = PathBuf::from(&session.cwd);
        // The startup migration must not expose private trial files by
        // registering them as a regular workspace after a restart.
        assert_eq!(manager.workspaces.backfill_sessions().await.unwrap(), 0);
        assert!(manager.workspaces.list(true).await.unwrap().is_empty());
        let lookalike = home.join(cwd.file_name().unwrap());
        assert!(!is_trial_dir(&manager.state_dir, &lookalike));
        assert_eq!(
            fs::read_to_string(cwd.join("draft-notes/SKILL.md")).unwrap(),
            "changed\n"
        );
        let other = manager
            .create_session(
                serde_json::from_value(json!({
                    "harness_id":harness.id, "cwd":session.cwd
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        manager.delete_session(&other.summary.id).await.unwrap();
        assert!(cwd.is_dir());
        manager.delete_session(&turn.session_id).await.unwrap();
        assert!(!cwd.exists());
        assert!(home.is_dir());
        manager.shutdown_all().await;
    }
}

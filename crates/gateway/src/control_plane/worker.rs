use super::*;
use acp::{CreateSessionRequest, PermissionMode, StoredSessionEvent};

impl ControlPlane {
    pub(crate) async fn open(
        dir: &std::path::Path,
        acp: Arc<AcpManager>,
        shutdown: CancellationToken,
    ) -> std::result::Result<Arc<Self>, String> {
        let store = Store::open(dir).await.map_err(|e| e.to_string())?;
        let plane = Arc::new(Self {
            store,
            acp,
            shutdown,
            project_binding: Default::default(),
            draining: Default::default(),
            work_gate: Default::default(),
            jobs: Default::default(),
            turn_settled: Default::default(),
            schedule_changed: Default::default(),
        });
        plane.acp.set_work_provider(plane.clone());
        plane
            .store
            .mark_missed(now())
            .await
            .map_err(|e| e.to_string())?;
        plane
            .detach_removed_work()
            .await
            .map_err(|e| e.to_string())?;
        plane.recover().await.map_err(|e| e.to_string())?;
        plane
            .backfill_turn_diffs()
            .await
            .map_err(|e| e.to_string())?;
        Ok(plane)
    }

    async fn recover(&self) -> Result<()> {
        for task in self.store.list(false).await? {
            for item in task
                .discussions
                .iter()
                .filter(|d| d.status == Status::Running)
            {
                let binding = Binding {
                    session_id: item.session_id.clone(),
                    turn_id: item.turn_id,
                };
                let result = match self.acp.get_session(&binding.session_id).await {
                    Ok(detail)
                        if detail.summary.workspace_id.as_ref()
                            == Some(&task.input.workspace_id) =>
                    {
                        recover_result(&binding, &detail.events)
                    }
                    _ => ExecutionResult::error("original discussion session unavailable"),
                };
                self.store
                    .finish_discussion(task.id, item.run_id, item.turn_id, result)
                    .await?;
            }
            let run = &task.current;
            if run.status == Status::Preparing && run.subtree.is_some() {
                // No turn was registered. Reacquire a slot after recovery.
                self.store
                    .change(task.id, run.id, |t| {
                        t.current.status = Status::Queued;
                        Ok(())
                    })
                    .await?;
                continue;
            }
            // Recovery runs before the HTTP server accepts requests. A task
            // paused before shutdown must not even start a new ACP process.
            if run.status == Status::Preparing
                && self.store.tree().await?.dispatchable(&task).is_err()
            {
                self.settle(
                    task.id,
                    run.id,
                    Status::Failed,
                    ExecutionResult::error("task or ancestor blocked before dispatch"),
                )
                .await?;
                continue;
            }
            if !matches!(run.status, Status::Dispatching | Status::Running) {
                continue;
            }
            let mut snapshot = None;
            let result = match &run.binding {
                Some(binding) => match self.acp.get_session(&binding.session_id).await {
                    Ok(detail)
                        if detail
                            .summary
                            .workspace_id
                            .as_deref()
                            .is_some_and(|id| id != task.input.workspace_id) =>
                    {
                        ExecutionResult::error("ACP session belongs to another workspace")
                    }
                    Ok(detail) => {
                        let mut result = recover_result(binding, &detail.events);
                        let (diff, paths) = acp::TurnDiffSnapshot::from_events(
                            &binding.session_id,
                            &binding.turn_id.to_string(),
                            &detail.events,
                        );
                        snapshot = Some(diff);
                        result.touched_paths = paths;
                        result
                    }
                    Err(e) => ExecutionResult::error(e),
                },
                None => ExecutionResult::error("missing ACP binding"),
            };
            if let Some(turn) = run.last_turn_id() {
                self.store
                    .finish_turn(task.id, run.id, turn, result, snapshot)
                    .await?;
            } else {
                self.settle(task.id, run.id, result.status(), result)
                    .await?;
            }
        }
        Ok(())
    }

    // Start only after the gateway has bound its MCP endpoint.
    pub(crate) async fn resume_preparing(self: &Arc<Self>) {
        match self.store.list(true).await {
            Ok(tasks) => {
                for task in tasks {
                    if task.current.status == Status::Preparing {
                        self.spawn(&task);
                    }
                }
            }
            Err(error) => tracing::error!(%error,"could not resume tasks"),
        }
    }

    pub(super) async fn start(self: &Arc<Self>, id: Uuid, start: StartTask) -> Result<Task> {
        let task = self
            .store
            .change(id, Uuid::nil(), |task| task.plan_run(start))
            .await?;
        self.launch(&task);
        Ok(task)
    }

    pub(super) fn launch(self: &Arc<Self>, task: &Task) {
        match task.current.status {
            Status::Scheduled | Status::Queued => self.schedule_changed.notify_one(),
            Status::Preparing => self.spawn(task),
            _ => {}
        }
    }

    pub(super) async fn submit(self: &Arc<Self>, id: Uuid, input: Input) -> Result<Task> {
        let (task, created) = self.store.create(id, input).await?;
        if created {
            self.launch(&task);
        }
        Ok(task)
    }

    pub(super) fn spawn(self: &Arc<Self>, task: &Task) {
        let plane = self.clone();
        let id = task.id;
        let run = task.current.id;
        let claimed = task.current.claimed_session_id.clone();
        let mut input = task.input.clone();
        if let Some(harness) = &task.current.harness_id {
            input.harness_id.clone_from(harness);
        }
        input.title.clone_from(&task.title);
        input.description = if task.description.is_empty() || task.description == task.title {
            task.title.clone()
        } else {
            format!("{}\n\n{}", task.title, task.description)
        };
        crate::supervise::spawn_safe(&tokio::runtime::Handle::current(), "task-run", async move {
            tokio::select! {
                biased;
                _ = plane.shutdown.cancelled() => {},
                result = plane.execute(id,run,input,claimed) => if let Err(error) = result {
                    tracing::warn!(%id,%run,%error,"task worker stopped");
                }
            }
            plane.schedule_changed.notify_one();
        });
    }

    async fn receive_outcome(
        outcome: tokio::sync::oneshot::Receiver<acp::TurnOutcome>,
    ) -> (ExecutionResult, Option<acp::TurnDiffSnapshot>) {
        match outcome.await {
            Ok(outcome) => (
                ExecutionResult {
                    stop_reason: Some(outcome.stop_reason),
                    assistant_text: outcome.assistant_text,
                    touched_paths: outcome.touched_paths,
                    usage: outcome.usage,
                    error: outcome.error,
                    ..Default::default()
                },
                Some(outcome.diff_snapshot),
            ),
            Err(_) => (ExecutionResult::error("ACP outcome channel closed"), None),
        }
    }

    pub(super) async fn settle_discussion(
        &self,
        id: Uuid,
        run: Uuid,
        turn: Uuid,
        outcome: tokio::sync::oneshot::Receiver<acp::TurnOutcome>,
    ) -> Result<()> {
        let (result, _) = Self::receive_outcome(outcome).await;
        self.store.finish_discussion(id, run, turn, result).await
    }

    pub(super) async fn settle_turn(
        &self,
        id: Uuid,
        run: Uuid,
        turn: Uuid,
        outcome: tokio::sync::oneshot::Receiver<acp::TurnOutcome>,
    ) -> Result<()> {
        let (result, snapshot) = Self::receive_outcome(outcome).await;
        let saved = self
            .store
            .finish_turn(id, run, turn, result, snapshot)
            .await;
        self.turn_settled.notify_waiters();
        self.schedule_changed.notify_one();
        saved
    }

    async fn settle(
        &self,
        id: Uuid,
        run: Uuid,
        status: Status,
        result: ExecutionResult,
    ) -> Result<()> {
        self.store
            .change(id, run, |task| task.current.finish(status, result))
            .await?;
        Ok(())
    }

    async fn execute(
        &self,
        id: Uuid,
        run: Uuid,
        mut input: Input,
        claimed: Option<String>,
    ) -> Result<()> {
        let owned = claimed.is_none();
        let session = if let Some(session) = claimed {
            session
        } else {
            let request = CreateSessionRequest {
                harness_id: input.harness_id.clone(),
                workspace_id: Some(input.workspace_id.clone()),
                title: Some(input.title.chars().take(100).collect()),
                permission_mode: Some(PermissionMode::Ask),
                cwd: None,
                additional_dirs: vec![],
                attach_mcp: None,
                mcp_access: None,
                created_by_agent: None,
                wiki_entry_id: None,
                linked_skill_roots: vec![],
                standing_instructions: None,
                auto_start: false,
            };
            match self.acp.create_session(request).await {
                Ok(detail) => detail.summary.id,
                Err(error) => {
                    return self
                        .settle(id, run, Status::Failed, ExecutionResult::error(error))
                        .await;
                }
            }
        };
        if let Err(error) = self.bind_run(&session, id, run, &input).await {
            if owned {
                let _ = self.acp.delete_session(&session).await;
            }
            return self
                .settle(id, run, Status::Failed, ExecutionResult::error(error))
                .await;
        }
        // Starting the process can take a while. Stay in preparing so a
        // cancellation during initialization prevents prompt submission.
        let detail = match self.acp.start_session(&session).await {
            Ok(detail) => detail,
            Err(error) => {
                if owned {
                    let _ = self.acp.stop_idle_task_session(&session).await;
                }
                return self
                    .settle(id, run, Status::Failed, ExecutionResult::error(error))
                    .await;
            }
        };
        let model = session_model(&detail);
        if acp::manager::native_invocation(&input.description)
            && self.store.get(id).await?.current.execution_policy.is_some()
        {
            // Always transmit the task context instead of invoking native commands.
            input
                .description
                .insert_str(0, "Execute the following task:\n");
        }
        let turn = Uuid::new_v4();
        // This committed transition is the sole permission to send. A crash
        // after it must never cause a second submission, even without a reply.
        let dispatch = self
            .store
            .register_turn(id, run, &input.description, TurnOrigin::Dispatch, |task| {
                if task.current.status != Status::Preparing {
                    return Err(Error::Conflict("run is no longer preparing"));
                }
                if let Some(goal) = &mut task.current.goal {
                    if native_loop(&detail) {
                        return Err(Error::Conflict("native goal mode is already active"));
                    }
                    goal.owned = owned;
                }
                task.current.model = model;
                task.current.binding = Some(Binding {
                    session_id: session.clone(),
                    turn_id: turn,
                });
                task.current.status = Status::Dispatching;
                Ok(())
            })
            .await;
        match dispatch {
            Ok(task) if task.current.status == Status::Dispatching => (),
            other => {
                if owned {
                    let _ = self.acp.delete_session(&session).await;
                }
                if let Err(Error::Deferred) = other {
                    // Budget, scope or dependencies changed during startup.
                    // The registration transaction did not commit a turn.
                    self.store
                        .change(id, run, |t| {
                            if t.current.status != Status::Preparing {
                                return Err(Error::Conflict("assignment already resolved"));
                            }
                            t.current.status = Status::Queued;
                            Ok(())
                        })
                        .await?;
                } else if let Err(error) = other {
                    self.settle(id, run, Status::Failed, ExecutionResult::error(error))
                        .await?;
                }
                return Ok(());
            }
        }
        let result = self
            .send_registered(id, run, &session, input.description, turn)
            .await;
        if owned {
            self.release_finished_session(id, run, &session).await;
        }
        result
    }

    pub(super) async fn release_finished_session(&self, id: Uuid, run: Uuid, session: &str) {
        if self.store.get(id).await.is_ok_and(|t| {
            t.current.id == run
                && !t.current.status.is_active()
                && t.current
                    .binding
                    .as_ref()
                    .is_some_and(|b| b.session_id == session)
        }) {
            let _ = self.acp.stop_idle_task_session(session).await;
        }
    }

    pub(super) async fn send_registered(
        &self,
        id: Uuid,
        run: Uuid,
        session: &str,
        prompt: String,
        turn: Uuid,
    ) -> Result<()> {
        let tracked = self
            .acp
            .send_prompt_tracked_with_id(session, prompt, turn)
            .await;
        match tracked {
            Err(error) => {
                // ACP returns an error here only before starting the prompt worker.
                let settled = self
                    .store
                    .finish_turn(
                        id,
                        run,
                        turn,
                        ExecutionResult {
                            stop_reason: Some("error".into()),
                            ..ExecutionResult::error(error)
                        },
                        None,
                    )
                    .await;
                self.turn_settled.notify_waiters();
                settled
            }
            Ok(tracked) => {
                drop(tracked.progress);
                let running = self
                    .store
                    .change(id, run, |task| {
                        if task.current.status != Status::Dispatching {
                            return Err(Error::Conflict("run is no longer dispatching"));
                        }
                        task.current.status = Status::Running;
                        Ok(())
                    })
                    .await?;
                // A cancellation may have been recorded before ACP installed its active turn.
                if running.current.cancel_requested_at.is_some() {
                    self.acp
                        .cancel_turn_if_current(session, &turn.to_string())
                        .await;
                }
                self.settle_turn(id, run, turn, tracked.outcome).await
            }
        }
    }
}

pub(super) fn session_model(detail: &acp::SessionDetail) -> Option<String> {
    detail
        .config_options
        .iter()
        .find(|o| o.category.as_deref() == Some("model") || o.id == "model")
        .map(|o| o.current_value.clone())
        .or_else(|| detail.models.as_ref().map(|m| m.current_model_id.clone()))
}

pub(super) fn native_loop(detail: &acp::SessionDetail) -> bool {
    // ACP doesn't standardize a native Goal flag. Also guard sessions that
    // were explicitly handed to a harness-owned loop via a slash command.
    let command = detail
        .events
        .iter()
        .rev()
        .filter(|e| e.kind == "user_prompt")
        .filter_map(|e| e.payload["text"].as_str())
        .map(str::trim)
        .find(|s| s.split_whitespace().next() == Some("/goal"));
    if command.is_some_and(|s| !matches!(s, "/goal clear" | "/goal stop" | "/goal cancel")) {
        return true;
    }
    detail
        .modes
        .as_ref()
        .is_some_and(|m| m.current_mode_id.eq_ignore_ascii_case("goal"))
        || detail.config_options.iter().any(|o| {
            (o.category.as_deref() == Some("mode") || o.id == "mode")
                && o.current_value.eq_ignore_ascii_case("goal")
        })
}

pub(super) fn recover_result(binding: &Binding, events: &[StoredSessionEvent]) -> ExecutionResult {
    let turn = binding.turn_id.to_string();
    let mut text = Vec::new();
    let mut reason = None;
    for event in events
        .iter()
        .filter(|e| e.session_id == binding.session_id && e.turn_id.as_deref() == Some(&turn))
    {
        match event.kind.as_str() {
            "assistant_message" => {
                if let Some(message) = event.payload["text"].as_str() {
                    text.push(message);
                }
            }
            "turn_end" if reason.is_none() => {
                reason = event.payload["stop_reason"].as_str();
                if reason.is_none() {
                    return ExecutionResult::error("malformed ACP terminal event");
                }
            }
            "turn_end" | "error" => {
                return ExecutionResult::error("ambiguous ACP terminal evidence");
            }
            _ => {}
        }
    }
    let Some(reason) = reason else {
        return ExecutionResult::error("no durable ACP terminal evidence");
    };
    ExecutionResult {
        stop_reason: Some(reason.into()),
        assistant_text: text.join("\n\n"),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn input() -> Input {
        Input {
            project_id: Some("p".into()),
            description: "test".into(),
            parent_id: None,
            await_claim: false,
            scheduled_at: None,
            allowed_harness_ids: vec![],
            workspace_id: "ws".into(),
            harness_id: "h".into(),
            ..Default::default()
        }
    }

    #[test]
    fn only_unambiguous_matching_turn_can_establish_success() {
        let binding = Binding {
            session_id: "one".into(),
            turn_id: Uuid::new_v4(),
        };
        let mut end = StoredSessionEvent {
            seq: 1,
            created_at: now(),
            session_id: binding.session_id.clone(),
            turn_id: Some(binding.turn_id.to_string()),
            kind: "turn_end".into(),
            payload: json!({"stop_reason":"end_turn"}),
        };
        let mut other = end.clone();
        other.turn_id = Some(Uuid::new_v4().to_string());
        assert_eq!(
            recover_result(&binding, &[other.clone()]).status(),
            Status::Unknown
        );
        assert_eq!(
            recover_result(&binding, &[other, end.clone()]).status(),
            Status::Succeeded
        );
        assert_eq!(
            recover_result(&binding, &[end.clone(), end.clone()]).status(),
            Status::Unknown
        );
        end.kind = "error".into();
        assert_eq!(recover_result(&binding, &[end]).status(), Status::Unknown);
    }

    async fn manager(dir: &std::path::Path) -> Arc<AcpManager> {
        AcpManager::with_state_dir_and_home(
            acp::AcpStorage::open(&dir.join("acp.db")).await.unwrap(),
            dir.into(),
            dir.join("acp"),
            None,
            dir.into(),
            Default::default(),
        )
        .await
        .unwrap()
    }

    async fn recovery_fixture(root: &std::path::Path) -> (Store, Input, String) {
        let acp = manager(root).await;
        let workspace = acp
            .workspaces()
            .create(&serde_json::from_value(json!({"name":"Tasks"})).unwrap())
            .await
            .unwrap();
        let harness = acp
            .create_harness(
                &serde_json::from_value(json!({
                    "name":"recovery", "command":"unused"
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let session = acp
            .create_session(
                serde_json::from_value(json!({
                    "harness_id":harness.id, "workspace_id":workspace.id, "auto_start":false
                }))
                .unwrap(),
            )
            .await
            .unwrap()
            .summary
            .id;
        let store = Store::open(root).await.unwrap();
        store
            .save_projects(
                serde_json::from_value(json!({
                    "revision":0, "projects":[{"id":"p","name":"P","workspaceId":workspace.id}]
                }))
                .unwrap(),
                &acp,
            )
            .await
            .unwrap();
        drop(acp);
        let input = Input {
            workspace_id: workspace.id,
            harness_id: harness.id,
            ..input()
        };
        (store, input, session)
    }

    #[tokio::test]
    async fn import_latest_completed_reply_preserves_interruption_and_original_candidate() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let (store, input, session) = recovery_fixture(root).await;
        let workspace = input.workspace_id.clone();
        let id = Uuid::new_v4();
        let run = store.create(id, input).await.unwrap().0.current.id;
        let first = Uuid::new_v4();
        let interrupted = Uuid::new_v4();
        let missed = Uuid::new_v4();
        for turn_id in [first, interrupted] {
            store
                .register_turn(id, run, "edit", TurnOrigin::Chat, |task| {
                    task.current.binding = Some(Binding {
                        session_id: session.clone(),
                        turn_id,
                    });
                    task.current.status = Status::Running;
                    Ok(())
                })
                .await
                .unwrap();
            let result = if turn_id == first {
                ExecutionResult {
                    stop_reason: Some("end_turn".into()),
                    assistant_text: "original candidate".into(),
                    ..Default::default()
                }
            } else {
                ExecutionResult::default()
            };
            store
                .finish_turn(id, run, turn_id, result, None)
                .await
                .unwrap();
        }
        drop(store);
        let storage = acp::AcpStorage::open(&root.join("acp.db")).await.unwrap();
        for (turn, kind, payload) in [
            (interrupted, "user_prompt", json!({"text":"edit"})),
            (missed, "user_prompt", json!({"text":"verify output"})),
            (
                missed,
                "tool_call",
                json!({"toolCallId":"edit","kind":"edit","status":"completed",
                "content":[{"type":"diff","path":"result.md","oldText":"a","newText":"b"}]}),
            ),
            (
                missed,
                "assistant_message",
                json!({"text":"verified report"}),
            ),
            (missed, "turn_end", json!({"stop_reason":"end_turn"})),
        ] {
            storage
                .append_event(&session, Some(&turn.to_string()), kind, &payload)
                .await
                .unwrap();
        }
        drop(storage);
        let plane = ControlPlane::open(root, manager(root).await, CancellationToken::new())
            .await
            .unwrap();
        plane
            .acp
            .set_work_context(
                &session,
                &workspace,
                Some(&acp::SessionWorkContext {
                    project_id: "p".into(),
                    task_id: id,
                    run_id: Some(run),
                }),
            )
            .await
            .unwrap();
        let original = plane.store.get(id).await.unwrap();
        assert_eq!(original.current.status, Status::Unknown);
        let import =
            |turn| plane.recover_chat_turn(id, run, original.version, session.clone(), turn);
        assert!(matches!(import(interrupted).await, Err(Error::Conflict(_))));
        let recovered = import(missed).await.unwrap();
        assert_eq!(recovered.status, TaskStatus::InReview);
        assert_eq!(recovered.current.status, Status::Succeeded);
        assert_eq!(recovered.current.candidate_turn_id, Some(first));
        assert_eq!(
            recovered.current.result.unwrap().assistant_text,
            "original candidate"
        );
        assert_eq!(recovered.current.turns.len(), 3);
        assert_eq!(recovered.current.turns[1].status, Status::Unknown);
        assert!(matches!(
            recovered.current.turns[2].origin,
            Some(TurnOrigin::Imported)
        ));
        let detail = plane.store.turn_detail(id, run, missed).await.unwrap();
        assert_eq!(detail.prompt, "verify output");
        let result = detail.result.unwrap();
        assert_eq!(result.assistant_text, "verified report");
        assert_eq!(result.diff_turn_id, Some(missed));
        assert!(import(missed).await.is_err());
        assert!(!plane.acp.get_session(&session).await.unwrap().summary.live);
    }

    #[tokio::test]
    async fn recovers_persisted_turn_after_restart_without_resubmitting() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let (store, input, session) = recovery_fixture(root).await;
        let turn = Uuid::new_v4();
        let previous = Uuid::new_v4();
        let id = Uuid::new_v4();
        let (task, _) = store.create(id, input).await.unwrap();
        // An already finished attempt from before task-owned diffs existed.
        let mut prior = Run::new(1);
        let prior_id = prior.id;
        prior.binding = Some(Binding {
            session_id: session.clone(),
            turn_id: previous,
        });
        prior
            .finish(
                Status::Succeeded,
                ExecutionResult {
                    touched_paths: vec!["result.md".into()],
                    ..Default::default()
                },
            )
            .unwrap();
        store
            .change(id, task.current.id, |task| {
                task.history.push(prior);
                task.current.attempt = 2;
                task.current.status = Status::Running;
                task.current.binding = Some(Binding {
                    session_id: session.clone(),
                    turn_id: turn,
                });
                Ok(())
            })
            .await
            .unwrap();
        drop(store);
        let storage = acp::AcpStorage::open(&root.join("acp.db")).await.unwrap();
        for (t, content) in [(previous, "earlier"), (turn, "latest")] {
            storage.append_event(&session, Some(&t.to_string()), "tool_call", &json!({
                "toolCallId":"edit","kind":"edit","status":"completed",
                "content":[{"type":"diff","path":"result.md","oldText":"old","newText":content}]
            })).await.unwrap();
        }
        for (kind, data) in [
            ("assistant_message", json!({"text":"recovered report"})),
            ("turn_end", json!({"stop_reason":"end_turn"})),
        ] {
            storage
                .append_event(&session, Some(&turn.to_string()), kind, &data)
                .await
                .unwrap();
        }
        drop(storage);
        let plane = ControlPlane::open(root, manager(root).await, CancellationToken::new())
            .await
            .unwrap();
        plane.resume_preparing().await;
        let recovered = plane.store.get(id).await.unwrap();
        assert_eq!(recovered.current.id, task.current.id);
        assert_eq!(recovered.current.status, Status::Succeeded);
        let result = recovered.current.result.unwrap();
        assert_eq!(result.assistant_text, "recovered report");
        assert_eq!(result.touched_paths, ["result.md"]);
        assert_eq!(result.diff_turn_id, Some(turn));
        // A later restart may have only an unfinished discussion on a closed task.
        // Recover its matching reply without promoting it into the reviewed attempt.
        let approved = plane
            .store
            .change(id, task.current.id, |task| {
                task.review(serde_json::from_value(json!({
                "version": task.version, "reviewer":"user", "decision":"accept", "note":"checked"
            }))?)
            })
            .await
            .unwrap();
        let question = Uuid::new_v4();
        let message = acp::InteractiveWorkTurn {
            session_id: &session,
            workspace_id: &approved.input.workspace_id,
            harness_id: approved.current.harness_id.as_deref().unwrap(),
            turn_id: question,
            model: None,
            prompt: "explain the report",
            create_goal: false,
            intent: Some(acp::TaskPromptIntent::Discussion),
            execution_policy: None,
        };
        plane
            .store
            .start_discussion(id, task.current.id, &message)
            .await
            .unwrap();
        assert!(plane.store.list(true).await.unwrap().is_empty());
        drop(plane);
        let storage = acp::AcpStorage::open(&root.join("acp.db")).await.unwrap();
        for (kind, data) in [
            ("assistant_message", json!({"text":"explanation only"})),
            ("turn_end", json!({"stop_reason":"end_turn"})),
        ] {
            storage
                .append_event(&session, Some(&question.to_string()), kind, &data)
                .await
                .unwrap();
        }
        drop(storage);
        let plane = ControlPlane::open(root, manager(root).await, CancellationToken::new())
            .await
            .unwrap();
        let closed = plane.store.get(id).await.unwrap();
        assert_eq!(closed.status, TaskStatus::Done);
        assert_eq!(closed.version, approved.version);
        assert_eq!(json!(closed.current), json!(approved.current));
        assert_eq!(closed.discussions[0].status, Status::Succeeded);
        assert_eq!(closed.discussions[0].reply_preview, "explanation only");
        plane.acp.delete_session(&session).await.unwrap();
        for (run, t, content) in [
            (prior_id, previous, "earlier"),
            (task.current.id, turn, "latest"),
        ] {
            let diff = plane.store.turn_diff(id, run, t).await.unwrap();
            assert_eq!(diff.edits[0]["content"][0]["newText"], content);
        }
        assert!(plane.store.list(true).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn restart_never_launches_a_preparing_run_for_a_paused_parent() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        let parent = Uuid::new_v4();
        let task = Uuid::new_v4();
        store.seed_project().await;
        store
            .create(
                parent,
                serde_json::from_value(json!({
                    "project_id":"p","description":"study"
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        store
            .create(
                task,
                Input {
                    parent_id: Some(parent),
                    ..input()
                },
            )
            .await
            .unwrap();
        store
            .command(
                parent,
                serde_json::from_value(json!({
                    "version":1,"reviewer":"user","action":{"kind":"pause"}
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        drop(store);
        let plane = ControlPlane::open(
            dir.path(),
            manager(dir.path()).await,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        let recovered = plane.store.get(task).await.unwrap();
        assert_eq!(recovered.current.status, Status::Failed);
        assert!(recovered.current.binding.is_none());
        assert!(plane.store.list(true).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn reopening_dispatch_without_evidence_blocks_only_that_task() {
        let dir = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let (task, _) = store.create(id, input()).await.unwrap();
        let run = task.current.id;
        store
            .change(id, run, |task| {
                task.current.status = Status::Dispatching;
                task.current.binding = Some(Binding {
                    session_id: "missing".into(),
                    turn_id: Uuid::new_v4(),
                });
                Ok(())
            })
            .await
            .unwrap();
        drop(store);
        let acp = manager(dir.path()).await;
        let plane = ControlPlane::open(dir.path(), acp, CancellationToken::new())
            .await
            .unwrap();
        plane.resume_preparing().await;
        let recovered = plane.store.get(id).await.unwrap();
        assert_eq!(recovered.current.id, run);
        assert_eq!(recovered.current.status, Status::Unknown);
        assert!(matches!(
            plane.store.change(id, run, Task::retry).await,
            Err(Error::Conflict(_))
        ));
        let (other, _) = plane.store.create(Uuid::new_v4(), input()).await.unwrap();
        assert_eq!(other.current.status, Status::Preparing);
        assert_eq!(plane.store.list(true).await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn followups_recheck_session_reservations_and_recover_only_the_active_turn() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let id = Uuid::new_v4();
        let run = store.create(id, input()).await.unwrap().0.current.id;
        let register = |turn_id| {
            store.register_turn(id, run, "message", TurnOrigin::Chat, move |task| {
                task.current.binding = Some(Binding {
                    session_id: "missing".into(),
                    turn_id,
                });
                task.current.status = Status::Running;
                Ok(())
            })
        };
        let first = Uuid::new_v4();
        register(first).await.unwrap();
        store
            .finish_turn(
                id,
                run,
                first,
                ExecutionResult {
                    stop_reason: Some("end_turn".into()),
                    assistant_text: "first report".into(),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let other = Uuid::new_v4();
        let busy = store.create(other, input()).await.unwrap().0.current.id;
        store
            .change(other, busy, |task| {
                task.current.claimed_session_id = Some("missing".into());
                Ok(())
            })
            .await
            .unwrap();
        let second = Uuid::new_v4();
        assert!(matches!(register(second).await, Err(Error::Conflict(_))));
        assert!(matches!(
            store.turn_detail(id, run, second).await,
            Err(Error::Missing)
        ));
        store.change(other, busy, Task::cancel).await.unwrap();
        // A different task preparing a new session is independent.
        let (parallel, _) = store.create(Uuid::new_v4(), input()).await.unwrap();
        register(second).await.unwrap();
        // A delayed tool request from the previous turn cannot mutate this turn's branch.
        let child = Input {
            parent_id: Some(id),
            title: "late child".into(),
            ..Default::default()
        };
        assert!(matches!(
            store
                .create_scoped(
                    Uuid::new_v4(),
                    child,
                    Some(store::WorkerBranch::Execution {
                        owner: id,
                        run,
                        turn: first,
                    })
                )
                .await,
            Err(Error::Conflict(_))
        ));
        assert!(matches!(
            store
                .finish_turn(id, run, first, ExecutionResult::default(), None)
                .await,
            Err(Error::Conflict(_))
        ));
        drop(store);
        let plane = ControlPlane::open(
            dir.path(),
            manager(dir.path()).await,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        let task = plane.store.get(id).await.unwrap();
        assert_eq!(task.current.status, Status::Unknown);
        assert_eq!(task.current.turns.len(), 2);
        assert_eq!(task.current.turns[0].status, Status::Succeeded);
        assert_eq!(task.current.turns[1].status, Status::Unknown);
        assert_eq!(task.current.candidate_turn_id, Some(first));
        assert_eq!(task.current.result.unwrap().assistant_text, "first report");
        let other = plane.store.get(parallel.id).await.unwrap();
        assert_eq!(other.current.id, parallel.current.id);
        assert_eq!(other.current.status, Status::Preparing);
    }

    #[tokio::test]
    async fn preparing_cancellation_and_duplicate_completion_survive_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        let id = Uuid::new_v4();
        store.seed_project().await;
        let (task, _) = store.create(id, input()).await.unwrap();
        let run = task.current.id;
        store.change(id, run, Task::cancel).await.unwrap();
        let retry = store.change(id, run, Task::retry).await.unwrap();
        let next = retry.current.id;
        store
            .change(id, next, |task| {
                task.current.status = Status::Dispatching;
                task.current
                    .finish(Status::Succeeded, ExecutionResult::default())
            })
            .await
            .unwrap();
        assert!(matches!(
            store
                .change(id, next, |task| task
                    .current
                    .finish(Status::Failed, ExecutionResult::default()))
                .await,
            Err(Error::Conflict(_))
        ));
        drop(store);
        let store = Store::open(dir.path()).await.unwrap();
        let task = store.get(id).await.unwrap();
        assert_eq!(task.history.len(), 1);
        assert_eq!(task.history[0].status, Status::Cancelled);
        assert_eq!(task.current.status, Status::Succeeded);
        assert!(store.list(true).await.unwrap().is_empty());
    }
}

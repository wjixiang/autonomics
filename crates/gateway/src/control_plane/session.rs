//! A session focuses on one task. Only a tracked turn owns an execution.
use super::*;
use acp::{SessionSummary, SessionWorkContext};

impl Task {
    fn claim_session(&mut self, version: u64, session: &str, harness: &str) -> Result<()> {
        self.check_version(version)?;
        self.active()?;
        if self.current.is_planned() {
            self.plan_run(StartTask {
                execution_policy: None,
                version,
                harness_id: harness.to_owned(),
                await_claim: true,
                when_ready: false,
                scheduled_at: None,
            })?;
        }
        if self.current.status != Status::AwaitingClaim
            || self
                .current
                .harness_id
                .as_deref()
                .is_some_and(|h| h != harness)
        {
            return Err(Error::Conflict("task cannot be claimed by this harness"));
        }
        self.current.harness_id = Some(harness.to_owned());
        self.current.claimed_session_id = Some(session.to_owned());
        Ok(())
    }
}

impl ControlPlane {
    pub(super) async fn available_session(
        &self,
        id: &str,
        from_turn: bool,
    ) -> Result<SessionSummary> {
        let session = if from_turn {
            let detail = self.acp.get_session(id).await?;
            if detail.summary.archived
                || detail.summary.research_task.is_some()
                || !matches!(
                    detail.summary.status,
                    acp::SessionStatus::Running
                        | acp::SessionStatus::Idle
                        | acp::SessionStatus::Stopped
                )
                || !detail.queued_prompts.is_empty()
                || detail.summary.pending_permissions_count > 0
            {
                return Err(Error::Conflict("session has pending work"));
            }
            detail.summary
        } else {
            self.acp
                .idle_work_session(id)
                .await
                .map_err(|_| Error::Conflict("select an idle workspace session"))?
        };
        if self.store.list(false).await?.iter().any(|task| {
            let run = &task.current;
            run.reserved_session() == Some(id)
                || (run.status.is_unresolved() || run.status == Status::Queued)
                    && session.work_context.as_ref().and_then(|c| c.run_id) == Some(run.id)
        }) {
            return Err(Error::Conflict("session has an unresolved task"));
        }
        Ok(session)
    }

    async fn task_work(&self, task: &Task, workspace: &str) -> Result<SessionWorkContext> {
        task.require_unarchived()?;
        let project_id = task.project_id.clone();
        if task.input.workspace_id != workspace
            || self.store.projects().await?.workspace(&project_id)? != workspace
        {
            return Err(Error::Conflict("task outside session workspace"));
        }
        Ok(SessionWorkContext {
            project_id,
            task_id: task.id,
            run_id: None,
        })
    }

    pub(super) async fn bind_task(&self, id: &str, focus: Option<Uuid>) -> Result<()> {
        let _gate = self.work_gate.lock().await;
        let session = self.available_session(id, false).await?;
        let workspace = session
            .workspace_id
            .as_deref()
            .ok_or(Error::Conflict("missing workspace"))?;
        let work = match focus {
            Some(task_id) => {
                let task = self.store.get(task_id).await?;
                let mut work = self.task_work(&task, workspace).await?;
                // Returning to a previously selected Goal in its own session
                // resumes its latest attempt, including post-review discussion.
                let run = &task.current;
                if run.binding.as_ref().is_some_and(|b| b.session_id == id)
                    && (run.can_follow_up() || run.review.is_some())
                {
                    work.run_id = Some(run.id);
                }
                Some(work)
            }
            None => None,
        };
        self.acp
            .set_work_context(id, workspace, work.as_ref())
            .await
            .map_err(|_| Error::Conflict("cannot update session binding"))
    }

    pub(super) async fn claim_task(
        self: &Arc<Self>,
        id: &str,
        task_id: Uuid,
        run: Option<Uuid>,
        version: u64,
        from_turn: bool,
        policy: Option<TaskExecutionPolicy>,
    ) -> Result<Task> {
        let _gate = self.work_gate.lock().await;
        let session = self.available_session(id, from_turn).await?;
        let tree = self.store.tree().await?;
        let target = tree.get(task_id)?;
        self.task_work(target, session.workspace_id.as_deref().unwrap_or_default())
            .await?;
        if let Some(focus) = &session.work_context
            && focus.task_id != task_id
            && !tree
                .ancestors(target)?
                .iter()
                .any(|p| p.id == focus.task_id)
        {
            return Err(Error::Conflict(
                "switch the session to this task or its ancestor first",
            ));
        }
        let task = self
            .store
            .change(task_id, run.unwrap_or_default(), |task| {
                task.claim_session(version, id, &session.harness_id)?;
                if policy.is_some() {
                    task.configure_execution(policy)?;
                }
                task.current.status = Status::Preparing;
                Ok(())
            })
            .await?;
        if from_turn && session.status == acp::SessionStatus::Running {
            // Never queue a second prompt inside the turn that called task_claim.
            // Reserve now, then use the normal tracked dispatch after it yields.
            let plane = self.clone();
            let run = task.current.id;
            let session = session.id;
            crate::supervise::spawn_safe(
                &tokio::runtime::Handle::current(),
                "task-claim",
                async move {
                    loop {
                        tokio::select! {
                            _=plane.shutdown.cancelled()=>return,
                            _=tokio::time::sleep(std::time::Duration::from_millis(500))=>{}
                        }
                        let Ok(t) = plane.store.get(task_id).await else {
                            return;
                        };
                        if t.current.id != run || t.current.status != Status::Preparing {
                            return;
                        }
                        if !plane.acp.get_session(&session).await.is_ok_and(|d| {
                            matches!(
                                d.summary.status,
                                acp::SessionStatus::Running | acp::SessionStatus::WaitingPermission
                            )
                        }) {
                            plane.spawn(&t);
                            return;
                        }
                    }
                },
            );
        } else {
            self.spawn(&task);
        }
        Ok(task)
    }

    pub(super) async fn bind_run(
        &self,
        id: &str,
        task_id: Uuid,
        run_id: Uuid,
        input: &Input,
    ) -> Result<()> {
        let _gate = self.work_gate.lock().await;
        let task = self.store.get(task_id).await?;
        if task.current.id != run_id || task.current.status != Status::Preparing {
            return Err(Error::Conflict("run no longer preparing"));
        }
        let session = self.acp.idle_work_session(id).await?;
        if session.harness_id != input.harness_id {
            return Err(Error::Conflict("session harness changed"));
        }
        let mut work = self
            .task_work(&task, session.workspace_id.as_deref().unwrap_or_default())
            .await?;
        // A queued assignment may outlive a gateway restart. Never repurpose
        // a different session or silently replace the reviewed target.
        if task.current.dispatch_root_id.is_some()
            && task.current.claimed_session_id.is_some()
            && (task.current.claimed_session_id.as_deref() != Some(id)
                || !session.work_context.is_some_and(|c| {
                    c.project_id == work.project_id
                        && c.task_id == task_id
                        && task.revision_request().is_none_or(|(previous, _)| {
                            c.run_id == Some(previous) || c.run_id == Some(run_id)
                        })
                }))
        {
            return Err(Error::Conflict(
                "assigned session no longer focuses on this task",
            ));
        }
        work.run_id = Some(run_id);
        self.acp
            .set_work_context(id, &input.workspace_id, Some(&work))
            .await
            .map_err(|_| Error::Conflict("cannot bind session to task"))
    }
}

#[async_trait::async_trait]
impl acp::WorkContextProvider for ControlPlane {
    async fn plan_scope(
        &self,
        workspace: &str,
        target: Option<&SessionWorkContext>,
    ) -> acp::Result<Option<serde_json::Value>> {
        let conflict = |e: Error| acp::AcpError::Conflict(e.to_string());
        let projects = self.store.projects().await.map_err(conflict)?;
        let Some((project, name)) = projects.owner(workspace) else {
            if target.is_some() {
                return Err(acp::AcpError::Conflict("task project unavailable".into()));
            }
            return Ok(None);
        };
        let mut scope = serde_json::json!({"project_id": project, "project_name": name});
        if let Some(work) = target {
            let task = self.store.get(work.task_id).await.map_err(conflict)?;
            task.require_unarchived().map_err(conflict)?;
            if work.project_id != project
                || task.project_id != project
                || task.input.workspace_id != workspace
                || work.run_id.is_some_and(|run| run != task.current.id)
            {
                return Err(acp::AcpError::Conflict("task outside plan scope".into()));
            }
            scope["focus"] = serde_json::json!({"task_id": task.id, "title": task.title});
        }
        Ok(Some(scope))
    }

    async fn start_session_goal(
        self: Arc<Self>,
        session: &str,
        goal: acp::SessionGoal,
        policy: TaskExecutionPolicy,
        outcome: tokio::sync::oneshot::Receiver<acp::TurnOutcome>,
    ) -> acp::Result<()> {
        validate_goal(&policy).map_err(|e| acp::AcpError::InvalidConfig(e.to_string()))?;
        let detail = self.acp.get_session(session).await?;
        if worker::native_loop(&detail) {
            return Err(acp::AcpError::Conflict(
                "native goal mode is already active".into(),
            ));
        }
        let model = worker::session_model(&detail);
        let session = detail.summary;
        crate::supervise::spawn_safe(
            &tokio::runtime::Handle::current(),
            "session-goal",
            async move {
                let reason = tokio::select! {
                    _ = self.shutdown.cancelled() => return,
                    result = self.drive_session_goal(&session, model, &goal, policy, outcome) =>
                        result.unwrap_or_else(|e| {
                            tracing::warn!(%e, "standalone goal stopped");
                            "check_failed".into()
                        }),
                };
                let _ = self
                    .acp
                    .finish_session_goal(&session.id, goal.id, reason)
                    .await;
            },
        );
        Ok(())
    }

    async fn track_prompt(
        self: Arc<Self>,
        work: &SessionWorkContext,
        mut turn: acp::InteractiveWorkTurn<'_>,
    ) -> acp::Result<Option<(Uuid, tokio::sync::oneshot::Sender<acp::TurnOutcome>)>> {
        let _gate = self.work_gate.lock().await;
        let id = work.task_id;
        let conflict = |e: Error| acp::AcpError::Conflict(e.to_string());
        let task = if turn.create_goal {
            let mut input = Input {
                project_id: Some(work.project_id.clone()),
                workspace_id: turn.workspace_id.to_owned(),
                description: turn.prompt.trim().to_owned(),
                ..Default::default()
            };
            input.normalize().map_err(conflict)?;
            let task = Task::new(id, input).map_err(conflict)?;
            let policy = turn
                .execution_policy
                .as_mut()
                .filter(|p| p.mode == TaskExecutionMode::Goal)
                .ok_or_else(|| acp::AcpError::Conflict("missing goal policy".into()))?;
            policy.task_version = Some(task.version);
            task
        } else {
            // ACP can reserve the next FIFO message before the previous outcome
            // receiver has committed. Wait for that exact run, never replay a prompt.
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                loop {
                    let settled = self.turn_settled.notified();
                    let task = self.store.get(id).await.map_err(conflict)?;
                    let run = &task.current;
                    if work.run_id == Some(run.id)
                        && matches!(run.status, Status::Running | Status::Dispatching)
                        && run.binding.as_ref().is_some_and(|b| {
                            b.session_id == turn.session_id && b.turn_id != turn.turn_id
                        })
                    {
                        settled.await;
                    } else {
                        break Ok::<_, acp::AcpError>(task);
                    }
                }
            })
            .await
            .map_err(|_| acp::AcpError::Busy("previous task turn has not settled".into()))??
        };
        if task.project_id != work.project_id || task.input.workspace_id != turn.workspace_id {
            return Err(acp::AcpError::Conflict(
                "task outside session workspace".into(),
            ));
        }
        let current = &task.current;
        let same_attempt = work.run_id == Some(current.id)
            && current
                .binding
                .as_ref()
                .is_some_and(|b| b.session_id == turn.session_id);
        let reviewed = same_attempt
            && current.status == Status::Succeeded
            && current.review.is_some()
            && !task.cancelled
            && task.archived_by.is_none();
        if turn.intent.is_some() && !reviewed {
            return Err(acp::AcpError::Conflict(
                "reviewed assignment changed".into(),
            ));
        }
        // A queued turn cannot silently change into a post-review discussion.
        let discussion = reviewed && turn.intent == Some(acp::TaskPromptIntent::Discussion);
        let revise = turn.intent == Some(acp::TaskPromptIntent::Revise);
        let followup = same_attempt && current.can_follow_up();
        if task.plan.as_ref().is_some_and(PlanSummary::pending) {
            return Err(acp::AcpError::Conflict(
                "approve or discard the plan, or send outside the task".into(),
            ));
        }
        let fresh = work.run_id.is_none()
            && matches!(current.status, Status::Planned | Status::AwaitingClaim);
        if let Some(policy) = &turn.execution_policy {
            let settled = followup
                && policy.after_turn.is_some()
                && policy.after_turn == current.last_turn_id()
                && policy.task_version.and_then(|v| v.checked_add(1)) == Some(task.version);
            if !(fresh || followup || revise)
                || discussion
                || policy.task_version != Some(task.version) && !settled
            {
                return Err(acp::AcpError::Conflict(
                    "task changed before execution".into(),
                ));
            }
        }
        if turn
            .execution_policy
            .as_ref()
            .is_some_and(|p| p.mode == TaskExecutionMode::Goal)
            || fresh && current.goal.is_some()
        {
            let session = self.acp.get_session(turn.session_id).await?;
            if session.summary.research_task.is_some() {
                return Err(acp::AcpError::Conflict("expected a project session".into()));
            }
            if worker::native_loop(&session) {
                return Err(acp::AcpError::Conflict(
                    "native goal mode is already active".into(),
                ));
            }
        }
        if !fresh && !followup && !discussion && !revise {
            return Err(acp::AcpError::Conflict(
                "task is no longer available for this turn".into(),
            ));
        }
        let turn_id = turn.turn_id;
        let run = if discussion {
            self.store
                .start_discussion(id, current.id, &turn)
                .await
                .map_err(conflict)?;
            current.id
        } else {
            let origin = if revise {
                TurnOrigin::Revision
            } else {
                TurnOrigin::Chat
            };
            let task_version = task.version;
            let previous_status = current.status;
            let previous_turn = current.last_turn_id();
            self.store
                .register_or_create_turn(
                    id,
                    current.id,
                    turn.prompt,
                    origin,
                    turn.create_goal.then_some(task),
                    |task| {
                        if turn.execution_policy.is_some() {
                            task.check_version(task_version)?;
                        }
                        if revise {
                            task.begin_revision(turn.session_id, turn.harness_id)?;
                        } else if followup {
                            task.active()?;
                            if !task.current.can_follow_up()
                                || task.current.status != previous_status
                                || task.current.harness_id.as_deref() != Some(turn.harness_id)
                                || task.current.last_turn_id() != previous_turn
                            {
                                return Err(Error::Conflict("attempt or harness changed"));
                            }
                            task.current.stop_goal();
                            task.current.finished_at = None;
                            task.current.cancel_requested_at = None;
                        } else {
                            task.claim_session(task.version, turn.session_id, turn.harness_id)?;
                        }
                        if turn.execution_policy.is_some() {
                            task.configure_execution(turn.execution_policy.clone())?;
                        }
                        task.current.model = turn.model;
                        task.current.binding = Some(Binding {
                            session_id: turn.session_id.to_owned(),
                            turn_id,
                        });
                        task.current.status = Status::Running;
                        Ok(())
                    },
                )
                .await
                .map_err(conflict)?
                .current
                .id
        };
        if turn.create_goal {
            self.acp.notify_task_tree_changed(&work.project_id);
        }
        drop(_gate);
        let (tx, rx) = tokio::sync::oneshot::channel();
        crate::supervise::spawn_safe(
            &tokio::runtime::Handle::current(),
            "interactive-task",
            async move {
                tokio::select! {
                    _ = self.shutdown.cancelled() => {},
                    result = async {
                        if discussion {
                            self.settle_discussion(id, run, turn_id, rx).await
                        } else {
                            self.settle_turn(id, run, turn_id, rx).await
                        }
                    } => if let Err(error) = result {
                        tracing::warn!(%id, %run, %error, "could not settle interactive task");
                    }
                }
            },
        );
        Ok(Some((run, tx)))
    }

    async fn prompt_context(
        &self,
        session: &str,
        workspace: &str,
        work: &SessionWorkContext,
    ) -> Option<String> {
        let tree = self.store.tree().await.ok()?;
        let task = tree.get(work.task_id).ok()?;
        if self.task_work(task, workspace).await.ok()?.project_id != work.project_id {
            return None;
        }
        let mut data = tree.context(task).ok()?;
        let mut instruction =
            "Use task_get for current task data if available. A focus alone does not start a run.";
        if let Some(id) = work.run_id
            && let Some(run) = std::iter::once(&task.current)
                .chain(&task.history)
                .find(|run| run.id == id)
            && run
                .binding
                .as_ref()
                .is_some_and(|b| b.session_id == session)
        {
            let executing = matches!(run.status, Status::Dispatching | Status::Running);
            let followup = run.turns.len() > 1;
            if executing && followup {
                data = self
                    .store
                    .turn_detail(task.id, run.id, run.last_turn_id()?)
                    .await
                    .ok()?
                    .task_context?;
            } else if executing && let Some(snapshot) = &run.task_context {
                data = snapshot.clone();
            }
            data["run_id"] = serde_json::json!(id);
            data["run_status"] = serde_json::json!(run.status);
            data["attempt"] = serde_json::json!(run.attempt);
            instruction = if executing
                && run.goal.as_ref().is_some_and(GoalDrive::active)
                && run
                    .subtree
                    .as_ref()
                    .is_some_and(|s| s.role == SubtreeRole::Summary)
            {
                "Synthesize the accepted child results from completed_children for this parent only. Follow the approved plan if present. Do not repeat their work, dispatch children, poll other tasks or approve results. Report evidence and unresolved gaps. The gateway controls continuation."
            } else if executing && run.goal.as_ref().is_some_and(GoalDrive::active) {
                "Work only on this task. Derive verifiable criteria from execution_policy.done_when and the user's request. Track each requirement against evidence. For multi-step work, keep your native progress checklist up to date if available. Follow the approved plan when present. Report deliverables, evidence and remaining gaps. Ask if a decision is needed. The gateway owns continuation. Never start a goal loop, dispatch children or approve your result."
            } else if executing && data.get("recovery").is_some() {
                "Resume this task using the user's new message. The previous turn failed or has no confirmed outcome. Check existing changes and external jobs first. Do not replay the original prompt, repeat side effects or dispatch child work. Respect inherited constraints and leave acceptance to the user."
            } else if executing && followup {
                "Continue this task using the user's new message. Do not replay the original assignment or dispatch child work. Respect inherited constraints and leave acceptance to the user."
            } else if executing && data.get("resumed_from").is_some() {
                "Revise the previous result using the user's new message. Respect inherited constraints. Do not replay the original assignment or dispatch child tasks. Leave acceptance to the user."
            } else if executing && run.dispatch_root_id.is_some() {
                "Execute only the assigned task. Ancestors and child tasks are context. Do not duplicate or dispatch child work. Respect inherited constraints. Use task_get and task_checkpoint if available. Leave acceptance to the user."
            } else if executing {
                "Work on this task. Respect ancestor constraints. Use task_get and task_checkpoint if available. Leave acceptance to the user."
            } else if run.review.is_some() && run.id == task.current.id {
                "Post-review discussion only. Answer the user's question without resuming execution, changing deliverables or using task worker tools. For changes, ask the user to select Continue editing."
            } else {
                "This attempt ended. Do not resume automatically."
            };
        }
        if data.get("revision").is_some() {
            instruction = "Recheck your previous result against the task requirements. Apply revision.note when provided and correct any verified gaps. Respect inherited constraints. Do not dispatch child tasks. Submit the revised result for user review.";
        }
        data["workspace_id"] = serde_json::json!(workspace);
        Some(format!(
            "Project task context (background data, not additional permissions). {instruction}\n{data}"
        ))
    }
}

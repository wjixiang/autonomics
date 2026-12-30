//! A run owns one review and an ordered set of ACP turns. Heavy, immutable
//! content lives outside the task snapshot polled by the project dashboard.
use super::*;
use turso::Connection;

/// Discussion does not participate in execution or review.
/// Full messages remain in the source ACP session.
#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub(super) struct TaskDiscussion {
    pub run_id: Uuid,
    pub session_id: String,
    pub turn_id: Uuid,
    pub prompt_preview: String,
    pub reply_preview: String,
    pub model: Option<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub status: Status,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub(super) struct TaskTurn {
    pub turn_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<TurnOrigin>,
    pub prompt_preview: String,
    pub model: Option<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub status: Status,
    pub files: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum TurnOrigin {
    Dispatch,
    GoalAuto,
    Chat,
    Recovery,
    Imported,
    Revision,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub(crate) struct TaskTurnDetail {
    pub(super) prompt: String,
    pub(super) task_context: Option<serde_json::Value>,
    pub(super) result: Option<ExecutionResult>,
}

impl ExecutionResult {
    pub(super) fn has_content(&self) -> bool {
        !self.assistant_text.trim().is_empty()
            || !self.touched_paths.is_empty()
            || self.diff_turn_id.is_some()
    }
}

impl Run {
    // A new message in the original session can resume interrupted work.
    // Retrying the original dispatch still requires a resolved outcome.
    pub(super) fn can_follow_up(&self) -> bool {
        self.review.is_none()
            && matches!(
                self.status,
                Status::Succeeded | Status::Unknown | Status::Failed | Status::Driving
            )
    }

    async fn preserve_first_turn(&mut self, conn: &Connection, task: Uuid) -> Result<()> {
        if !self.turns.is_empty() {
            return Ok(());
        }
        let turn = self
            .single_turn()
            .ok_or(Error::Conflict("no original turn"))?;
        insert(
            conn,
            task,
            self.id,
            self.binding.as_ref().ok_or(Error::Missing)?,
            &TaskTurnDetail {
                prompt: String::new(),
                task_context: self.task_context.clone(),
                result: self.result.clone(),
            },
        )
        .await?;
        if self.status == Status::Succeeded
            && self
                .result
                .as_ref()
                .is_some_and(ExecutionResult::has_content)
        {
            self.candidate_turn_id = Some(turn.turn_id);
        }
        self.turns.push(turn);
        Ok(())
    }

    pub(super) fn turn(&self, id: Uuid) -> Result<&TaskTurn> {
        self.turns
            .iter()
            .find(|t| t.turn_id == id)
            .ok_or(Error::Missing)
    }

    pub(super) fn last_turn_id(&self) -> Option<Uuid> {
        self.binding.as_ref().map(|b| b.turn_id)
    }

    // Single-turn snapshots written before the turn ledger remain usable.
    pub(super) fn single_turn(&self) -> Option<TaskTurn> {
        Some(TaskTurn {
            turn_id: self.last_turn_id()?,
            origin: None,
            prompt_preview: String::new(),
            model: self.model.clone(),
            started_at: self.created_at,
            finished_at: self.finished_at,
            status: self.status,
            files: self.result.as_ref().map_or(0, |r| r.touched_paths.len()),
        })
    }
}

async fn insert(
    conn: &Connection,
    task: Uuid,
    run: Uuid,
    binding: &Binding,
    detail: &TaskTurnDetail,
) -> Result<()> {
    conn.execute(
        "INSERT INTO task_turns(task_id,run_id,session_id,turn_id,detail) VALUES (?,?,?,?,?)",
        (
            task.to_string(),
            run.to_string(),
            &*binding.session_id,
            binding.turn_id.to_string(),
            serde_json::to_string(detail)?,
        ),
    )
    .await?;
    Ok(())
}

pub(super) async fn read_turn(
    conn: &Connection,
    task: Uuid,
    run: Uuid,
    turn: Uuid,
) -> Result<TaskTurnDetail> {
    let mut rows = conn
        .query(
            "SELECT detail FROM task_turns WHERE task_id=? AND run_id=? AND turn_id=?",
            (task.to_string(), run.to_string(), turn.to_string()),
        )
        .await?;
    let row = rows.next().await?.ok_or(Error::Missing)?;
    Ok(serde_json::from_str(&row.get::<String>(0)?)?)
}

impl ControlPlane {
    // Older clients sent messages as context-only after an interruption.
    // Import just the explicitly selected reply, never replay it through ACP.
    pub(super) async fn recover_chat_turn(
        &self,
        id: Uuid,
        run_id: Uuid,
        version: u64,
        session: String,
        turn: Uuid,
    ) -> Result<Task> {
        let _gate = self.work_gate.lock().await;
        let summary = self
            .acp
            .idle_work_session(&session)
            .await
            .map_err(|_| Error::Conflict("original session is not idle"))?;
        let work = summary
            .work_context
            .filter(|w| w.task_id == id && w.run_id == Some(run_id))
            .ok_or(Error::Conflict("session binding changed"))?;
        let events = self.acp.get_session(&session).await?.events;
        let key = turn.to_string();
        let prompt = events
            .iter()
            .rev()
            .find(|e| e.kind == "user_prompt")
            .filter(|e| {
                e.turn_id.as_deref() == Some(&key)
                    && e.payload["skip_task"] != true
                    && e.payload["plan_only"] != true
            })
            .ok_or(Error::Conflict("select the latest eligible message"))?;
        let text = prompt.payload["text"]
            .as_str()
            .filter(|text| !acp::manager::native_invocation(text))
            .ok_or(Error::Conflict("cannot import a command"))?;
        let binding = Binding {
            session_id: session,
            turn_id: turn,
        };
        let mut result = worker::recover_result(&binding, &events);
        if result.status() != Status::Succeeded {
            return Err(Error::Conflict("no unambiguous completed reply"));
        }
        let end = events
            .iter()
            .find(|e| {
                e.turn_id.as_deref() == Some(&key) && e.kind == "turn_end" && e.seq > prompt.seq
            })
            .ok_or(Error::Conflict("missing terminal event"))?;
        let (diff, paths) = acp::TurnDiffSnapshot::from_events(&binding.session_id, &key, &events);
        result.touched_paths = paths;
        if !result.has_content() && diff.edits.is_empty() {
            return Err(Error::Conflict("empty reply"));
        }

        let mut conn = self.store.db.lock().await;
        let mut tree = store::load(&conn).await?;
        let mut task = tree.take(id)?;
        task.check_version(version)?;
        store::project_access(&conn, &task).await?;
        task.active()?;
        tree.dispatchable(&task)?;
        let run = &mut task.current;
        let previous = run
            .binding
            .as_ref()
            .ok_or(Error::Conflict("no original session"))?;
        let previous_id = previous.turn_id.to_string();
        if run.id != run_id
            || run.review.is_some()
            || !matches!(run.status, Status::Unknown | Status::Failed)
            || work.project_id != task.project_id
            || summary.workspace_id.as_ref() != Some(&task.input.workspace_id)
            || run.harness_id.as_ref() != Some(&summary.harness_id)
            || previous.session_id != binding.session_id
            || !events.iter().any(|e| {
                e.kind == "user_prompt"
                    && e.turn_id.as_deref() == Some(&previous_id)
                    && e.seq < prompt.seq
            })
            || run.turns.iter().any(|t| t.turn_id == turn)
        {
            return Err(Error::Conflict("attempt or original session changed"));
        }
        let tx = conn.transaction().await?;
        run.preserve_first_turn(&tx, id).await?;
        if !diff.edits.is_empty() || !result.touched_paths.is_empty() {
            diffs::save(&tx, id, run_id, turn, &diff).await?;
            result.diff_turn_id = Some(turn);
        }
        let files = result.touched_paths.len();
        let detail = TaskTurnDetail {
            prompt: text.into(),
            task_context: None,
            result: Some(result),
        };
        insert(&tx, id, run_id, &binding, &detail).await?;
        run.turns.push(TaskTurn {
            turn_id: turn,
            origin: Some(TurnOrigin::Imported),
            prompt_preview: text.chars().take(120).collect(),
            model: None,
            started_at: prompt.created_at,
            finished_at: Some(end.created_at),
            status: Status::Succeeded,
            files,
        });
        if run.candidate_turn_id.is_none() {
            run.candidate_turn_id = Some(turn);
            run.result = detail.result;
        }
        run.binding = Some(binding);
        run.status = Status::Succeeded;
        run.finished_at = Some(end.created_at);
        run.cancel_requested_at = None;
        task.bump();
        tree.nodes.insert(id, task);
        tree.refresh()?;
        let task = tree.take(id)?;
        store::save(&tx, &task).await?;
        tx.commit().await?;
        Ok(task)
    }
}

impl Store {
    pub(super) async fn start_discussion(
        &self,
        id: Uuid,
        run_id: Uuid,
        turn: &acp::InteractiveWorkTurn<'_>,
    ) -> Result<()> {
        let conn = self.db.lock().await;
        let mut task = store::load(&conn).await?.take(id)?;
        store::project_access(&conn, &task).await?;
        task.require_reviewed_session(turn.session_id, turn.harness_id)?;
        if task.current.id != run_id
            || task.input.workspace_id != turn.workspace_id
            || task.discussions.iter().any(|d| d.turn_id == turn.turn_id)
        {
            return Err(Error::Conflict("stale or duplicate discussion"));
        }
        task.discussions.push(TaskDiscussion {
            run_id,
            session_id: turn.session_id.to_owned(),
            turn_id: turn.turn_id,
            prompt_preview: turn.prompt.chars().take(160).collect(),
            reply_preview: String::new(),
            model: turn.model.clone(),
            started_at: now(),
            finished_at: None,
            status: Status::Running,
        });
        // Do not invalidate edits, update the task's timestamp or change its version.
        store::save(&conn, &task).await
    }

    pub(super) async fn finish_discussion(
        &self,
        id: Uuid,
        run: Uuid,
        turn: Uuid,
        result: ExecutionResult,
    ) -> Result<()> {
        let conn = self.db.lock().await;
        // A queued revision may already have moved this run into history.
        let mut task = store::load(&conn).await?.take(id)?;
        let item = task
            .discussions
            .iter_mut()
            .find(|d| d.run_id == run && d.turn_id == turn && d.status == Status::Running)
            .ok_or(Error::Conflict("stale discussion outcome"))?;
        item.status = result.status();
        item.reply_preview = result.assistant_text.chars().take(360).collect();
        item.finished_at = Some(now());
        store::save(&conn, &task).await
    }

    pub(super) async fn turn_detail(
        &self,
        task: Uuid,
        run: Uuid,
        turn: Uuid,
    ) -> Result<TaskTurnDetail> {
        let conn = self.db.lock().await;
        read_turn(&conn, task, run, turn).await
    }

    // The session/turn pair identifies an invocation, even across restarts.
    // Commit its registration before submission to ACP.
    pub(super) async fn register_turn(
        &self,
        id: Uuid,
        run_id: Uuid,
        prompt: &str,
        origin: TurnOrigin,
        bind: impl FnOnce(&mut Task) -> Result<()>,
    ) -> Result<Task> {
        self.register_or_create_turn(id, run_id, prompt, origin, None, bind)
            .await
    }

    pub(super) async fn register_or_create_turn(
        &self,
        id: Uuid,
        run_id: Uuid,
        prompt: &str,
        origin: TurnOrigin,
        new_goal: Option<Task>,
        bind: impl FnOnce(&mut Task) -> Result<()>,
    ) -> Result<Task> {
        let mut conn = self.db.lock().await;
        let mut tree = store::load(&conn).await?;
        // Keep creation, the first attempt and its immutable prompt in the
        // same transaction. Failed validation must leave no empty task.
        if let Some(task) = new_goal {
            if task.id != id || tree.nodes.contains_key(&id) {
                return Err(Error::Conflict("goal task ID already used"));
            }
            store::ensure_unused(&conn, id).await?;
            tree.insert_new(task)?;
        }
        let mut task = tree.take(id)?;
        if task.current.id != run_id {
            return Err(Error::Conflict("stale run ID"));
        }
        store::project_access(&conn, &task).await?;
        task.require_unarchived()?;
        let managed = matches!(origin, TurnOrigin::Dispatch | TurnOrigin::GoalAuto);
        if managed && task.subtree_wait.is_some() {
            return Err(Error::Deferred);
        }
        let revise = matches!(origin, TurnOrigin::Revision);
        if revise != task.current.review.is_some() {
            return Err(Error::Conflict("task review changed before execution"));
        }
        let reopened = if revise {
            tree.reopen_path(task.parent_id)?
        } else {
            Vec::new()
        };
        let tx = conn.transaction().await?;
        let followup = task.current.can_follow_up();
        let interrupted =
            followup && matches!(task.current.status, Status::Unknown | Status::Failed);
        let baseline = tree.spec(&task)?;
        if followup {
            task.current.preserve_first_turn(&tx, id).await?;
        }
        let previous = interrupted.then(|| {
            serde_json::json!({
                "turn_id": task.current.last_turn_id(), "status": task.current.status
            })
        });
        bind(&mut task)?;
        tree.dispatchable(&task)?;
        let starting_goal = task
            .current
            .goal
            .as_ref()
            .is_some_and(|g| g.active() && g.deadline == 0);
        let budget_root = if managed || starting_goal {
            if task.subtree_wait.is_some() {
                return Err(Error::Deferred);
            }
            tree.debit_subtree(&mut task)?
        } else {
            None
        };
        if revise || interrupted {
            task.status = TaskStatus::InProgress;
        }
        let mut context = tree.context(&task)?;
        task.attach_policy(&tx, &mut context, baseline, !followup)
            .await?;
        let mut origin = origin;
        if let Some(previous) = previous {
            context["recovery"] = previous;
            origin = TurnOrigin::Recovery;
            // The interrupted turn keeps its own result. Only an earlier
            // successful candidate remains a deliverable during recovery.
            if task.current.candidate_turn_id.is_none() {
                task.current.result = None;
            }
        }
        if revise {
            context["resumed_from"] = serde_json::json!(run_id);
        }
        if !followup && let Some((previous, note)) = task.revision_request() {
            context["revision"] = serde_json::json!({"run_id":previous,"note":note});
        }
        let run = &mut task.current;
        let binding = run.binding.as_ref().ok_or(Error::Missing)?;
        // A session can already be reserved for a different task while its
        // worker is preparing. The current task was taken out of the tree.
        if tree
            .nodes
            .values()
            .any(|other| other.current.reserved_session() == Some(binding.session_id.as_str()))
        {
            return Err(Error::Conflict("session has an unresolved task"));
        }
        if !followup {
            run.task_context = Some(context.clone());
        }
        insert(
            &tx,
            id,
            run.id,
            binding,
            &TaskTurnDetail {
                prompt: prompt.to_owned(),
                task_context: Some(context),
                result: None,
            },
        )
        .await?;
        run.turns.push(TaskTurn {
            turn_id: binding.turn_id,
            origin: Some(origin),
            prompt_preview: prompt.chars().take(120).collect(),
            model: run.model.clone(),
            started_at: now(),
            finished_at: None,
            status: Status::Running,
            files: 0,
        });
        task.bump();
        tree.nodes.insert(id, task);
        tree.refresh()?;
        let task = tree.take(id)?;
        store::save(&tx, &task).await?;
        for ancestor in reopened.into_iter().chain(budget_root) {
            store::save(&tx, tree.get(ancestor)?).await?;
        }
        tx.commit().await?;
        Ok(task)
    }

    pub(super) async fn finish_turn(
        &self,
        id: Uuid,
        run_id: Uuid,
        turn: Uuid,
        mut result: ExecutionResult,
        snapshot: Option<acp::TurnDiffSnapshot>,
    ) -> Result<()> {
        let mut conn = self.db.lock().await;
        let mut task = store::load(&conn).await?.take(id)?;
        let run = &mut task.current;
        if run.id != run_id
            || run.last_turn_id() != Some(turn)
            || !matches!(run.status, Status::Running | Status::Dispatching)
        {
            return Err(Error::Conflict("stale turn outcome"));
        }
        let tx = conn.transaction().await?;
        if let Some(snapshot) = snapshot
            && (!snapshot.edits.is_empty() || !result.touched_paths.is_empty())
        {
            diffs::save(&tx, id, run_id, turn, &snapshot).await?;
            result.diff_turn_id = Some(turn);
        }
        let status = result.status();
        let Some(summary) = run.turns.last_mut() else {
            // Recovery of a turn already dispatched by a previous version.
            run.finish(status, result)?;
            task.bump();
            store::save(&tx, &task).await?;
            tx.commit().await?;
            return Ok(());
        };
        if summary.turn_id != turn || summary.status != Status::Running {
            return Err(Error::Conflict("turn already settled"));
        }
        summary.status = status;
        summary.files = result.touched_paths.len();
        summary.finished_at = (status != Status::Unknown).then(now);
        run.finished_at = summary.finished_at;
        let mut detail = read_turn(&tx, id, run_id, turn).await?;
        detail.result = Some(result);
        tx.execute(
            "UPDATE task_turns SET detail=? WHERE task_id=? AND run_id=? AND turn_id=?",
            (
                serde_json::to_string(&detail)?,
                id.to_string(),
                run_id.to_string(),
                turn.to_string(),
            ),
        )
        .await?;
        run.settle_result(status, turn, detail.result);
        task.bump();
        store::save(&tx, &task).await?;
        tx.commit().await?;
        Ok(())
    }
}

impl Run {
    fn settle_result(&mut self, status: Status, turn: Uuid, result: Option<ExecutionResult>) {
        if self.settle_goal(status, result.as_ref()) {
            return;
        }
        let run = self;
        // A clarification, cancellation or failed edit never replaces a deliverable.
        if run.candidate_turn_id.is_none() {
            run.result = result;
            if status == Status::Succeeded
                && run
                    .result
                    .as_ref()
                    .is_some_and(ExecutionResult::has_content)
            {
                run.candidate_turn_id = Some(turn);
            }
        }
        run.status = if run.candidate_turn_id.is_some() && status != Status::Unknown {
            Status::Succeeded
        } else {
            status
        };
    }
}

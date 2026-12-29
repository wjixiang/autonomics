//! A run owns one review and an ordered set of ACP turns. Heavy, immutable
//! content lives outside the task snapshot polled by the project dashboard.
use super::*;
use turso::Connection;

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
    Chat,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub(crate) struct TaskTurnDetail {
    pub(super) prompt: String,
    pub(super) task_context: Option<serde_json::Value>,
    pub(super) result: Option<ExecutionResult>,
}

impl ExecutionResult {
    fn has_content(&self) -> bool {
        !self.assistant_text.trim().is_empty()
            || !self.touched_paths.is_empty()
            || self.diff_turn_id.is_some()
    }
}

impl Run {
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

impl Store {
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
    // Commit its registration and workspace claim before submission to ACP.
    pub(super) async fn register_turn(
        &self,
        id: Uuid,
        run_id: Uuid,
        prompt: &str,
        bind: impl FnOnce(&mut Task) -> Result<()>,
    ) -> Result<Task> {
        let mut conn = self.db.lock().await;
        let mut tree = store::load(&conn).await?;
        let mut task = tree.take(id)?;
        if task.current.id != run_id {
            return Err(Error::Conflict("stale run ID"));
        }
        store::project_access(&conn, &task).await?;
        task.require_unarchived()?;
        tree.dispatchable(&task)?;
        let tx = conn.transaction().await?;
        let origin = if task.current.status == Status::Preparing {
            TurnOrigin::Dispatch
        } else {
            TurnOrigin::Chat
        };
        let followup = task.current.status == Status::Succeeded;
        if followup && task.current.turns.is_empty() {
            let old = &mut task.current;
            let turn = old
                .single_turn()
                .ok_or(Error::Conflict("no original turn"))?;
            insert(
                &tx,
                id,
                old.id,
                old.binding.as_ref().ok_or(Error::Missing)?,
                &TaskTurnDetail {
                    prompt: String::new(),
                    task_context: old.task_context.clone(),
                    result: old.result.clone(),
                },
            )
            .await?;
            if old
                .result
                .as_ref()
                .is_some_and(ExecutionResult::has_content)
            {
                old.candidate_turn_id = Some(turn.turn_id);
            }
            old.turns.push(turn);
        }
        bind(&mut task)?;
        let mut context = tree.context(&task)?;
        if !followup && let Some((previous, note)) = task.revision_request() {
            context["revision"] = serde_json::json!({"run_id":previous,"note":note});
        }
        let run = &mut task.current;
        let binding = run.binding.as_ref().ok_or(Error::Missing)?;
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
        // A clarification, cancellation or failed edit never replaces a deliverable.
        if run.candidate_turn_id.is_none() {
            run.result = detail.result;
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
        task.bump();
        store::save(&tx, &task).await?;
        tx.commit().await?;
        Ok(())
    }
}

//! Session bindings are durable pointers. The task store owns execution and acceptance.
use super::*;
use acp::{SessionSummary, SessionWorkContext};

impl ControlPlane {
    async fn idle_session(&self, id: &str) -> Result<SessionSummary> {
        self.acp
            .idle_work_session(id)
            .await
            .map_err(|_| Error::Conflict("select an idle workspace session"))
    }

    async fn available_session(&self, id: &str) -> Result<SessionSummary> {
        let session = self.idle_session(id).await?;
        if self.store.list(true).await?.iter().any(|task| {
            let run = &task.current;
            run.claimed_session_id.as_deref() == Some(id)
                || run.binding.as_ref().is_some_and(|b| b.session_id == id)
                || session.work_context.as_ref().and_then(|c| c.run_id) == Some(run.id)
        }) {
            return Err(Error::Conflict("session has an unresolved task"));
        }
        Ok(session)
    }

    async fn goal_work(&self, goal_id: Uuid, workspace: &str) -> Result<SessionWorkContext> {
        let goal = self.store.goal(goal_id).await?;
        goal.require_active()?;
        let project_id = goal
            .original
            .project_id
            .ok_or(Error::Conflict("goal has no project"))?;
        if self
            .store
            .projects(&self.acp)
            .await?
            .workspace(&project_id)?
            != workspace
        {
            return Err(Error::Conflict("goal outside session workspace"));
        }
        Ok(SessionWorkContext {
            project_id,
            goal_id,
            task_id: None,
            run_id: None,
        })
    }

    pub(super) async fn bind_goal(&self, id: &str, goal: Option<Uuid>) -> Result<()> {
        let _gate = self.work_gate.lock().await;
        let session = self.available_session(id).await?;
        let workspace = session
            .workspace_id
            .as_deref()
            .ok_or(Error::Conflict("missing workspace"))?;
        let work = match goal {
            Some(goal) => Some(self.goal_work(goal, workspace).await?),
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
        run: Uuid,
        version: u64,
    ) -> Result<Task> {
        let _gate = self.work_gate.lock().await;
        let session = self.available_session(id).await?;
        // Reserve the workspace and persist the intended session together before spawning.
        let task = self
            .store
            .change(task_id, run, |task| {
                task.check_version(version)?;
                if task.current.status != Status::AwaitingClaim {
                    return Err(Error::Conflict("task is not awaiting claim"));
                }
                check_session(&session, &task.input)?;
                task.current.claimed_session_id = Some(id.into());
                task.current.status = Status::Preparing;
                Ok(())
            })
            .await?;
        self.spawn(&task);
        Ok(task)
    }

    pub(super) async fn bind_run(
        &self,
        id: &str,
        task_id: Uuid,
        run_id: Uuid,
        input: &Input,
    ) -> Result<()> {
        let Some(goal) = input.goal_id else {
            return Ok(());
        };
        let _gate = self.work_gate.lock().await;
        let task = self.store.get(task_id).await?;
        if task.current.id != run_id || task.current.status != Status::Preparing {
            return Err(Error::Conflict("run no longer preparing"));
        }
        check_session(&self.idle_session(id).await?, input)?;
        let mut work = self.goal_work(goal, &input.workspace_id).await?;
        work.task_id = Some(task_id);
        work.run_id = Some(run_id);
        self.acp
            .set_work_context(id, &input.workspace_id, Some(&work))
            .await
            .map_err(|_| Error::Conflict("cannot bind session to task"))
    }
}

fn check_session(session: &SessionSummary, input: &Input) -> Result<()> {
    if session.workspace_id.as_ref() != Some(&input.workspace_id)
        || session.harness_id != input.harness_id
        || input.goal_id.is_none()
        || session
            .work_context
            .as_ref()
            .is_some_and(|work| Some(work.goal_id) != input.goal_id)
    {
        return Err(Error::Conflict(
            "session workspace, harness or goal does not match task",
        ));
    }
    Ok(())
}

#[async_trait::async_trait]
impl acp::WorkContextProvider for ControlPlane {
    async fn prompt_context(
        &self,
        session: &str,
        workspace: &str,
        work: &SessionWorkContext,
    ) -> Option<String> {
        let goal = self.store.goal(work.goal_id).await.ok()?;
        if goal.original.project_id.as_ref() != Some(&work.project_id)
            || self
                .store
                .projects(&self.acp)
                .await
                .ok()?
                .workspace(&work.project_id)
                .ok()?
                != workspace
        {
            return None;
        }
        let mut data = serde_json::json!({"goal":goal.agent_context(),"workspace_id":workspace});
        let mut instruction = "Use project_work for current project data if available.";
        if let Some(task_id) = work.task_id
            && let Ok(task) = self.store.get(task_id).await
            && task.input.goal_id == Some(work.goal_id)
            && task.input.workspace_id == workspace
            && let Some(run) = std::iter::once(&task.current)
                .chain(&task.history)
                .find(|run| Some(run.id) == work.run_id)
            && run
                .binding
                .as_ref()
                .is_some_and(|b| b.session_id == session)
        {
            data = serde_json::json!({
                "goal": run.goal_context, "workspace_id": workspace, "task_id": task_id,
                "run_id": run.id, "attempt": run.attempt, "status": run.status,
                "objective": task.input.objective,
                "checkpoint": run.checkpoint.as_ref().or(run.context.as_ref())
            });
            instruction = if matches!(run.status, Status::Dispatching | Status::Running) {
                "Work only on this task. Use project_work for the current version and project_checkpoint for progress if available. Leave acceptance to the user."
            } else {
                "This attempt has ended. Do not resume automatically."
            };
        }
        Some(format!(
            "Project session context (background data, not additional permissions). {instruction}\n{data}"
        ))
    }
}

use super::*;
use std::time::Duration;

impl ControlPlane {
    // Run once per Gateway, after recovery and after the MCP endpoint binds.
    pub(crate) fn start_scheduler(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let shutdown = self.shutdown.clone();
        let wake = self.schedule_changed.clone();
        crate::supervise::spawn_safe(
            &tokio::runtime::Handle::current(),
            "one-shot-tasks",
            async move {
                while !shutdown.is_cancelled() {
                    let delay = {
                        let Some(plane) = weak.upgrade() else { break };
                        match plane.tick().await {
                            Ok(delay) => delay,
                            Err(error) => {
                                tracing::error!(%error,"checking scheduled tasks failed");
                                Duration::from_secs(1)
                            }
                        }
                    };
                    tokio::select! {
                        _ = shutdown.cancelled() => break,
                        _ = wake.notified() => {},
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            },
        );
    }

    // The daemon owns this database exclusively. The pending phase + token
    // lives in the snapshot. Only the in-process lease disappears on restart.
    async fn launch_jobs(self: &Arc<Self>) -> Result<()> {
        let jobs = {
            let conn = self.store.db.lock().await;
            let mut rows = conn
                .query("SELECT id FROM tasks WHERE due_at=-1", ())
                .await?;
            let mut ids = vec![];
            while let Some(row) = rows.next().await? {
                if let Ok(id) = Uuid::parse_str(&row.get::<String>(0)?) {
                    ids.push(id);
                }
            }
            ids
        };
        if jobs.is_empty() {
            return Ok(());
        }
        let mut tree = self.store.tree().await?;
        for id in jobs {
            let Some(task) = tree.nodes.remove(&id) else {
                continue;
            };
            if task.subtree_wait.is_some() {
                continue;
            }
            let Some(token) = task.job() else { continue };
            if !self.jobs.lock().unwrap().insert((id, token)) {
                continue;
            }
            let plane = self.clone();
            crate::supervise::spawn_safe(
                &tokio::runtime::Handle::current(),
                "task-mode-job",
                async move {
                    let _lease = Lease(plane.clone(), id, token);
                    tokio::select! {
                        _=plane.shutdown.cancelled()=>{},
                        result=plane.run_job(&task,token)=>if let Err(err)=result {
                            tracing::warn!(%id,%err,"task mode job failed");
                        }
                    }
                },
            );
        }
        Ok(())
    }

    async fn run_job(&self, task: &Task, token: Uuid) -> Result<()> {
        if let Some(plan) = &task.plan
            && plan.status == PlanStatus::Generating
        {
            let output = self.generate_plan(task, plan).await;
            return self.finish_plan(task.id, token, output).await;
        }
        if let Err(error) = self.drive_goal(task, token).await {
            if matches!(error, Error::Deferred) {
                return Ok(());
            }
            if self
                .store
                .get(task.id)
                .await
                .is_ok_and(|t| t.job() == Some(token) && t.subtree_wait.is_none())
            {
                tracing::warn!(%error,"suspending automated task");
                let reason = if task
                    .current
                    .goal
                    .as_ref()
                    .is_some_and(|g| g.phase == GoalPhase::Checking)
                {
                    "check_failed"
                } else {
                    "session_unavailable"
                };
                self.pause_job(task, token, reason).await?;
            }
        }
        // A check can pause or submit the result without another ACP turn.
        self.acp.notify_task_tree_changed(&task.project_id);
        Ok(())
    }

    async fn tick(self: &Arc<Self>) -> Result<Duration> {
        let draining = self.draining.read().await;
        if *draining {
            return Ok(Duration::from_secs(30));
        }
        self.launch_jobs().await?;
        let at = now();
        for (id, run) in self.store.due(at, false).await? {
            if self.shutdown.is_cancelled() {
                break;
            }
            // Recheck the run, dependencies and ancestors under the store lock.
            // Only the transition to Preparing clears this task's deadline.
            match self
                .store
                .change(id, run, |task| {
                    if task.current.status != Status::Queued
                        && (task.current.status != Status::Scheduled
                            || task.current.scheduled_at.is_none_or(|due| due > now()))
                    {
                        return Err(Error::Conflict("no longer due"));
                    }
                    task.current.status = Status::Preparing;
                    Ok(())
                })
                .await
            {
                Ok(task) => self.spawn(&task),
                Err(Error::Conflict(_) | Error::Missing) => {}
                Err(error) => return Err(error),
            }
        }
        // Bound the wait for wall clock changes and avoid spinning on blocked work.
        let delay = match self.store.next_deadline().await? {
            Some(next) => match next.saturating_sub(now()) {
                ..=0 => 500,
                ms => ms.min(30_000),
            },
            None => 30_000,
        };
        Ok(Duration::from_millis(delay as u64))
    }
}

struct Lease(Arc<ControlPlane>, Uuid, Uuid);
impl Drop for Lease {
    fn drop(&mut self) {
        self.0.jobs.lock().unwrap().remove(&(self.1, self.2));
        self.0.schedule_changed.notify_one();
    }
}

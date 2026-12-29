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

    async fn tick(self: &Arc<Self>) -> Result<Duration> {
        let at = now();
        for (id, run) in self.store.due(at, false).await? {
            if self.shutdown.is_cancelled() {
                break;
            }
            // Recheck under the store lock. The write that clears due_at also
            // claims the workspace. A busy workspace or paused ancestor leaves
            // the deadline untouched for a later pass.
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

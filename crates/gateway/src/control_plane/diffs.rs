//! Immutable per-turn file evidence. Keep the heavy payload out of the
//! five-second project poll and independent of the ACP session's lifetime.
use super::*;
use acp::TurnDiffSnapshot;
use turso::Connection;

pub(super) async fn save(
    conn: &Connection,
    task: Uuid,
    run: Uuid,
    turn: Uuid,
    snapshot: &TurnDiffSnapshot,
) -> Result<()> {
    conn.execute(
        "INSERT INTO task_turn_diffs(task_id,run_id,turn_id,snapshot) VALUES (?,?,?,?)",
        (
            task.to_string(),
            run.to_string(),
            turn.to_string(),
            serde_json::to_string(snapshot)?,
        ),
    )
    .await?;
    Ok(())
}

impl Store {
    pub(super) async fn turn_diff(
        &self,
        task: Uuid,
        run: Uuid,
        turn: Uuid,
    ) -> Result<TurnDiffSnapshot> {
        let conn = self.db.lock().await;
        let mut rows = conn
            .query(
                "SELECT snapshot FROM task_turn_diffs WHERE task_id=? AND run_id=? AND turn_id=?",
                (task.to_string(), run.to_string(), turn.to_string()),
            )
            .await?;
        let row = rows.next().await?.ok_or(Error::Missing)?;
        Ok(serde_json::from_str(&row.get::<String>(0)?)?)
    }
}

impl ControlPlane {
    // Upgrade existing attempts before sessions can be deleted. Do not hold
    // the task database lock while reading the independent ACP journal.
    pub(super) async fn backfill_turn_diffs(&self) -> Result<()> {
        let mut saved = std::collections::HashSet::new();
        {
            let conn = self.store.db.lock().await;
            let mut rows = conn
                .query("SELECT run_id,turn_id FROM task_turn_diffs", ())
                .await?;
            while let Some(row) = rows.next().await? {
                saved.insert((row.get::<String>(0)?, row.get::<String>(1)?));
            }
        }
        for task in self.store.list(false).await? {
            for run in std::iter::once(&task.current).chain(&task.history) {
                let Some(binding) = &run.binding else {
                    continue;
                };
                let single = run.turns.is_empty().then(|| run.single_turn()).flatten();
                for turn in run.turns.iter().chain(single.iter()) {
                    if turn.files == 0
                        || saved.contains(&(run.id.to_string(), turn.turn_id.to_string()))
                    {
                        continue;
                    }
                    let snapshot = self
                        .acp
                        .stored_turn_diff(
                            &task.input.workspace_id,
                            &binding.session_id,
                            &turn.turn_id.to_string(),
                        )
                        .await;
                    match snapshot {
                        Ok(Some(diff)) => {
                            let conn = self.store.db.lock().await;
                            save(&conn, task.id, run.id, turn.turn_id, &diff).await?;
                        }
                        Ok(None) => (),
                        Err(error) => {
                            tracing::warn!(%error, turn=%turn.turn_id,"cannot recover task diff")
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

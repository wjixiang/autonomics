//! The daemon owns the state directory exclusively. Serialize read/modify/write
//! on one connection and commit a task, its attempts and workspace claim in
//! one SQL statement. No database lock is held across calls to ACP.
use super::*;
use turso::Connection;

pub(super) struct Store(tokio::sync::Mutex<Connection>);

fn decode(row: turso::Row) -> Result<Task> {
    Ok(serde_json::from_str(&row.get::<String>(0)?)?)
}

async fn find(conn: &Connection, id: Uuid) -> Result<Option<Task>> {
    let mut rows = conn
        .query("SELECT snapshot FROM tasks WHERE id = ?", [id.to_string()])
        .await?;
    rows.next().await?.map(decode).transpose()
}

async fn save(conn: &Connection, task: &Task) -> Result<()> {
    let claim = task
        .current
        .status
        .occupies_workspace()
        .then_some(task.input.workspace_id.as_str());
    if let Some(workspace) = claim {
        let mut rows = conn
            .query(
                "SELECT id FROM tasks WHERE claim = ? AND id <> ?",
                (workspace, task.id.to_string()),
            )
            .await?;
        if rows.next().await?.is_some() {
            return Err(Error::Conflict("workspace has an unresolved run"));
        }
    }
    conn.execute(
        "INSERT INTO tasks(id, claim, snapshot, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET claim=excluded.claim,
            snapshot=excluded.snapshot, updated_at=excluded.updated_at",
        (
            task.id.to_string(),
            claim,
            serde_json::to_string(task)?,
            task.updated_at,
        ),
    )
    .await?;
    Ok(())
}

impl Store {
    pub(super) async fn open(dir: &std::path::Path) -> Result<Self> {
        let db = turso::Builder::new_local(&dir.join("control-plane.db").to_string_lossy())
            .build()
            .await?;
        let conn = db.connect()?;
        conn.execute("CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY, claim TEXT UNIQUE, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL
        )", ()).await?;
        conn.execute(
            "CREATE TABLE IF NOT EXISTS goals (
            id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL
        )",
            (),
        )
        .await?;
        Ok(Self(tokio::sync::Mutex::new(conn)))
    }

    pub(super) async fn list(&self, active_only: bool) -> Result<Vec<Task>> {
        let conn = self.0.lock().await;
        let mut rows = conn.query(
            "SELECT snapshot FROM tasks WHERE ? OR claim IS NOT NULL ORDER BY updated_at DESC, id",
            [i64::from(!active_only)],
        ).await?;
        let mut tasks = Vec::new();
        while let Some(row) = rows.next().await? {
            tasks.push(decode(row)?);
        }
        Ok(tasks)
    }

    pub(super) async fn get(&self, id: Uuid) -> Result<Task> {
        let conn = self.0.lock().await;
        find(&conn, id).await?.ok_or(Error::Missing)
    }

    pub(super) async fn create(&self, id: Uuid, input: Input) -> Result<(Task, bool)> {
        let conn = self.0.lock().await;
        if let Some(existing) = find(&conn, id).await? {
            if existing.input != input {
                return Err(Error::Conflict("task ID already used for different input"));
            }
            return Ok((existing, false));
        }
        let mut task = Task::new(id, input);
        if let Some(goal_id) = task.input.goal_id {
            let goal = load_goal(&conn, goal_id).await?;
            goal.require_active()?;
            task.goal_constraints = goal.original.constraints;
        }
        save(&conn, &task).await?;
        Ok((task, true))
    }

    pub(super) async fn change(
        &self,
        id: Uuid,
        run: Uuid,
        change: impl FnOnce(&mut Task) -> Result<()>,
    ) -> Result<Task> {
        let conn = self.0.lock().await;
        let mut task = find(&conn, id).await?.ok_or(Error::Missing)?;
        if task.current.id != run {
            return Err(Error::Conflict("stale run ID"));
        }
        let prior = task.current.status;
        change(&mut task)?;
        if let Some(goal_id) = task.input.goal_id {
            if task.current.id != run {
                load_goal(&conn, goal_id).await?.require_active()?;
            } else if prior == Status::Preparing
                && task.current.status == Status::Dispatching
                && load_goal(&conn, goal_id).await?.require_active().is_err()
            {
                // Pause won the race with ACP startup. No prompt was submitted.
                task.current.binding = None;
                task.current.finish(
                    Status::Failed,
                    ExecutionResult::error("goal paused before dispatch"),
                )?;
            }
        }
        task.version += 1;
        task.updated_at = now();
        task.status = task.current.task_status();
        save(&conn, &task).await?;
        Ok(task)
    }
}

async fn load_goal(conn: &Connection, id: Uuid) -> Result<Goal> {
    let mut rows = conn
        .query("SELECT snapshot FROM goals WHERE id = ?", [id.to_string()])
        .await?;
    let row = rows.next().await?.ok_or(Error::MissingGoal)?;
    Ok(serde_json::from_str(&row.get::<String>(0)?)?)
}

async fn save_goal(conn: &Connection, goal: &Goal) -> Result<()> {
    conn.execute(
        "INSERT INTO goals(id,snapshot,updated_at) VALUES (?,?,?)
         ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot,updated_at=excluded.updated_at",
        (
            goal.id.to_string(),
            serde_json::to_string(goal)?,
            goal.updated_at,
        ),
    )
    .await?;
    Ok(())
}

impl Store {
    pub(super) async fn create_goal(&self, id: Uuid, input: GoalInput) -> Result<Goal> {
        let conn = self.0.lock().await;
        match load_goal(&conn, id).await {
            Ok(goal) if goal.original == input => Ok(goal),
            Ok(_) => Err(Error::Conflict("goal ID already used for different input")),
            Err(Error::MissingGoal) => {
                let goal = Goal::new(id, input)?;
                save_goal(&conn, &goal).await?;
                Ok(goal)
            }
            Err(err) => Err(err),
        }
    }

    pub(super) async fn goals(&self) -> Result<Vec<Goal>> {
        let conn = self.0.lock().await;
        let mut rows = conn
            .query(
                "SELECT snapshot FROM goals ORDER BY updated_at DESC, id",
                (),
            )
            .await?;
        let mut goals = vec![];
        while let Some(row) = rows.next().await? {
            goals.push(serde_json::from_str(&row.get::<String>(0)?)?);
        }
        Ok(goals)
    }

    pub(super) async fn goal(&self, id: Uuid) -> Result<Goal> {
        let conn = self.0.lock().await;
        load_goal(&conn, id).await
    }

    pub(super) async fn command(&self, id: Uuid, command: GoalCommand) -> Result<Goal> {
        // The same mutex serializes goal lifecycle, task review and dispatch.
        // Accepted evidence is immutable, so only the goal row needs writing.
        let conn = self.0.lock().await;
        let mut goal = load_goal(&conn, id).await?;
        let source = match &command.action {
            GoalAction::Accept { task_id, .. } => find(&conn, *task_id).await?,
            GoalAction::Close => {
                let mut rows = conn
                    .query("SELECT snapshot FROM tasks WHERE claim IS NOT NULL", ())
                    .await?;
                while let Some(row) = rows.next().await? {
                    if decode(row)?.input.goal_id == Some(id) {
                        return Err(Error::Conflict("goal has unresolved runs"));
                    }
                }
                None
            }
            _ => None,
        };
        goal.apply(command, source.as_ref())?;
        save_goal(&conn, &goal).await?;
        Ok(goal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn standalone_p01_snapshot_still_loads_and_retries() {
        let mut task: Task = serde_json::from_value(json!({
            "id":Uuid::new_v4(),"input":{"objective":"test","harness_id":"h","workspace_id":"ws"},
            "created_at":1,"updated_at":2,"status":"failed","history":[],
            "current":{"id":Uuid::new_v4(),"status":"failed","attempt":1,"created_at":1,"finished_at":2}
        })).unwrap();
        assert!(task.input.goal_id.is_none());
        assert!(task.input.allowed_harness_ids.is_empty());
        task.retry().unwrap();
        assert_eq!(task.current.attempt, 2);
    }

    #[tokio::test]
    async fn reopen_preserves_checkpoint_and_acceptance_and_rejects_cross_goal_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        let goal = Uuid::new_v4();
        let other = Uuid::new_v4();
        let criterion = Uuid::new_v4();
        let task_id = Uuid::new_v4();
        for id in [goal, other] {
            let input = serde_json::from_value(json!({"objective":"study",
                "criteria":[{"id":criterion,"description":"report"}]}))
            .unwrap();
            store.create_goal(id, input).await.unwrap();
        }
        let (task, _) = store
            .create(
                task_id,
                serde_json::from_value(json!({
                    "objective":"test","harness_id":"h","workspace_id":"ws","goal_id":goal
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let run = task.current.id;
        store
            .change(task_id, run, |task| {
                task.save_checkpoint(serde_json::from_value(json!({
                    "version":1,"checkpoint":{"completed":["analysis"]}
                }))?)?;
                task.current.finish(
                    Status::Succeeded,
                    ExecutionResult {
                        assistant_text: "stored report".into(),
                        ..Default::default()
                    },
                )
            })
            .await
            .unwrap();
        let accepted = store
            .change(task_id, run, |task| {
                task.review(serde_json::from_value(json!({
                    "version":2,"decision":"accept","reviewer":"user","note":"checked"
                }))?)
            })
            .await
            .unwrap();
        let accept = || {
            serde_json::from_value(json!({
                "version":1,"reviewer":"user","action":{"kind":"accept","criterion_id":criterion,
                "task_id":task_id,"run_id":run,"note":"verified"}
            }))
            .unwrap()
        };
        assert!(matches!(
            store.command(other, accept()).await,
            Err(Error::Conflict(_))
        ));
        let decision = store.command(goal, accept()).await.unwrap();
        drop(store);
        let reopened = Store::open(dir.path()).await.unwrap();
        assert_eq!(json!(reopened.get(task_id).await.unwrap()), json!(accepted));
        assert_eq!(json!(reopened.goal(goal).await.unwrap()), json!(decision));
        assert_eq!(reopened.goals().await.unwrap().len(), 2);
    }
}

//! The daemon owns the state directory exclusively. Serialize read/modify/write
//! on one connection and commit a task, its attempts and workspace claim in
//! one SQL statement. No database lock is held across calls to ACP.
use super::projects::ProjectCatalog;
use super::*;
use turso::Connection;

pub(super) struct Store {
    db: tokio::sync::Mutex<Connection>,
    // An inbox decision must stay on the validated version until ACP
    // consumes it. Never hold the SQL connection while awaiting ACP.
    pub(super) turn_gate: tokio::sync::RwLock<()>,
}

fn decode(row: turso::Row) -> Result<Task> {
    Ok(serde_json::from_str(&row.get::<String>(0)?)?)
}

pub(super) enum Removal {
    Goal {
        id: Uuid,
        version: u64,
        tasks: std::collections::HashMap<Uuid, u64>,
    },
    Task {
        id: Uuid,
        version: u64,
    },
}

async fn ensure_unused(conn: &Connection, kind: &str, id: Uuid) -> Result<()> {
    let mut rows = conn
        .query(
            "SELECT 1 FROM removed_work WHERE kind = ? AND id = ?",
            (kind, id.to_string()),
        )
        .await?;
    if rows.next().await?.is_some() {
        return Err(Error::Conflict("this ID has been deleted"));
    }
    Ok(())
}

impl Store {
    async fn remove(&self, removal: Removal) -> Result<()> {
        let _guard = self.turn_gate.read().await;
        let mut conn = self.db.lock().await;
        // Validate the entire reviewed set under the same lock as dispatch,
        // scheduling, goal acceptance and creation of new children.
        let (goal, tasks) = match removal {
            Removal::Task { id, version } => {
                let task = find(&conn, id).await?.ok_or(Error::Missing)?;
                task.check_version(version)?;
                if task.current.status.occupies_workspace() {
                    return Err(Error::Conflict("task has an unresolved run"));
                }
                if let Some(parent) = task.input.goal_id
                    && load_goal(&conn, parent).await?.references_task(id)
                {
                    return Err(Error::Conflict(
                        "task is referenced by goal acceptance history",
                    ));
                }
                (None, vec![id])
            }
            Removal::Goal {
                id,
                version,
                mut tasks,
            } => {
                let goal = load_goal(&conn, id).await?;
                if goal.version != version {
                    return Err(Error::Conflict("stale goal version"));
                }
                let mut children = vec![];
                let mut rows = conn.query("SELECT snapshot FROM tasks", ()).await?;
                while let Some(row) = rows.next().await? {
                    let child = decode(row)?;
                    if child.input.goal_id != Some(id) {
                        continue;
                    }
                    if child.current.status.occupies_workspace() {
                        return Err(Error::Conflict("goal has an unresolved run"));
                    }
                    if tasks.remove(&child.id) != Some(child.version) {
                        return Err(Error::Conflict("linked tasks changed"));
                    }
                    children.push(child.id);
                }
                if !tasks.is_empty() {
                    return Err(Error::Conflict("linked tasks changed"));
                }
                (Some(id), children)
            }
        };
        // Keep only retired IDs, never the deleted snapshots. They prevent late
        // retries from recreating scheduled work and allow ACP cleanup after a crash.
        let tx = conn.transaction().await?;
        for id in tasks {
            tx.execute("DELETE FROM tasks WHERE id = ?", [id.to_string()])
                .await?;
            tx.execute(
                "INSERT INTO removed_work(kind,id) VALUES ('task',?)",
                [id.to_string()],
            )
            .await?;
        }
        if let Some(id) = goal {
            tx.execute("DELETE FROM goals WHERE id = ?", [id.to_string()])
                .await?;
            tx.execute(
                "INSERT INTO removed_work(kind,id) VALUES ('goal',?)",
                [id.to_string()],
            )
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

impl ControlPlane {
    pub(super) async fn delete_work(&self, removal: Removal) -> Result<()> {
        let _gate = self.work_gate.lock().await;
        self.store.remove(removal).await?;
        self.schedule_changed.notify_one();
        self.detach_removed_work().await
    }

    // Called at startup before serving requests or under work_gate. Never hold
    // the control-plane connection across calls into ACP.
    pub(super) async fn detach_removed_work(&self) -> Result<()> {
        let mut goals = std::collections::HashSet::new();
        let mut tasks = std::collections::HashSet::new();
        {
            let conn = self.store.db.lock().await;
            let mut rows = conn
                .query("SELECT kind,id FROM removed_work WHERE pending = 1", ())
                .await?;
            while let Some(row) = rows.next().await? {
                let set = if row.get::<String>(0)? == "goal" {
                    &mut goals
                } else {
                    &mut tasks
                };
                set.insert(
                    row.get::<String>(1)?
                        .parse::<Uuid>()
                        .map_err(|_| Error::Invalid("invalid deleted work ID"))?,
                );
            }
        }
        if goals.is_empty() && tasks.is_empty() {
            return Ok(());
        }
        self.acp.detach_deleted_work(&goals, &tasks).await?;
        self.store
            .db
            .lock()
            .await
            .execute("UPDATE removed_work SET pending = 0 WHERE pending = 1", ())
            .await?;
        Ok(())
    }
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
        "INSERT INTO tasks(id, claim, snapshot, updated_at, due_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET claim=excluded.claim, due_at=excluded.due_at,
            snapshot=excluded.snapshot, updated_at=excluded.updated_at",
        (
            task.id.to_string(),
            claim,
            serde_json::to_string(task)?,
            task.updated_at,
            task.input
                .scheduled_at
                .filter(|_| task.current.status == Status::Scheduled),
        ),
    )
    .await?;
    Ok(())
}

async fn catalog(conn: &Connection) -> Result<ProjectCatalog> {
    let mut rows = conn
        .query("SELECT snapshot FROM project_catalog WHERE id = 1", ())
        .await?;
    match rows.next().await? {
        Some(row) => ProjectCatalog::from_snapshot(&row.get::<String>(0)?),
        None => Ok(ProjectCatalog::default()),
    }
}

async fn check_dispatch(conn: &Connection, id: Uuid, workspace: &str) -> Result<Goal> {
    let goal = load_goal(conn, id).await?;
    goal.require_active()?;
    if let Some(project) = &goal.original.project_id
        && catalog(conn).await?.workspace(project)? != workspace
    {
        return Err(Error::Conflict("task outside project workspace"));
    }
    Ok(goal)
}

impl Store {
    // Startup only, before recovery. Never guess ownership from workspace alone.
    pub(super) async fn migrate_goals(&self, acp: &acp::AcpManager) -> Result<()> {
        let mut legacy = self.goals().await?;
        legacy.retain(|goal| goal.original.project_id.is_none());
        if legacy.is_empty() {
            return Ok(());
        }
        let projects = self.projects(acp).await?;
        self.assign_legacy_goals(legacy, &projects).await
    }

    async fn assign_legacy_goals(
        &self,
        legacy: Vec<Goal>,
        projects: &ProjectCatalog,
    ) -> Result<()> {
        let tasks = self.list(false).await?;
        let conn = self.db.lock().await;
        for mut goal in legacy {
            if let Some((project, workspace)) = projects.legacy_owner(&goal.id.to_string())
                && tasks
                    .iter()
                    .all(|t| t.input.goal_id != Some(goal.id) || t.input.workspace_id == workspace)
            {
                goal.original.project_id = Some(project.to_owned());
                save_goal(&conn, &goal).await?;
            }
        }
        Ok(())
    }

    pub(super) async fn scoped_tasks(&self, project: Option<&str>) -> Result<Vec<Task>> {
        let Some(project) = project else {
            return self.list(false).await;
        };
        let goals: std::collections::HashSet<_> = self
            .goals()
            .await?
            .into_iter()
            .filter(|g| g.original.project_id.as_deref().unwrap_or("global") == project)
            .map(|g| g.id)
            .collect();
        let mut tasks = self.list(false).await?;
        tasks.retain(|t| {
            t.input
                .goal_id
                .map_or(project == "global", |id| goals.contains(&id))
        });
        Ok(tasks)
    }

    pub(super) async fn open(dir: &std::path::Path) -> Result<Self> {
        let db = turso::Builder::new_local(&dir.join("control-plane.db").to_string_lossy())
            .build()
            .await?;
        let conn = db.connect()?;
        conn.execute(
            "CREATE TABLE IF NOT EXISTS project_catalog (
            id INTEGER PRIMARY KEY CHECK(id = 1), snapshot TEXT NOT NULL
        )",
            (),
        )
        .await?;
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
        conn.execute(
            "CREATE TABLE IF NOT EXISTS removed_work (
           kind TEXT NOT NULL, id TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 1,
           PRIMARY KEY(kind,id)
        )",
            (),
        )
        .await?;
        // P0.1/2 snapshots have no pending schedules. Keep a nullable
        // indexed deadline so the idle scheduler never reads their payloads.
        let mut columns = conn.query("PRAGMA table_info(tasks)", ()).await?;
        let mut migrated = false;
        while let Some(row) = columns.next().await? {
            migrated |= row.get::<String>(1)? == "due_at";
        }
        drop(columns);
        if !migrated {
            conn.execute("ALTER TABLE tasks ADD COLUMN due_at INTEGER", ())
                .await?;
        }
        conn.execute("CREATE INDEX IF NOT EXISTS tasks_due ON tasks(due_at)", ())
            .await?;
        Ok(Self {
            db: tokio::sync::Mutex::new(conn),
            turn_gate: Default::default(),
        })
    }

    pub(super) async fn list(&self, active_only: bool) -> Result<Vec<Task>> {
        let conn = self.db.lock().await;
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
        let conn = self.db.lock().await;
        find(&conn, id).await?.ok_or(Error::Missing)
    }

    pub(super) async fn create(&self, id: Uuid, mut input: Input) -> Result<(Task, bool)> {
        let conn = self.db.lock().await;
        if let Some(existing) = find(&conn, id).await? {
            if input.workspace_id.is_empty() {
                input.workspace_id.clone_from(&existing.input.workspace_id);
            }
            if existing.input != input {
                return Err(Error::Conflict("task ID already used for different input"));
            }
            return Ok((existing, false));
        }
        ensure_unused(&conn, "task", id).await?;
        if input.await_claim && input.scheduled_at.is_some() {
            return Err(Error::Invalid(
                "a task cannot be both scheduled and awaiting claim",
            ));
        }
        if input
            .scheduled_at
            .is_some_and(|at| at <= now() || at > 8_640_000_000_000_000)
        {
            return Err(Error::Invalid(
                "scheduled_at must be a future UTC timestamp in milliseconds",
            ));
        }
        let mut task = Task::new(id, input);
        if let Some(goal_id) = task.input.goal_id {
            let goal = load_goal(&conn, goal_id).await?;
            goal.require_active()?;
            let project = goal
                .original
                .project_id
                .as_deref()
                .ok_or(Error::Conflict("goal has no project"))?;
            let projects = catalog(&conn).await?;
            let workspace = projects.workspace(project)?;
            if !task.input.workspace_id.is_empty() && task.input.workspace_id != workspace {
                return Err(Error::Conflict("task outside project workspace"));
            }
            task.input.workspace_id = workspace.to_owned();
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
        let _guard = self.turn_gate.read().await;
        let conn = self.db.lock().await;
        let mut task = find(&conn, id).await?.ok_or(Error::Missing)?;
        if task.current.id != run {
            return Err(Error::Conflict("stale run ID"));
        }
        let prior = task.current.status;
        change(&mut task)?;
        if let Some(goal_id) = task.input.goal_id {
            if task.current.id != run
                || task.current.status == Status::Preparing && prior != Status::Preparing
            {
                check_dispatch(&conn, goal_id, &task.input.workspace_id).await?;
            } else if prior == Status::Preparing && task.current.status == Status::Dispatching {
                match check_dispatch(&conn, goal_id, &task.input.workspace_id).await {
                    Ok(goal) => task.current.goal_context = Some(goal.agent_context()),
                    Err(error) => {
                        task.current.binding = None;
                        task.current
                            .finish(Status::Failed, ExecutionResult::error(error))?;
                    }
                }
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
        let conn = self.db.lock().await;
        match load_goal(&conn, id).await {
            Ok(goal) if goal.original == input => Ok(goal),
            Ok(_) => Err(Error::Conflict("goal ID already used for different input")),
            Err(Error::MissingGoal) => {
                ensure_unused(&conn, "goal", id).await?;
                let project = input
                    .project_id
                    .as_deref()
                    .ok_or(Error::Invalid("project_id is required"))?;
                catalog(&conn).await?.workspace(project)?;
                let goal = Goal::new(id, input)?;
                save_goal(&conn, &goal).await?;
                Ok(goal)
            }
            Err(err) => Err(err),
        }
    }

    pub(super) async fn goals(&self) -> Result<Vec<Goal>> {
        let conn = self.db.lock().await;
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
        let conn = self.db.lock().await;
        load_goal(&conn, id).await
    }

    pub(super) async fn command(&self, id: Uuid, command: GoalCommand) -> Result<Goal> {
        // The same mutex serializes goal lifecycle, task review and dispatch.
        // Accepted evidence is immutable, so only the goal row needs writing.
        let conn = self.db.lock().await;
        let mut goal = load_goal(&conn, id).await?;
        let source = match &command.action {
            GoalAction::Accept { task_id, .. } => find(&conn, *task_id).await?,
            GoalAction::Close => {
                let mut rows = conn.query("SELECT snapshot FROM tasks", ()).await?;
                while let Some(row) = rows.next().await? {
                    let task = decode(row)?;
                    if task.input.goal_id == Some(id)
                        && (task.current.status.occupies_workspace()
                            || matches!(
                                task.current.status,
                                Status::AwaitingClaim
                                    | Status::Scheduled
                                    | Status::NeedsConfirmation
                            ))
                    {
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

impl Store {
    pub(super) async fn next_deadline(&self) -> Result<Option<i64>> {
        let conn = self.db.lock().await;
        let mut rows = conn
            .query(
                "SELECT due_at FROM tasks WHERE due_at IS NOT NULL ORDER BY due_at LIMIT 1",
                (),
            )
            .await?;
        Ok(rows
            .next()
            .await?
            .map(|row| row.get::<i64>(0))
            .transpose()?)
    }

    pub(super) async fn due(&self, at: i64) -> Result<Vec<(Uuid, Uuid)>> {
        let conn = self.db.lock().await;
        let mut rows = conn
            .query(
                "SELECT snapshot FROM tasks WHERE due_at <= ? ORDER BY due_at, id",
                [at],
            )
            .await?;
        let mut due = Vec::new();
        while let Some(row) = rows.next().await? {
            let task = decode(row)?;
            due.push((task.id, task.current.id));
        }
        Ok(due)
    }

    pub(super) async fn mark_missed(&self, at: i64) -> Result<()> {
        for (id, run) in self.due(at).await? {
            self.change(id, run, |task| {
                task.current.status = Status::NeedsConfirmation;
                Ok(())
            })
            .await?;
        }
        Ok(())
    }

    pub(super) async fn set_read(
        &self,
        id: Uuid,
        run: Uuid,
        version: u64,
        key: String,
        read: bool,
    ) -> Result<()> {
        let conn = self.db.lock().await;
        let mut task = find(&conn, id).await?.ok_or(Error::Missing)?;
        task.check_version(version)?;
        if task.current.id != run {
            return Err(Error::Conflict("stale run ID"));
        }
        // Reading a notification must not invalidate outstanding decisions.
        task.current.read_items.retain(|item| *item != key);
        if read {
            task.current.read_items.push(key);
        }
        save(&conn, &task).await
    }
}

async fn read_projects(conn: &Connection, acp: &acp::AcpManager) -> Result<ProjectCatalog> {
    let mut rows = conn
        .query("SELECT snapshot FROM project_catalog WHERE id = 1", ())
        .await?;
    match rows.next().await? {
        Some(row) => ProjectCatalog::read(&row.get::<String>(0)?, acp).await,
        None => Ok(ProjectCatalog::default()),
    }
}

impl Store {
    #[cfg(test)]
    pub(super) async fn seed_project(&self) {
        self.db
            .lock()
            .await
            .execute(
                "INSERT INTO project_catalog VALUES (1, ?)",
                [r#"{"revision":1,"projects":[{"id":"p","name":"P","workspaceId":"ws"}]}"#],
            )
            .await
            .unwrap();
    }

    pub(super) async fn projects(&self, acp: &acp::AcpManager) -> Result<ProjectCatalog> {
        let conn = self.db.lock().await;
        read_projects(&conn, acp).await
    }

    pub(super) async fn save_projects(
        &self,
        mut next: ProjectCatalog,
        acp: &acp::AcpManager,
    ) -> Result<ProjectCatalog> {
        let conn = self.db.lock().await;
        let current = read_projects(&conn, acp).await?;
        next.validate_against(&current, acp).await?;
        if next.removes_project(&current) {
            let mut rows = conn.query("SELECT snapshot FROM goals", ()).await?;
            while let Some(row) = rows.next().await? {
                let goal: Goal = serde_json::from_str(&row.get::<String>(0)?)?;
                if goal
                    .original
                    .project_id
                    .is_some_and(|id| !next.contains(&id))
                {
                    return Err(Error::Invalid("projects with goals must remain archived"));
                }
            }
        }
        next.revision += 1;
        conn.execute(
            "INSERT INTO project_catalog(id, snapshot) VALUES (1, ?)
             ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot",
            [serde_json::to_string(&next)?],
        )
        .await?;
        Ok(next)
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
    async fn legacy_goals_require_a_unique_owner_and_consistent_workspaces() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        let [owned, shared, foreign, loose] = std::array::from_fn(|_| Uuid::new_v4());
        let projects = ProjectCatalog::from_snapshot(
            &json!({"revision":1,"projects":[
                {"id":"p","name":"P","workspaceId":"ws","goalIds":[owned,shared,foreign]},
                {"id":"q","name":"Q","workspaceId":"other","goalIds":[shared]}
            ]})
            .to_string(),
        )
        .unwrap();
        {
            let conn = store.db.lock().await;
            for id in [owned, shared, foreign, loose] {
                let goal = Goal::new(
                    id,
                    serde_json::from_value(json!({
                        "objective":"old","criteria":[{"id":Uuid::new_v4(),"description":"check"}]
                    }))
                    .unwrap(),
                )
                .unwrap();
                save_goal(&conn, &goal).await.unwrap();
            }
            for (goal, ws) in [(owned, "ws"), (foreign, "other")] {
                let task = Task::new(
                    Uuid::new_v4(),
                    serde_json::from_value(json!({
                        "objective":"test","harness_id":"h","workspace_id":ws,"goal_id":goal
                    }))
                    .unwrap(),
                );
                save(&conn, &task).await.unwrap();
            }
        }
        store
            .assign_legacy_goals(store.goals().await.unwrap(), &projects)
            .await
            .unwrap();
        drop(store);
        let store = Store::open(dir.path()).await.unwrap();
        assert_eq!(
            store
                .goal(owned)
                .await
                .unwrap()
                .original
                .project_id
                .as_deref(),
            Some("p")
        );
        for id in [shared, foreign, loose] {
            assert!(store.goal(id).await.unwrap().original.project_id.is_none());
        }
        assert_eq!(store.scoped_tasks(Some("global")).await.unwrap().len(), 1);
        assert_eq!(store.scoped_tasks(Some("p")).await.unwrap().len(), 1);
        assert!(store.scoped_tasks(Some("q")).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn reopen_preserves_checkpoint_and_acceptance_and_rejects_cross_goal_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        let goal = Uuid::new_v4();
        let other = Uuid::new_v4();
        let criterion = Uuid::new_v4();
        let task_id = Uuid::new_v4();
        store.seed_project().await;
        for id in [goal, other] {
            let input = serde_json::from_value(json!({"project_id":"p","objective":"study",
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

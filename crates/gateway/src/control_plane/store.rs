//! The daemon owns the state directory exclusively. Serialize read/modify/write
//! on one connection and commit a task, its attempts and schedule together.
//! No database lock is held across calls to ACP.
use super::projects::ProjectCatalog;
use super::*;
use turso::Connection;

pub(super) struct Store {
    pub(super) db: tokio::sync::Mutex<Connection>,
}

/// Validate a worker's assignment and the parent path on the same snapshot as
/// the operation. A Plan turn is tied to a session, never to a new execution.
#[derive(Clone)]
pub(super) enum WorkerBranch {
    Execution {
        owner: Uuid,
        run: Uuid,
        turn: Uuid,
    },
    Planning {
        owner: Uuid,
        run: Uuid,
        session: String,
        ended: CancellationToken,
    },
}

impl WorkerBranch {
    pub(super) fn check(&self, tree: &Tree, id: Uuid) -> Result<()> {
        let (Self::Execution { owner, run, .. } | Self::Planning { owner, run, .. }) = self;
        let root = tree.get(*owner)?;
        root.require_unarchived()?;
        let attempt = &root.current;
        let current = match self {
            Self::Execution { turn, .. } => {
                attempt.last_turn_id() == Some(*turn)
                    && matches!(attempt.status, Status::Running | Status::Dispatching)
                    && attempt.cancel_requested_at.is_none()
            }
            Self::Planning { session, ended, .. } => {
                !ended.is_cancelled()
                    && attempt
                        .binding
                        .as_ref()
                        .is_some_and(|b| b.session_id == *session)
            }
        };
        if !current
            || attempt.id != *run
            || id != *owner
                && !tree
                    .ancestors(tree.get(id)?)?
                    .iter()
                    .any(|t| t.id == *owner)
        {
            return Err(Error::Conflict("outside the active task branch"));
        }
        Ok(())
    }
}

fn decode(row: turso::Row) -> Result<Task> {
    decode_snapshot(&row.get::<String>(0)?)
}

// Only persisted snapshots can contain the retired checklist. Preserve the
// latest text without creating work or modifying dispatched run snapshots.
fn decode_snapshot(raw: &str) -> Result<Task> {
    if !raw.contains("\"criteria\"") {
        return Ok(serde_json::from_str(raw)?);
    }
    let mut snapshot: serde_json::Value = serde_json::from_str(raw)?;
    if let Some(input) = snapshot["input"].as_object_mut() {
        input.remove("criteria");
    }
    let items = snapshot["criteria"].take();
    let mut task: Task = serde_json::from_value(snapshot)?;
    if let Some(items) = items.as_array() {
        for item in items {
            if let Some(text) = item["description"].as_str() {
                if !task.description.is_empty() {
                    task.description.push_str("\n\n");
                }
                task.description
                    .push_str(if item["accepted_at_version"].is_number() {
                        "- [x] "
                    } else {
                        "- [ ] "
                    });
                task.description.push_str(text);
            }
        }
    }
    Ok(task)
}

pub(super) struct Removal {
    pub id: Uuid,
    pub version: u64,
    pub tasks: std::collections::HashMap<Uuid, u64>,
}

pub(super) async fn load(conn: &Connection) -> Result<Tree> {
    let mut rows = conn.query("SELECT snapshot FROM tasks", ()).await?;
    let mut tree = Tree::default();
    while let Some(row) = rows.next().await? {
        let task = decode(row)?;
        tree.nodes.insert(task.id, task);
    }
    tree.refresh()?;
    Ok(tree)
}

pub(super) async fn ensure_unused(conn: &Connection, id: Uuid) -> Result<()> {
    let mut rows = conn
        .query(
            "SELECT 1 FROM removed_work WHERE kind = 'task' AND id = ?",
            [id.to_string()],
        )
        .await?;
    if rows.next().await?.is_some() {
        return Err(Error::Conflict("this ID has been deleted"));
    }
    Ok(())
}

async fn save_changes(conn: &mut Connection, tree: &Tree, ids: &[Uuid]) -> Result<()> {
    if let [id] = ids {
        return save(conn, tree.get(*id)?).await;
    }
    let tx = conn.transaction().await?;
    for id in ids {
        save(&tx, tree.get(*id)?).await?;
    }
    tx.commit().await?;
    Ok(())
}

impl Store {
    async fn remove(&self, removal: Removal) -> Result<()> {
        let mut conn = self.db.lock().await;
        let Removal {
            id,
            version,
            mut tasks,
        } = removal;
        let tree = load(&conn).await?;
        tree.get(id)?.check_version(version)?;
        let subtree = tree.subtree(id);
        for &key in &subtree {
            let node = tree.get(key)?;
            node.require_unarchived()?;
            if node.current.subtree.is_some() && node.current.status == Status::Queued {
                return Err(Error::Conflict(
                    "stop the queued subtree assignment before deleting",
                ));
            }
            if node.current.status.is_unresolved() {
                return Err(Error::Conflict("subtree has an unresolved run"));
            }
            if key != id && tasks.remove(&key) != Some(node.version) {
                return Err(Error::Conflict("subtree changed"));
            }
        }
        if !tasks.is_empty() {
            return Err(Error::Conflict("subtree changed"));
        }
        let removed: std::collections::HashSet<_> = subtree.iter().copied().collect();
        for other in tree.nodes.values().filter(|t| !removed.contains(&t.id)) {
            if other.depends_on.iter().any(|dep| removed.contains(dep)) || other.references(id) {
                return Err(Error::Conflict(
                    "task is referenced by another task or acceptance history",
                ));
            }
        }
        // Keep only retired IDs, never the deleted snapshots. They prevent late
        // retries from recreating scheduled work and allow ACP cleanup after a crash.
        let tx = conn.transaction().await?;
        for id in subtree {
            tx.execute(
                "DELETE FROM task_turn_diffs WHERE task_id = ?",
                [id.to_string()],
            )
            .await?;
            tx.execute("DELETE FROM task_turns WHERE task_id = ?", [id.to_string()])
                .await?;
            tx.execute(
                "DELETE FROM task_plan_revisions WHERE task_id = ?",
                [id.to_string()],
            )
            .await?;
            tx.execute("DELETE FROM tasks WHERE id = ?", [id.to_string()])
                .await?;
            tx.execute(
                "INSERT INTO removed_work(kind,id) VALUES ('task',?)",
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
        let mut tasks = std::collections::HashSet::new();
        {
            let conn = self.store.db.lock().await;
            let mut rows = conn
                .query(
                    "SELECT id FROM removed_work WHERE pending = 1 AND kind='task'",
                    (),
                )
                .await?;
            while let Some(row) = rows.next().await? {
                tasks.insert(
                    row.get::<String>(0)?
                        .parse::<Uuid>()
                        .map_err(|_| Error::Invalid("invalid deleted work ID"))?,
                );
            }
        }
        if tasks.is_empty() {
            return Ok(());
        }
        self.acp.detach_deleted_work(&tasks).await?;
        self.store
            .db
            .lock()
            .await
            .execute("UPDATE removed_work SET pending = 0 WHERE pending = 1", ())
            .await?;
        Ok(())
    }
}

pub(super) async fn save(conn: &Connection, task: &Task) -> Result<()> {
    conn.execute(
        "INSERT INTO tasks(id, snapshot, updated_at, due_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET due_at=excluded.due_at,
            snapshot=excluded.snapshot, updated_at=excluded.updated_at",
        (
            task.id.to_string(),
            serde_json::to_string(task)?,
            task.updated_at,
            match task.current.status {
                _ if task.job().is_some() => Some(-1),
                Status::Scheduled => task.current.scheduled_at,
                // Zero marks a ready queue entry, never a missed appointment.
                // Subtree dependencies and shared limits wake on state changes.
                Status::Queued if task.current.subtree.is_some() => Some(-2),
                Status::Queued => Some(0),
                _ => None,
            },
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
        Some(row) => Ok(serde_json::from_str(&row.get::<String>(0)?)?),
        None => Ok(ProjectCatalog::default()),
    }
}

async fn save_catalog(conn: &Connection, next: &mut ProjectCatalog) -> Result<()> {
    next.revision += 1;
    conn.execute(
        "INSERT INTO project_catalog(id, snapshot) VALUES (1, ?)
             ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot",
        [serde_json::to_string(&next)?],
    )
    .await?;
    Ok(())
}

// Older gateways stored project-less tasks with an explicit null project_id.
// Preserve the immutable creation request, run history and scheduling columns.
async fn recover_unassigned_tasks(conn: &mut Connection) -> Result<()> {
    let mut rows = conn
        .query(
            "SELECT 1 FROM tasks WHERE json_type(snapshot, '$.project_id') = 'null' LIMIT 1",
            (),
        )
        .await?;
    if rows.next().await?.is_none() {
        return Ok(());
    }
    drop(rows);
    let tx = conn.transaction().await?;
    let mut projects = catalog(&tx).await?;
    let id = projects.add_recovery_project();
    let count = tx
        .execute(
            "UPDATE tasks SET snapshot = json_set(snapshot, '$.project_id', ?)
         WHERE json_type(snapshot, '$.project_id') = 'null'",
            [id.clone()],
        )
        .await?;
    load(&tx).await?;
    save_catalog(&tx, &mut projects).await?;
    tx.commit().await?;
    tracing::info!(count, project_id = %id, "Recovered unassigned tasks in an archived project");
    Ok(())
}

pub(super) async fn project_access(conn: &Connection, task: &Task) -> Result<()> {
    if catalog(conn).await?.workspace(&task.project_id)? != task.input.workspace_id {
        return Err(Error::Conflict("task outside project workspace"));
    }
    Ok(())
}

impl Store {
    pub(super) async fn tree(&self) -> Result<Tree> {
        let conn = self.db.lock().await;
        load(&conn).await
    }

    pub(super) async fn scoped_tasks(&self, project: Option<&str>) -> Result<Vec<Task>> {
        let mut tasks = self.list(false).await?;
        tasks.retain(|t| project.is_none_or(|p| t.project_id == p));
        Ok(tasks)
    }
    pub(super) async fn open(dir: &std::path::Path) -> Result<Self> {
        let db = turso::Builder::new_local(&dir.join("control-plane.db").to_string_lossy())
            .build()
            .await?;
        let mut conn = db.connect()?;
        conn.execute(
            "CREATE TABLE IF NOT EXISTS project_catalog (
            id INTEGER PRIMARY KEY CHECK(id = 1), snapshot TEXT NOT NULL
        )",
            (),
        )
        .await?;
        conn.execute(
            "CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL, due_at INTEGER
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
        conn.execute(
            "CREATE TABLE IF NOT EXISTS task_turns (
            task_id TEXT NOT NULL, run_id TEXT NOT NULL, session_id TEXT NOT NULL,
            turn_id TEXT NOT NULL, detail TEXT NOT NULL,
            PRIMARY KEY(task_id,run_id,turn_id), UNIQUE(session_id,turn_id)
        )",
            (),
        )
        .await?;
        conn.execute(
            "CREATE TABLE IF NOT EXISTS task_turn_diffs (
            task_id TEXT NOT NULL, run_id TEXT NOT NULL, turn_id TEXT NOT NULL,
            snapshot TEXT NOT NULL, PRIMARY KEY(task_id,run_id,turn_id)
        )",
            (),
        )
        .await?;
        conn.execute(
            "CREATE TABLE IF NOT EXISTS task_plan_revisions (
            task_id TEXT NOT NULL, revision INTEGER NOT NULL, detail TEXT NOT NULL,
            PRIMARY KEY(task_id, revision)
        )",
            (),
        )
        .await?;
        conn.execute("CREATE INDEX IF NOT EXISTS tasks_due ON tasks(due_at)", ())
            .await?;
        recover_unassigned_tasks(&mut conn).await?;
        Ok(Self {
            db: tokio::sync::Mutex::new(conn),
        })
    }

    pub(super) async fn list(&self, active_only: bool) -> Result<Vec<Task>> {
        let mut tasks: Vec<_> = self
            .tree()
            .await?
            .nodes
            .into_values()
            .filter(|t| !active_only || t.current.status.is_unresolved())
            .collect();
        tasks.sort_by_key(|t| (t.sort_order, t.id));
        Ok(tasks)
    }

    pub(super) async fn get(&self, id: Uuid) -> Result<Task> {
        self.tree().await?.take(id)
    }

    pub(super) async fn create(&self, id: Uuid, input: Input) -> Result<(Task, bool)> {
        self.create_scoped(id, input, None).await
    }

    pub(super) async fn create_scoped(
        &self,
        id: Uuid,
        mut input: Input,
        worker: Option<WorkerBranch>,
    ) -> Result<(Task, bool)> {
        input.normalize()?;
        let mut conn = self.db.lock().await;
        let mut tree = load(&conn).await?;
        // Check the current branch under the same lock as the insert. A parent
        // may have been moved since the session's active turn was checked.
        if let Some(branch) = worker {
            branch.check(&tree, input.parent_id.ok_or(Error::Missing)?)?;
            if tree
                .nodes
                .get(&id)
                .is_some_and(|t| t.parent_id != input.parent_id)
            {
                return Err(Error::Conflict("outside the active task branch"));
            }
        }
        if let Some(existing) = tree.nodes.get(&id) {
            if input.workspace_id.is_empty() {
                input.workspace_id.clone_from(&existing.input.workspace_id);
            }
            if input.project_id.is_none() && input.parent_id.is_some() {
                input.project_id.clone_from(&existing.input.project_id);
            }
            if existing.input != input {
                return Err(Error::Conflict("task ID already used for different input"));
            }
            return Ok((tree.take(id)?, false));
        }
        ensure_unused(&conn, id).await?;
        if !input.harness_id.is_empty()
            || input.await_claim
            || input.when_ready
            || input.scheduled_at.is_some()
        {
            validate_run(
                &input.harness_id,
                input.await_claim,
                input.when_ready,
                input.scheduled_at,
            )?;
        }
        if let Some(parent) = input.parent_id {
            if parent == id {
                return Err(Error::Conflict("cannot parent a task to itself"));
            }
            let parent = tree.get(parent)?;
            if input
                .project_id
                .as_ref()
                .is_some_and(|id| *id != parent.project_id)
            {
                return Err(Error::Conflict("cross-project parent"));
            }
            input.project_id = Some(parent.project_id.clone());
        }
        let mut task = Task::new(id, input)?;
        let projects = catalog(&conn).await?;
        let workspace = projects.workspace(&task.project_id)?;
        if !task.input.workspace_id.is_empty() && task.input.workspace_id != workspace {
            return Err(Error::Conflict("task outside project workspace"));
        }
        task.input.workspace_id = workspace.to_owned();
        let mut changed = tree.reopen_path(task.parent_id)?;
        tree.insert_new(task)?;
        tree.refresh()?;
        let task = tree.get(id)?;
        if task.current.status == Status::Preparing {
            tree.dispatchable(task)?;
        }
        changed.push(id);
        save_changes(&mut conn, &tree, &changed).await?;
        Ok((tree.take(id)?, true))
    }

    pub(super) async fn change(
        &self,
        id: Uuid,
        run: Uuid,
        change: impl FnOnce(&mut Task) -> Result<()>,
    ) -> Result<Task> {
        self.change_in_tree(id, run, |task, _| change(task)).await
    }

    // Validate decisions involving ancestor constraints against the very tree
    // that is committed. A task version alone does not cover ancestor edits.
    pub(super) async fn change_in_tree(
        &self,
        id: Uuid,
        run: Uuid,
        change: impl FnOnce(&mut Task, &Tree) -> Result<()>,
    ) -> Result<Task> {
        let conn = self.db.lock().await;
        let mut tree = load(&conn).await?;
        let mut task = tree.take(id)?;
        task.require_unarchived()?;
        if task.current.id != run {
            return Err(Error::Conflict("stale run ID"));
        }
        let prior = task.current.status;
        change(&mut task, &tree)?;
        if prior == Status::Planned && task.current.is_planned() {
            return Err(Error::Conflict("task has no run"));
        }
        if prior == Status::Planned || prior == Status::AwaitingClaim {
            tree.freeze_spec(&mut task)?;
        }
        let starting = task.current.status == Status::Preparing
            && (prior != Status::Preparing || task.current.id != run);
        if starting {
            if task.current.subtree.is_some() && task.subtree_wait.is_some() {
                return Err(Error::Conflict("waiting for subtree assignment"));
            }
            project_access(&conn, &task).await?;
            tree.dispatchable(&task)?;
        } else if prior == Status::Planned
            || matches!(task.current.status, Status::AwaitingClaim | Status::Queued)
                && task.current.id != run
        {
            project_access(&conn, &task).await?;
            tree.require_path(&task)?;
        }
        task.bump();
        tree.nodes.insert(id, task);
        tree.refresh()?;
        let task = tree.take(id)?;
        save(&conn, &task).await?;
        Ok(task)
    }

    pub(super) async fn command(&self, id: Uuid, command: Command) -> Result<Task> {
        self.command_scoped(id, command, None).await
    }

    pub(super) async fn command_scoped(
        &self,
        id: Uuid,
        command: Command,
        planning: Option<&WorkerBranch>,
    ) -> Result<Task> {
        let mut conn = self.db.lock().await;
        let mut tree = load(&conn).await?;
        project_access(&conn, tree.get(id)?).await?;
        if let Some(branch) = planning {
            branch.check(&tree, id)?;
        }
        let changed = tree.command(id, command)?;
        save_changes(&mut conn, &tree, &changed).await?;
        tree.take(id)
    }
}

impl Store {
    pub(super) async fn next_deadline(&self) -> Result<Option<i64>> {
        let conn = self.db.lock().await;
        let mut rows = conn
            .query(
                "SELECT due_at FROM tasks WHERE due_at >= 0 ORDER BY due_at LIMIT 1",
                (),
            )
            .await?;
        Ok(rows
            .next()
            .await?
            .map(|row| row.get::<i64>(0))
            .transpose()?)
    }

    pub(super) async fn due(&self, at: i64, recovering: bool) -> Result<Vec<(Uuid, Uuid)>> {
        // Avoid decoding the tree on idle ticks. On a busy tick validate the
        // whole queue once rather than loading all snapshots per blocked run.
        if self.next_deadline().await?.is_none_or(|next| next > at) {
            let conn = self.db.lock().await;
            if recovering
                || conn
                    .query("SELECT id FROM tasks WHERE due_at=-2 LIMIT 1", ())
                    .await?
                    .next()
                    .await?
                    .is_none()
            {
                return Ok(vec![]);
            }
        }
        let tree = self.tree().await?;
        let mut eligible = Vec::new();
        for task in tree.nodes.values() {
            let run = &task.current;
            let due =
                run.status == Status::Scheduled && run.scheduled_at.is_some_and(|ms| ms <= at);
            if (due || !recovering && run.status == Status::Queued)
                && (recovering || task.subtree_wait.is_none() && tree.dispatchable(task).is_ok())
            {
                eligible.push(task);
            }
        }
        eligible.sort_by_key(|t| {
            (
                std::cmp::Reverse(t.priority),
                t.current.scheduled_at.unwrap_or(t.current.created_at),
                t.sort_order,
                t.id,
            )
        });
        Ok(eligible.into_iter().map(|t| (t.id, t.current.id)).collect())
    }

    pub(super) async fn mark_missed(&self, at: i64) -> Result<()> {
        for (id, run) in self.due(at, true).await? {
            self.change(id, run, |task| {
                task.current.status = Status::NeedsConfirmation;
                Ok(())
            })
            .await?;
        }
        Ok(())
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

    pub(super) async fn projects(&self) -> Result<ProjectCatalog> {
        let conn = self.db.lock().await;
        catalog(&conn).await
    }

    pub(super) async fn save_projects(
        &self,
        mut next: ProjectCatalog,
        acp: &acp::AcpManager,
    ) -> Result<ProjectCatalog> {
        let conn = self.db.lock().await;
        let current = catalog(&conn).await?;
        next.validate_against(&current, acp).await?;
        if next.removes_project(&current) {
            let mut rows = conn.query("SELECT snapshot FROM tasks", ()).await?;
            while let Some(row) = rows.next().await? {
                let task = decode(row)?;
                if !next.contains(&task.project_id) {
                    return Err(Error::Invalid("projects with tasks must remain archived"));
                }
            }
        }
        save_catalog(&conn, &mut next).await?;
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[tokio::test]
    async fn reopening_recovers_unassigned_tasks_once_without_granting_access() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let existing = Uuid::new_v4();
        let (task, _) = store
            .create(
                existing,
                Input {
                    project_id: Some("p".into()),
                    title: "Plan".into(),
                    ..Input::default()
                },
            )
            .await
            .unwrap();
        let mut snapshot = serde_json::to_value(task).unwrap();
        snapshot["project_id"] = json!(null);
        snapshot["input"]["project_id"] = json!(null);
        snapshot["input"]["workspace_id"] = json!("");
        let root = Uuid::new_v4();
        let child = Uuid::new_v4();
        for (id, parent) in [(root, None), (child, Some(root))] {
            snapshot["id"] = json!(id);
            snapshot["parent_id"] = json!(parent);
            store
                .db
                .lock()
                .await
                .execute(
                    "INSERT INTO tasks(id, snapshot, updated_at) VALUES (?, ?, 0)",
                    (id.to_string(), snapshot.to_string()),
                )
                .await
                .unwrap();
        }
        drop(store);

        let store = Store::open(dir.path()).await.unwrap();
        let recovered = store.get(root).await.unwrap();
        assert_eq!(recovered.input.project_id, None);
        assert_eq!(
            store.get(child).await.unwrap().project_id,
            recovered.project_id
        );
        assert_eq!(store.get(existing).await.unwrap().project_id, "p");
        let projects = store.projects().await.unwrap();
        assert!(matches!(
            projects.workspace(&recovered.project_id),
            Err(Error::Conflict("project is archived"))
        ));
        drop(store);

        let store = Store::open(dir.path()).await.unwrap();
        assert_eq!(store.projects().await.unwrap().revision, 2);
        assert_eq!(
            store.get(root).await.unwrap().project_id,
            recovered.project_id
        );
    }

    #[test]
    fn retired_checklists_are_notes_and_history_only() {
        let mut snapshot = json!(
            Task::new(
                Uuid::new_v4(),
                Input {
                    project_id: Some("p".into()),
                    title: "Study".into(),
                    description: "Outline".into(),
                    ..Default::default()
                }
            )
            .unwrap()
        );
        snapshot["input"]["criteria"] = json!([]);
        snapshot["criteria"] = json!([
            {"description":"Original evidence","accepted_at_version":2},
            {"description":"Open question","accepted_at_version":null}
        ]);
        snapshot["decisions"] = json!([{"at":1,"version":2,"reviewer":"user","criterion_revision":1,"evidence_sha256":null,
            "action":{"kind":"verify","evidence":"original proof","note":"reviewed"}}]);
        let task = decode_snapshot(&snapshot.to_string()).unwrap();
        assert_eq!(
            task.description,
            "Outline\n\n- [x] Original evidence\n\n- [ ] Open question"
        );
        let value = json!(task);
        assert!(value.get("criteria").is_none() && value["input"].get("criteria").is_none());
        assert_eq!(value["decisions"], snapshot["decisions"]);
        assert_eq!(json!(decode_snapshot(&value.to_string()).unwrap()), value);
        assert!(serde_json::from_value::<Input>(snapshot["input"].clone()).is_err());
        assert!(
            serde_json::from_value::<Command>(json!({"version":1,"action":{"kind":"verify"}}))
                .is_err()
        );
    }

    #[tokio::test]
    async fn tasks_require_a_project_or_parent() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        let input = Input {
            title: "Plan".into(),
            ..Input::default()
        };
        assert!(matches!(
            store.create(Uuid::new_v4(), input).await,
            Err(Error::Invalid(_))
        ));
        assert!(store.list(false).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn editing_running_branch_preserves_dispatched_context_and_run() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let parent = Uuid::new_v4();
        let child = Uuid::new_v4();
        let plan = json!({"project_id":"p","title":"Parent"});
        store
            .create(parent, serde_json::from_value(plan).unwrap())
            .await
            .unwrap();
        let input = json!({"parent_id":parent,"title":"Child","harness_id":"h"});
        let (task, _) = store
            .create(child, serde_json::from_value(input).unwrap())
            .await
            .unwrap();
        let run = task.current.id;
        let turn = Uuid::new_v4();
        store
            .register_turn(child, run, "Child", TurnOrigin::Chat, |task| {
                task.current.binding = Some(Binding {
                    session_id: "session".into(),
                    turn_id: turn,
                });
                task.current.status = Status::Running;
                Ok(())
            })
            .await
            .unwrap();
        for id in [parent, child] {
            let version = store.get(id).await.unwrap().version;
            let command = |action| {
                serde_json::from_value(json!({
                    "version":version, "reviewer":"user", "action":action
                }))
                .unwrap()
            };
            let movement = command(json!({"kind":"move","parent_id":null,"sort_order":1}));
            assert!(matches!(
                store.command(id, movement).await,
                Err(Error::Conflict(_))
            ));
            let edit = command(json!({
                "kind":"edit", "title":"Updated", "description":"Revised",
                "constraints":["new"], "priority":1, "depends_on":[]
            }));
            store.command(id, edit).await.unwrap();
        }
        store
            .finish_turn(
                child,
                run,
                turn,
                ExecutionResult {
                    stop_reason: Some("end_turn".into()),
                    assistant_text: "done".into(),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        let task = store.get(child).await.unwrap();
        assert_eq!(task.title, "Updated");
        assert_eq!(store.get(parent).await.unwrap().title, "Updated");
        assert_eq!(task.current.id, run);
        let sent = task.current.task_context.unwrap();
        assert_eq!(sent["task"]["title"], "Child");
        assert_eq!(sent["ancestors"][0]["title"], "Parent");
        assert_eq!(sent["constraints"], json!([]));
    }

    #[tokio::test]
    async fn reopen_preserves_checkpoint_and_review() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        let parent = Uuid::new_v4();
        let other = Uuid::new_v4();
        let task_id = Uuid::new_v4();
        store.seed_project().await;
        for id in [parent, other] {
            let input =
                serde_json::from_value(json!({"project_id":"p","description":"study"})).unwrap();
            store.create(id, input).await.unwrap();
        }
        let (task, _) = store
            .create(
                task_id,
                serde_json::from_value(json!({
                    "description":"test","harness_id":"h","workspace_id":"ws","parent_id":parent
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
        let decision = store.get(parent).await.unwrap();
        drop(store);
        let reopened = Store::open(dir.path()).await.unwrap();
        assert_eq!(json!(reopened.get(task_id).await.unwrap()), json!(accepted));
        assert_eq!(json!(reopened.get(parent).await.unwrap()), json!(decision));
        assert_eq!(reopened.list(false).await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn completed_branches_reopen_atomically_and_survive_restart() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let root = Uuid::new_v4();
        let leaf = Uuid::new_v4();
        let sibling = Uuid::new_v4();
        let cmd = |version: u64, action: serde_json::Value| {
            serde_json::from_value(json!({"version":version,"reviewer":"user","action":action}))
                .unwrap()
        };
        let complete = |v| cmd(v, json!({"kind":"complete"}));
        for (id, parent) in [(root, None), (leaf, Some(root)), (sibling, Some(root))] {
            store
                .create(
                    id,
                    serde_json::from_value(
                        json!({"project_id":"p","parent_id":parent,"title":"Plan"}),
                    )
                    .unwrap(),
                )
                .await
                .unwrap();
        }
        for id in [leaf, sibling, root] {
            store.command(id, complete(1)).await.unwrap();
        }
        let child = Uuid::new_v4();
        let invalid =
            serde_json::from_value(json!({"title":"Cycle","parent_id":leaf,"depends_on":[root]}))
                .unwrap();
        assert!(store.create(child, invalid).await.is_err());
        assert_eq!(store.get(root).await.unwrap().status, TaskStatus::Done);
        assert_eq!(store.get(leaf).await.unwrap().version, 2);
        let input = Input {
            title: "Next".into(),
            parent_id: Some(leaf),
            ..Input::default()
        };
        assert!(store.create(child, input.clone()).await.unwrap().1);
        assert!(!store.create(child, input).await.unwrap().1);
        drop(store);
        let store = Store::open(dir.path()).await.unwrap();
        let parent = store.get(root).await.unwrap();
        assert_eq!(parent.status, TaskStatus::InProgress);
        assert_eq!(parent.progress.done, 1);
        assert_eq!(parent.version, 3);
        assert_eq!(store.get(sibling).await.unwrap().status, TaskStatus::Done);
        store.command(child, complete(1)).await.unwrap();
        store.command(leaf, complete(3)).await.unwrap();
        store.command(root, complete(3)).await.unwrap();
        let edited = store.command(child,cmd(2,json!({"kind":"edit","title":"Revised","description":"","priority":0,"constraints":[],"depends_on":[]}))).await.unwrap();
        assert_eq!(edited.status, TaskStatus::Todo);
        assert_eq!(
            store.get(root).await.unwrap().status,
            TaskStatus::InProgress
        );
        assert_eq!(
            store.get(leaf).await.unwrap().status,
            TaskStatus::InProgress
        );
    }

    #[tokio::test]
    async fn archive_preserves_nested_archives_and_blocks_mutations_across_restart() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let [root, branch, leaf] = std::array::from_fn(|_| Uuid::new_v4());
        let input = |parent: Option<Uuid>| {
            serde_json::from_value(json!({
                "title":"Plan","project_id":"p","parent_id":parent
            }))
            .unwrap()
        };
        for (id, parent) in [(root, None), (branch, Some(root)), (leaf, Some(branch))] {
            store.create(id, input(parent)).await.unwrap();
        }
        let cmd = |version, kind: &str| {
            serde_json::from_value(json!({
                "version":version, "reviewer":"user", "action":{"kind":kind}
            }))
            .unwrap()
        };
        store.command(leaf, cmd(1, "complete")).await.unwrap();
        store.command(leaf, cmd(2, "archive")).await.unwrap();
        store.command(root, cmd(1, "archive")).await.unwrap();
        drop(store);
        let store = Store::open(dir.path()).await.unwrap();
        assert_eq!(store.get(branch).await.unwrap().archived_by, Some(root));
        assert!(store.command(branch, cmd(2, "pause")).await.is_err());
        assert!(store.command(leaf, cmd(3, "restore")).await.is_err());
        assert!(
            store
                .create(Uuid::new_v4(), input(Some(branch)))
                .await
                .is_err()
        );
        store.command(root, cmd(2, "restore")).await.unwrap();
        assert_eq!(store.get(branch).await.unwrap().archived_by, None);
        assert_eq!(store.get(leaf).await.unwrap().archived_by, Some(leaf));
        let restored = store.command(leaf, cmd(3, "restore")).await.unwrap();
        assert_eq!(restored.status, TaskStatus::Done);
        assert_eq!(restored.parent_id, Some(branch));
        assert_eq!(restored.decisions.len(), 3);
    }

    #[tokio::test]
    async fn moves_resolve_dense_sibling_order_and_preserve_subtrees() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let [root, a, b, c, leaf] = std::array::from_fn(|_| Uuid::new_v4());
        for (id, parent, rank) in [
            (root, None, 1),
            (a, Some(root), 1),
            (b, Some(root), 2),
            (c, None, 3),
            (leaf, Some(c), 1),
        ] {
            store
                .create(
                    id,
                    serde_json::from_value(json!({"project_id":"p", "parent_id":parent,
                "title":"Task", "sort_order":rank}))
                    .unwrap(),
                )
                .await
                .unwrap();
        }
        let cmd = |version, parent: Option<Uuid>, before: Option<Uuid>, after: Option<Uuid>| {
            serde_json::from_value(json!({"version":version,"reviewer":"user","action":{
                "kind":"move","parent_id":parent,"before_id":before,"after_id":after}}))
            .unwrap()
        };
        store
            .command(c, cmd(1, Some(root), Some(b), None))
            .await
            .unwrap();
        let tree = store.tree().await.unwrap();
        assert_eq!(tree.children_of(root), &[a, c, b]);
        assert_eq!(tree.children_of(c), &[leaf]);
        assert!(
            store
                .command(c, cmd(2, Some(root), Some(leaf), None))
                .await
                .is_err()
        );
        assert!(
            store
                .command(c, cmd(2, Some(leaf), None, None))
                .await
                .is_err()
        );
        store
            .command(c, cmd(2, Some(root), None, Some(b)))
            .await
            .unwrap();
        assert_eq!(store.tree().await.unwrap().children_of(root), &[a, b, c]);
        let moved = store.command(c, cmd(3, None, None, None)).await.unwrap();
        assert_eq!(moved.parent_id, None);
        assert!(moved.sort_order > store.get(root).await.unwrap().sort_order);
    }

    #[tokio::test]
    async fn nested_tasks_validate_links_inherit_context_and_roll_up_only_after_review() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let [root, branch, leaf, dependent, other] = std::array::from_fn(|_| Uuid::new_v4());
        for (id, input) in [
            (
                root,
                json!({"project_id":"p","title":"Plan","constraints":["one"]}),
            ),
            (
                branch,
                json!({"parent_id":root,"title":"Group","constraints":["two"]}),
            ),
            (leaf, json!({"parent_id":branch,"title":"Do"})),
            (
                dependent,
                json!({"project_id":"p","title":"Next","depends_on":[branch]}),
            ),
            (other, json!({"project_id":"p","title":"Other"})),
        ] {
            let (task, created) = store
                .create(id, serde_json::from_value(input).unwrap())
                .await
                .unwrap();
            assert!(created);
            assert!(json!(task).get("current").is_none());
            assert_eq!(task.input.workspace_id, "ws");
        }
        let cmd = |version: u64, action: serde_json::Value| {
            serde_json::from_value(json!({"version":version,"reviewer":"user","action":action}))
                .unwrap()
        };
        let move_to = |parent| cmd(1, json!({"kind":"move","parent_id":parent,"sort_order":5}));
        assert!(store.command(root, move_to(leaf)).await.is_err());
        assert!(store.command(dependent, move_to(branch)).await.is_err());
        assert!(
            store
                .command(branch, cmd(1, json!({"kind":"complete"})))
                .await
                .is_err()
        );
        assert!(
            store
                .create(
                    Uuid::new_v4(),
                    serde_json::from_value(
                        json!({"project_id":"different","title":"bad","parent_id":root})
                    )
                    .unwrap()
                )
                .await
                .is_err()
        );
        let tree = store.tree().await.unwrap();
        let ctx = tree.context(tree.get(leaf).unwrap()).unwrap();
        assert_eq!(ctx["constraints"], json!(["one", "two"]));
        assert_eq!(ctx["ancestors"][0]["task_id"], json!(root));
        assert_eq!(tree.get(dependent).unwrap().status, TaskStatus::Blocked);
        store
            .command(root, cmd(1, json!({"kind":"pause"})))
            .await
            .unwrap();
        let tree = store.tree().await.unwrap();
        assert!(tree.dispatchable(tree.get(leaf).unwrap()).is_err());
        store
            .command(root, cmd(2, json!({"kind":"resume"})))
            .await
            .unwrap();
        store
            .command(leaf, cmd(1, json!({"kind":"complete"})))
            .await
            .unwrap();
        let tree = store.tree().await.unwrap();
        let group = tree.get(branch).unwrap();
        assert_eq!(group.status, TaskStatus::InReview);
        assert_eq!(group.progress.done, 1);
        assert_eq!(
            tree.context(group).unwrap()["completed_children"][0]["summary"],
            ""
        );
        assert_eq!(
            tree.context(group).unwrap()["completed_children"][0]["title"],
            "Do"
        );
        assert_eq!(tree.get(root).unwrap().progress.done, 0);
        store.command(branch, move_to(other)).await.unwrap();
        store
            .command(branch, cmd(2, json!({"kind":"complete"})))
            .await
            .unwrap();
        let tree = store.tree().await.unwrap();
        assert_eq!(tree.get(other).unwrap().status, TaskStatus::InReview);
        assert_eq!(tree.get(root).unwrap().progress.total, 0);
        assert_eq!(tree.get(dependent).unwrap().status, TaskStatus::Todo);
        let remove = || Removal {
            id: other,
            version: 1,
            tasks: [(leaf, 2), (branch, 3)].into_iter().collect(),
        };
        assert!(store.remove(remove()).await.is_err());
        store
            .remove(Removal {
                id: dependent,
                version: 1,
                tasks: Default::default(),
            })
            .await
            .unwrap();
        let mut stale = remove();
        stale.tasks.remove(&leaf);
        assert!(store.remove(stale).await.is_err());
        store.remove(remove()).await.unwrap();
        assert_eq!(store.list(false).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn order_tracks_live_siblings_without_rewriting_explicit_links() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let [a, b, c, d, child] = std::array::from_fn(|_| Uuid::new_v4());
        let create = |id, body| store.create(id, serde_json::from_value(body).unwrap());
        let command = |id, version, action| {
            store.command(
                id,
                serde_json::from_value(json!({
                    "reviewer":"user", "version":version, "action":action
                }))
                .unwrap(),
            )
        };
        create(a, json!({"project_id":"p","title":"A"}))
            .await
            .unwrap();
        create(b, json!({"project_id":"p","title":"B","ordered":true}))
            .await
            .unwrap();
        create(c, json!({"project_id":"p","title":"C"}))
            .await
            .unwrap();
        create(
            d,
            json!({"project_id":"p","title":"D","ordered":true,"depends_on":[c]}),
        )
        .await
        .unwrap();
        create(child, json!({"parent_id":d,"title":"Child"}))
            .await
            .unwrap();
        assert_eq!(store.get(d).await.unwrap().order_blocked_by, Some(a));
        assert_eq!(store.get(child).await.unwrap().order_blocked_by, Some(a));
        assert!(command(b, 1, json!({"kind":"complete"})).await.is_err());
        command(c, 1, json!({"kind":"complete"})).await.unwrap();
        command(a, 1, json!({"kind":"archive"})).await.unwrap();
        assert_eq!(store.get(d).await.unwrap().order_blocked_by, Some(b));
        command(b, 1, json!({"kind":"complete"})).await.unwrap();
        assert!(store.get(child).await.unwrap().order_blocked_by.is_none());
        command(a, 2, json!({"kind":"restore"})).await.unwrap();
        assert_eq!(store.get(b).await.unwrap().status, TaskStatus::Done);
        assert_eq!(store.get(d).await.unwrap().order_blocked_by, Some(a));
        command(a, 3, json!({"kind":"move","parent_id":null,"after_id":d}))
            .await
            .unwrap();
        assert!(store.get(child).await.unwrap().order_blocked_by.is_none());
        command(a, 4, json!({"kind":"move","parent_id":null,"before_id":d}))
            .await
            .unwrap();
        assert_eq!(store.get(d).await.unwrap().order_blocked_by, Some(a));
        let mut edit = json!({"kind":"edit","title":"Edited","description":"","priority":1,"constraints":[],"depends_on":[c]});
        let preserved = command(d, 1, edit.clone()).await.unwrap();
        assert!(preserved.ordered);
        edit["ordered"] = json!(false);
        command(d, 2, edit).await.unwrap();
        drop(store);
        let store = Store::open(dir.path()).await.unwrap();
        let task = store.get(d).await.unwrap();
        assert!(!task.ordered);
        assert!(task.input.ordered);
        assert_eq!(task.depends_on, [c]);
        assert!(task.order_blocked_by.is_none());
        assert!(store.get(child).await.unwrap().order_blocked_by.is_none());
    }

    #[tokio::test]
    async fn ordering_rejects_cycles_through_a_later_branch_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let [a, b, child] = std::array::from_fn(|_| Uuid::new_v4());
        for (id, body) in [
            (a, json!({"project_id":"p","title":"First"})),
            (b, json!({"project_id":"p","title":"Second","ordered":true})),
            (child, json!({"parent_id":b,"title":"Child"})),
        ] {
            store
                .create(id, serde_json::from_value(body).unwrap())
                .await
                .unwrap();
        }
        let command = |action| {
            store.command(
                a,
                serde_json::from_value(json!({
                    "version":1,"reviewer":"user","action":action
                }))
                .unwrap(),
            )
        };
        for dependency in [b, child] {
            let edit = json!({"kind":"edit","title":"Cycle","description":"","priority":0,"constraints":[],"depends_on":[dependency]});
            assert!(matches!(command(edit).await, Err(Error::Conflict(_))));
        }
        let first = store.get(a).await.unwrap();
        assert_eq!(first.title, "First");
        assert_eq!(first.version, 1);
        assert!(first.depends_on.is_empty());
    }

    #[tokio::test]
    async fn ready_queue_survives_restart_and_respects_priority_and_dependencies() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let [early, urgent, blocked] = std::array::from_fn(|_| Uuid::new_v4());
        for (id, priority, deps) in [
            (early, 1, vec![]),
            (urgent, 5, vec![]),
            (blocked, 10, vec![early]),
        ] {
            let input =
                serde_json::from_value(json!({"project_id":"p","title":"queue","harness_id":"h",
                "when_ready":true,"priority":priority,"depends_on":deps}))
                .unwrap();
            store.create(id, input).await.unwrap();
        }
        drop(store);
        let store = Store::open(dir.path()).await.unwrap();
        store.mark_missed(now()).await.unwrap();
        let due = store.due(now(), false).await.unwrap();
        assert_eq!(
            due.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            [urgent, early]
        );
        assert_eq!(
            store.get(blocked).await.unwrap().current.status,
            Status::Queued
        );
        store
            .change(urgent, due[0].1, |task| {
                task.current.status = Status::Preparing;
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(store.due(now(), false).await.unwrap(), [due[1]]);
    }
}

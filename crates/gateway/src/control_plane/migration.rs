//! One-way upgrade from the two-table layout. No application writes the legacy
//! goal table. A failed conversion rolls back snapshots, IDs and unique claims.
use super::projects::ProjectCatalog;
use super::*;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
struct LegacyGoal {
    id: Uuid,
    original: Input,
    status: String,
    version: u64,
    criteria: Vec<Criterion>,
    history: Vec<Record>,
    created_at: i64,
    updated_at: i64,
}

#[derive(Deserialize)]
struct LegacyTask {
    id: Uuid,
    input: Input,
    #[serde(default)]
    goal_constraints: Vec<String>,
    #[serde(default)]
    version: u64,
    created_at: i64,
    updated_at: i64,
    current: Run,
    history: Vec<Run>,
}

impl Store {
    pub(super) async fn migrate(&self, acp: &acp::AcpManager) -> Result<()> {
        let catalog = self.projects(acp).await?;
        self.upgrade(&catalog).await?;
        let roots = {
            let conn = self.db.lock().await;
            let mut rows = conn
                .query("SELECT old_id,new_id FROM migrated_roots", ())
                .await?;
            let mut roots = HashMap::new();
            while let Some(row) = rows.next().await? {
                roots.insert(row.get::<String>(0)?, row.get::<String>(1)?);
            }
            roots
        };
        acp.migrate_task_bindings(&roots).await?;
        Ok(())
    }

    pub(super) async fn upgrade(&self, catalog: &ProjectCatalog) -> Result<()> {
        let mut conn = self.db.lock().await;
        let mut rows = conn
            .query(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='goals'",
                (),
            )
            .await?;
        let has_goals = rows.next().await?.is_some();
        drop(rows);
        let mut goals = vec![];
        if has_goals {
            let mut rows = conn.query("SELECT snapshot FROM goals", ()).await?;
            while let Some(row) = rows.next().await? {
                goals.push(serde_json::from_str::<LegacyGoal>(&row.get::<String>(0)?)?);
            }
        } else {
            // The first standalone release predates the goals table. A tree
            // upgrade commits every snapshot together, so sampling one suffices.
            let mut rows = conn.query("SELECT snapshot FROM tasks LIMIT 1", ()).await?;
            let Some(row) = rows.next().await? else {
                return Ok(());
            };
            let sample: serde_json::Value = serde_json::from_str(&row.get::<String>(0)?)?;
            if sample.get("parent_id").is_some() {
                return Ok(());
            }
        }
        let mut rows = conn.query("SELECT snapshot FROM tasks", ()).await?;
        let mut tasks = vec![];
        while let Some(row) = rows.next().await? {
            tasks.push(serde_json::from_str::<LegacyTask>(&row.get::<String>(0)?)?);
        }
        drop(rows);
        let mut taken: HashSet<_> = tasks.iter().map(|t| t.id).collect();
        let mut rows = conn
            .query("SELECT id FROM removed_work WHERE kind='task'", ())
            .await?;
        while let Some(row) = rows.next().await? {
            if let Ok(id) = row.get::<String>(0)?.parse() {
                taken.insert(id);
            }
        }
        drop(rows);
        let mut roots = HashMap::new();
        let mut tree = Tree::default();
        let tx = conn.transaction().await?;
        for goal in goals {
            let id = if taken.contains(&goal.id) {
                Uuid::new_v4()
            } else {
                goal.id
            };
            taken.insert(id);
            roots.insert(goal.id, id);
            tx.execute(
                "INSERT INTO migrated_roots(old_id,new_id) VALUES (?,?)",
                (goal.id.to_string(), id.to_string()),
            )
            .await?;
            let mut input = goal.original;
            let children: Vec<_> = tasks
                .iter()
                .filter(|t| t.input.parent_id == Some(goal.id))
                .collect();
            if input.project_id.is_none()
                && let Some((owner, ws)) = catalog.legacy_owner(&goal.id.to_string())
                && children.iter().all(|t| t.input.workspace_id == ws)
            {
                input.project_id = Some(owner.to_string());
            }
            input.workspace_id = input
                .project_id
                .as_deref()
                .and_then(|p| catalog.bound_workspace(p))
                .map(String::from)
                .or_else(|| children.first().map(|t| t.input.workspace_id.clone()))
                .unwrap_or_default();
            input.normalize()?;
            let mut node = Task::new(id, input);
            node.created_at = goal.created_at;
            node.sort_order = goal.created_at;
            node.updated_at = goal.updated_at;
            node.version = goal.version;
            node.criteria = goal.criteria;
            node.decisions = goal.history;
            node.completed = goal.status == "closed";
            node.paused = goal.status == "paused";
            tree.nodes.insert(id, node);
        }
        for old in tasks {
            let mut input = old.input;
            input.parent_id = input.parent_id.and_then(|id| roots.get(&id).copied());
            if let Some(parent) = input.parent_id {
                let p = tree.get(parent)?;
                if p.input.workspace_id != input.workspace_id {
                    // Ambiguous historical links never confer project access.
                    input.parent_id = None;
                } else {
                    input.project_id = p.project_id.clone();
                }
            }
            if input.parent_id.is_none() {
                input.constraints = old.goal_constraints;
            }
            input.normalize()?;
            let mut node = Task::new(old.id, input);
            node.created_at = old.created_at;
            node.sort_order = old.created_at;
            node.updated_at = old.updated_at;
            node.version = old.version;
            node.current = old.current;
            if node.current.attempt == 1 {
                node.current.scheduled_at = node.input.scheduled_at;
            } else if let Some(first) = node.history.first_mut() {
                first.scheduled_at = node.input.scheduled_at;
            }
            node.history = old.history;
            tree.nodes.insert(old.id, node);
        }
        tree.refresh()?;
        for node in tree.nodes.values() {
            store::save(&tx, node).await?;
        }
        if has_goals {
            tx.execute("DROP TABLE goals", ()).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn standalone_database_without_goals_preserves_unscoped_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        let id = Uuid::new_v4();
        let task = json!({
            "id":id,"input":{"objective":"standalone","workspace_id":"old","harness_id":"h"},
            "created_at":1,"updated_at":2,"status":"failed",
            "current":{"id":Uuid::new_v4(),"attempt":1,"status":"failed","created_at":1},
            "history":[]
        });
        store
            .db
            .lock()
            .await
            .execute(
                "INSERT INTO tasks(id,snapshot,updated_at) VALUES (?,?,2)",
                (id.to_string(), task.to_string()),
            )
            .await
            .unwrap();
        store.upgrade(&ProjectCatalog::default()).await.unwrap();
        store.upgrade(&ProjectCatalog::default()).await.unwrap();
        let task = store.get(id).await.unwrap();
        assert!(task.project_id.is_none());
        assert_eq!(task.title, "standalone");
        assert_eq!(task.status, TaskStatus::Blocked);
    }

    #[tokio::test]
    async fn legacy_collision_preserves_run_and_review_and_upgrade_is_repeatable() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).await.unwrap();
        store.seed_project().await;
        let catalog = ProjectCatalog::from_snapshot(
            r#"{"revision":1,"projects":[{"id":"p","name":"P","workspaceId":"ws"}]}"#,
        )
        .unwrap();
        let id = Uuid::new_v4();
        let criterion = Uuid::new_v4();
        let run = Uuid::new_v4();
        let hash = digest("snapshot");
        let goal = json!({
            "id":id,"original":{"project_id":"p","objective":"Study\nLong description",
                "constraints":["read only"],"criteria":[{"id":criterion,"description":"report"}]},
            "created_at":1,"updated_at":3,"version":3,"status":"closed",
            "criteria":[{"id":criterion,"description":"report","revision":1,"accepted_at_version":2}],
            "history":[{"version":2,"reviewer":"user","at":2,"criterion_revision":1,
                "action":{"kind":"accept","criterion_id":criterion,"task_id":id,"run_id":run,"note":"checked"},
                "evidence_sha256":hash},{"version":3,"reviewer":"user","at":3,"action":{"kind":"close"}}]
        });
        let task = json!({
            "id":id,"input":{"goal_id":id,"objective":"run","workspace_id":"ws","harness_id":"h"},
            "created_at":1,"updated_at":2,"version":7,"status":"accepted",
            "current":{"id":run,"attempt":2,"status":"succeeded","created_at":1,"finished_at":2,
                "goal_context":{"objective":"Study","version":1,"constraints":["read only"]},
                "checkpoint":{"completed":["read"]},
                "review":{"decision":"accept","reviewer":"user","at":2,"note":"checked","evidence":"snapshot","evidence_sha256":hash}},
            "history":[{"id":Uuid::new_v4(),"attempt":1,"status":"failed","created_at":1}]
        });
        {
            let conn = store.db.lock().await;
            conn.execute("CREATE TABLE goals(id TEXT PRIMARY KEY,snapshot TEXT NOT NULL,updated_at INTEGER NOT NULL)",()).await.unwrap();
            conn.execute(
                "INSERT INTO goals VALUES (?,?,3)",
                (id.to_string(), goal.to_string()),
            )
            .await
            .unwrap();
            conn.execute(
                "INSERT INTO tasks(id,snapshot,updated_at) VALUES (?,?,2)",
                (id.to_string(), task.to_string()),
            )
            .await
            .unwrap();
        }
        store.upgrade(&catalog).await.unwrap();
        drop(store);
        let store = Store::open(dir.path()).await.unwrap();
        store.upgrade(&catalog).await.unwrap();
        let tree = store.tree().await.unwrap();
        assert_eq!(tree.nodes.len(), 2);
        let child = tree.get(id).unwrap();
        let root = tree.get(child.parent_id.unwrap()).unwrap();
        assert_ne!(root.id, id);
        assert_eq!(root.title, "Study");
        assert_eq!(root.description, "Study\nLong description");
        assert_eq!(root.status, TaskStatus::Done);
        assert_eq!(root.progress.done, 1);
        assert_eq!(root.constraints, ["read only"]);
        assert_eq!(json!(root.decisions)[0]["evidence_sha256"], hash);
        assert_eq!(json!(root.decisions)[1]["action"]["kind"], "complete");
        assert_eq!(child.project_id.as_deref(), Some("p"));
        assert_eq!(child.current.id, run);
        assert_eq!(child.accepted_digest().unwrap(), hash);
        assert_eq!(json!(child.current)["checkpoint"]["completed"][0], "read");
        assert_eq!(child.history[0].status, Status::Failed);
        assert_eq!(child.current.task_context.as_ref().unwrap()["version"], 1);
    }
}

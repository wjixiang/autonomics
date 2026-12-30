//! Validate one reviewed set of task assignments, then reserve all of its
//! attempts together. The scheduler rechecks dependencies before each launch.
use super::*;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum DispatchScope {
    Task,
    Subtree,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct DispatchNode {
    version: u64,
    harness_id: Option<String>,
    session_id: Option<String>,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct DispatchRequest {
    project_id: String,
    scope: DispatchScope,
    execution_policy: Option<TaskExecutionPolicy>,
    // All reviewed nodes, including skipped ones. A missing target on a
    // dispatchable node is an error, never permission to silently omit it.
    tasks: HashMap<Uuid, DispatchNode>,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(crate) struct DispatchResult {
    queued: Vec<Uuid>,
    skipped: Vec<Uuid>,
}

impl ControlPlane {
    pub(super) async fn dispatch(
        &self,
        root: Uuid,
        request: DispatchRequest,
    ) -> Result<DispatchResult> {
        // Serialize session selection with claim, binding, and deletion. Never
        // await ACP while holding the task database connection.
        let _gate = self.work_gate.lock().await;
        let enabled: HashSet<_> = self
            .acp
            .list_harnesses()
            .await?
            .into_iter()
            .filter(|h| h.enabled)
            .map(|h| h.id)
            .collect();
        let mut sessions = HashSet::new();
        let mut workspace = None;
        for (&id, node) in &request.tasks {
            if let Some(harness) = &node.harness_id
                && !enabled.contains(harness)
            {
                return Err(Error::Conflict("select an enabled harness"));
            }
            if let Some(session_id) = &node.session_id {
                if !sessions.insert(session_id) {
                    return Err(Error::Invalid("each session can receive only one task"));
                }
                let session = self
                    .acp
                    .idle_work_session(session_id)
                    .await
                    .map_err(|_| Error::Conflict("assigned session is no longer available"))?;
                if node.harness_id.as_ref() != Some(&session.harness_id)
                    || !session.work_context.is_some_and(|work| {
                        work.project_id == request.project_id && work.task_id == id
                    })
                    || workspace.is_some() && workspace != session.workspace_id
                {
                    return Err(Error::Conflict("session assignment changed"));
                }
                workspace = session.workspace_id;
            }
        }
        let result = self
            .store
            .enqueue_dispatch(root, request, workspace.as_deref())
            .await?;
        self.schedule_changed.notify_one();
        Ok(result)
    }
}

impl Store {
    async fn enqueue_dispatch(
        &self,
        root: Uuid,
        mut request: DispatchRequest,
        workspace: Option<&str>,
    ) -> Result<DispatchResult> {
        let mut conn = self.db.lock().await;
        let mut tree = store::load(&conn).await?;
        let task = tree.get(root)?;
        if task.project_id != request.project_id
            || workspace.is_some_and(|w| w != task.input.workspace_id)
        {
            return Err(Error::Conflict("dispatch outside project workspace"));
        }
        store::project_access(&conn, task).await?;
        task.active()?;
        tree.require_path(task)?;
        // A claim can reserve an idle session before its worker has bound
        // the turn. Check the durable reservations as well as ACP liveness.
        let reserved: HashSet<_> = tree
            .nodes
            .values()
            .filter_map(|task| task.current.reserved_session())
            .collect();
        if request
            .tasks
            .values()
            .filter_map(|node| node.session_id.as_deref())
            .any(|id| reserved.contains(id))
        {
            return Err(Error::Conflict("assigned session already has a task"));
        }
        if matches!(request.scope, DispatchScope::Subtree) && request.execution_policy.is_some() {
            return Err(Error::Invalid(
                "execution policies apply to one task at a time",
            ));
        }
        let ids = match request.scope {
            DispatchScope::Task => vec![root],
            DispatchScope::Subtree => tree
                .subtree(root)
                .into_iter()
                .filter(|id| tree.nodes[id].archived_by.is_none())
                .collect(),
        };
        let mut queued = vec![];
        let mut skipped = vec![];
        let mut inactive = HashSet::new();
        // Tree::subtree returns parents first. A paused branch stays paused,
        // but a parent with an existing attempt can have new planned children.
        for id in ids {
            let node = request
                .tasks
                .remove(&id)
                .ok_or(Error::Conflict("dispatch scope changed"))?;
            let task = tree.nodes.get_mut(&id).ok_or(Error::Missing)?;
            task.check_version(node.version)?;
            if task.active().is_err()
                || task
                    .parent_id
                    .is_some_and(|parent| inactive.contains(&parent))
            {
                inactive.insert(id);
            }
            if inactive.contains(&id) || !task.current.is_planned() {
                if node.harness_id.is_some() || node.session_id.is_some() {
                    return Err(Error::Conflict("task is no longer dispatchable"));
                }
                skipped.push(id);
                continue;
            }
            task.plan_run(StartTask {
                version: node.version,
                execution_policy: request.execution_policy.take(),
                harness_id: node
                    .harness_id
                    .ok_or(Error::Invalid("missing agent assignment"))?,
                await_claim: false,
                when_ready: true,
                scheduled_at: None,
            })?;
            task.current.claimed_session_id = node.session_id;
            task.current.dispatch_root_id = Some(root);
            task.bump();
            queued.push(id);
        }
        if !request.tasks.is_empty() || queued.is_empty() {
            return Err(Error::Conflict("dispatch scope changed or already queued"));
        }
        for &id in &queued {
            let mut node = tree.take(id)?;
            tree.freeze_spec(&mut node)?;
            tree.nodes.insert(id, node);
        }
        tree.refresh()?;
        let tx = conn.transaction().await?;
        for &id in &queued {
            store::save(&tx, tree.get(id)?).await?;
        }
        tx.commit().await?;
        Ok(DispatchResult { queued, skipped })
    }
}

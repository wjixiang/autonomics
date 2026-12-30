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
    subtree_goal: Option<SubtreeOptions>,
    // All reviewed nodes, including skipped ones. A missing target on a
    // dispatchable node is an error, never permission to silently omit it.
    tasks: HashMap<Uuid, DispatchNode>,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(crate) struct DispatchResult {
    queued: Vec<Uuid>,
    skipped: Vec<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subtree_goal_id: Option<Uuid>,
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
        let mut group = request
            .subtree_goal
            .take()
            .map(SubtreeGoal::new)
            .transpose()?;
        if group.is_some() {
            if !matches!(request.scope, DispatchScope::Subtree)
                || !request.execution_policy.as_ref().is_some_and(|p| {
                    p.mode == TaskExecutionMode::Goal
                        && p.plan_revision.is_none()
                        && p.task_version.is_none()
                        && p.required_paths.is_empty()
                })
            {
                return Err(Error::Invalid(
                    "subtree goals require shared criteria and a subtree scope",
                ));
            }
            if task.subtree_goal.as_ref().is_some_and(SubtreeGoal::active) {
                return Err(Error::Conflict("this subtree already has an active goal"));
            }
        } else if matches!(request.scope, DispatchScope::Subtree)
            && request.execution_policy.is_some()
        {
            return Err(Error::Invalid("confirm a shared subtree budget first"));
        }
        let ids = match request.scope {
            DispatchScope::Task => vec![root],
            DispatchScope::Subtree => tree
                .subtree(root)
                .into_iter()
                .filter(|id| tree.nodes[id].archived_by.is_none())
                .collect(),
        };
        if group.is_some() && ids.len() < 2 {
            return Err(Error::Invalid("select a subtree with child tasks"));
        }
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
            let children: Vec<_> = if group.is_some() {
                tree.children_of(id)
                    .iter()
                    .copied()
                    .filter(|id| tree.nodes[id].archived_by.is_none())
                    .collect()
            } else {
                vec![]
            };
            let task = tree.nodes.get_mut(&id).ok_or(Error::Missing)?;
            task.check_version(node.version)?;
            if task.active().is_err()
                || task
                    .parent_id
                    .is_some_and(|parent| inactive.contains(&parent))
            {
                inactive.insert(id);
            }
            let role = if inactive.contains(&id) || !task.current.is_planned() {
                SubtreeRole::Skipped
            } else if children.is_empty() {
                SubtreeRole::Leaf
            } else if group
                .as_ref()
                .is_some_and(|g| g.options.parent_mode == ParentMode::Rollup)
            {
                SubtreeRole::Rollup
            } else {
                SubtreeRole::Summary
            };
            if group.is_some() && task.plan.as_ref().is_some_and(PlanSummary::pending) {
                return Err(Error::Conflict(
                    "resolve pending plans before subtree dispatch",
                ));
            }
            if matches!(role, SubtreeRole::Skipped | SubtreeRole::Rollup) {
                if let Some(g) = &mut group {
                    g.members.push(SubtreeMember {
                        task_id: id,
                        version: node.version,
                        role,
                        run_id: None,
                        harness_id: None,
                        session_id: None,
                    });
                }
                if node.harness_id.is_some() || node.session_id.is_some() {
                    return Err(Error::Conflict("task is no longer dispatchable"));
                }
                skipped.push(id);
                continue;
            }
            task.plan_run(StartTask {
                version: node.version,
                execution_policy: request.execution_policy.clone(),
                harness_id: node
                    .harness_id
                    .ok_or(Error::Invalid("missing agent assignment"))?,
                await_claim: false,
                when_ready: true,
                scheduled_at: None,
            })?;
            task.current.claimed_session_id = node.session_id;
            task.current.dispatch_root_id = Some(root);
            if let Some(g) = &mut group {
                task.current.subtree = Some(SubtreeAssignment {
                    id: g.id,
                    role,
                    children,
                });
                g.members.push(SubtreeMember {
                    task_id: id,
                    version: node.version,
                    role,
                    run_id: Some(task.current.id),
                    harness_id: task.current.harness_id.clone(),
                    session_id: task.current.claimed_session_id.clone(),
                });
            }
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
        let subtree_goal_id = group.as_ref().map(|g| g.id);
        if let Some(g) = group {
            let root_task = tree.nodes.get_mut(&root).ok_or(Error::Missing)?;
            root_task.subtree_goal = Some(g);
            if !queued.contains(&root) {
                root_task.bump();
            }
        }
        tree.refresh()?;
        let tx = conn.transaction().await?;
        for &id in &queued {
            store::save(&tx, tree.get(id)?).await?;
        }
        if subtree_goal_id.is_some() && !queued.contains(&root) {
            store::save(&tx, tree.get(root)?).await?;
        }
        tx.commit().await?;
        Ok(DispatchResult {
            queued,
            skipped,
            subtree_goal_id,
        })
    }
}

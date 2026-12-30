//! Every node can own both child tasks and execution attempts. Rollups are
//! projections of one locked snapshot, never commands that approve work.
use super::*;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Default, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = TaskProgress)]
pub(super) struct Progress {
    pub total: usize,
    pub done: usize,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[schema(as = TaskDecisionRecord)]
pub(super) struct Record {
    version: u64,
    at: i64,
    reviewer: String,
    // Historical decisions remain readable after a command is retired.
    action: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    criterion_revision: Option<u64>,
    evidence_sha256: Option<String>,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = TaskCommand)]
pub(crate) struct Command {
    pub(super) version: u64,
    // Older clients send this field. The HTTP handler always replaces it
    // with the authenticated actor before applying the operation.
    #[serde(default)]
    #[schema(ignore)]
    pub(super) reviewer: String,
    pub(super) action: Action,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = TaskAction)]
pub(super) enum Action {
    Archive,
    Restore,
    Pause,
    Resume,
    Cancel,
    Complete,
    Move {
        #[serde(deserialize_with = "Deserialize::deserialize")]
        parent_id: Option<Uuid>,
        #[serde(skip_serializing_if = "Option::is_none")]
        sort_order: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        before_id: Option<Uuid>,
        #[serde(skip_serializing_if = "Option::is_none")]
        after_id: Option<Uuid>,
    },
    Edit {
        title: String,
        description: String,
        constraints: Vec<String>,
        priority: i32,
        #[serde(skip_serializing_if = "Option::is_none")]
        ordered: Option<bool>,
        depends_on: Vec<Uuid>,
    },
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct StartTask {
    pub execution_policy: Option<TaskExecutionPolicy>,
    pub version: u64,
    #[serde(default)]
    pub harness_id: String,
    #[serde(default)]
    pub await_claim: bool,
    #[serde(default)]
    pub when_ready: bool,
    pub scheduled_at: Option<i64>,
}

pub(super) fn validate_run(
    harness: &str,
    claim: bool,
    when_ready: bool,
    schedule: Option<i64>,
) -> Result<()> {
    if harness.trim() != harness || harness.is_empty() && !claim {
        return Err(Error::Invalid("select a harness"));
    }
    if claim && when_ready {
        return Err(Error::Invalid("choose a single execution mode"));
    }
    if let Some(at) = schedule
        && (claim || when_ready || at <= now() || at > 8_640_000_000_000_000)
    {
        return Err(Error::Invalid(
            "schedule a future time without combining execution modes",
        ));
    }
    Ok(())
}

impl Run {
    pub(super) fn reserve(
        harness: String,
        claim: bool,
        when_ready: bool,
        schedule: Option<i64>,
    ) -> Self {
        let mut run = Self::new(1);
        run.harness_id = (!harness.is_empty()).then_some(harness);
        run.scheduled_at = schedule;
        if claim {
            run.status = Status::AwaitingClaim;
        } else if when_ready {
            run.status = Status::Queued;
        } else if schedule.is_some() {
            run.status = Status::Scheduled;
        }
        run
    }
}

impl Input {
    pub(super) fn normalize(&mut self) -> Result<()> {
        if self.title.trim().is_empty() {
            self.title = self
                .description
                .trim()
                .lines()
                .next()
                .unwrap_or_default()
                .chars()
                .take(72)
                .collect();
        }
        self.title = self.title.trim().to_owned();
        if self.title.is_empty()
            || self.workspace_id.trim() != self.workspace_id
            || self
                .allowed_harness_ids
                .iter()
                .any(|id| id.is_empty() || id.trim() != id)
        {
            return Err(Error::Invalid("provide a title and valid harness names"));
        }
        Ok(())
    }
}

impl Task {
    pub(super) fn references(&self, id: Uuid) -> bool {
        self.decisions
            .iter()
            .any(|r| r.action["task_id"] == json!(id))
    }

    pub(super) fn require_unarchived(&self) -> Result<()> {
        if self.archived_by.is_some() {
            return Err(Error::Conflict("restore the archived task first"));
        }
        Ok(())
    }

    pub(super) fn active(&self) -> Result<()> {
        self.require_unarchived()?;
        if self.paused || matches!(self.status, TaskStatus::Done | TaskStatus::Cancelled) {
            return Err(Error::Conflict("task is paused, cancelled or complete"));
        }
        Ok(())
    }

    fn reopen(&mut self) {
        self.completed = false;
        self.reopened = true;
        self.status = TaskStatus::Todo;
    }

    pub(super) fn bump(&mut self) {
        self.version += 1;
        self.updated_at = now();
    }

    pub(super) fn plan_run(&mut self, start: StartTask) -> Result<()> {
        self.check_version(start.version)?;
        self.active()?;
        if !self.current.is_planned() {
            return Err(Error::Conflict("task already has an attempt"));
        }
        validate_run(
            &start.harness_id,
            start.await_claim,
            start.when_ready,
            start.scheduled_at,
        )?;
        self.current = Run::reserve(
            start.harness_id,
            start.await_claim,
            start.when_ready,
            start.scheduled_at,
        );
        self.configure_execution(start.execution_policy)?;
        Ok(())
    }

    pub(super) fn overview(&self) -> Value {
        let run = (!self.current.is_planned()).then_some(&self.current);
        json!({
            "task_id": self.id, "parent_id": self.parent_id, "project_id": self.project_id,
            "title": self.title, "description": self.description, "status": self.status,
            "paused": self.paused, "version": self.version, "constraints": self.constraints,
            "priority": self.priority, "depends_on": self.depends_on,
            "ordered": self.ordered, "order_blocked_by": self.order_blocked_by,
            "progress": self.progress, "run_id": run.map(|r| r.id), "run_status": run.map(|r| r.status)
        })
    }

    fn completed_summary(&self) -> Value {
        let accepted = self
            .current
            .review
            .as_ref()
            .and_then(|r| r.evidence.as_deref());
        let summary = accepted
            .unwrap_or_default()
            .chars()
            .take(1200)
            .collect::<String>();
        json!({"task_id": self.id, "title": self.title, "summary": summary})
    }

    fn apply(&mut self, command: Command, tree: &Tree) -> Result<()> {
        self.check_version(command.version)?;
        if command.reviewer.trim().is_empty() {
            return Err(Error::Invalid("reviewer is required"));
        }
        let version = self.version + 1;
        let archival = matches!(command.action, Action::Archive | Action::Restore);
        let done = self.status == TaskStatus::Done;
        if done && !archival && !matches!(command.action, Action::Move { .. } | Action::Edit { .. })
        {
            return Err(Error::Conflict("task is already complete"));
        }
        match &command.action {
            Action::Archive | Action::Restore => {}
            Action::Pause => {
                self.active()?;
                self.paused = true;
            }
            Action::Resume => {
                if !self.paused {
                    return Err(Error::Conflict("task is not paused"));
                }
                self.paused = false;
            }
            Action::Cancel => {
                if !self.current.is_planned()
                    || self.plan.as_ref().is_some_and(PlanSummary::pending)
                    || self.cancelled
                    || self.progress.done != self.progress.total
                {
                    return Err(Error::Conflict("resolve child tasks and attempts first"));
                }
                self.cancelled = true;
            }
            Action::Complete => {
                self.active()?;
                if self.plan.as_ref().is_some_and(PlanSummary::pending) {
                    return Err(Error::Conflict("resolve the plan first"));
                }
                if self.progress.total != self.progress.done
                    || (!self.current.is_planned() && !self.current.accepted())
                    || !tree.ready(self)
                {
                    return Err(Error::Conflict(
                        "outstanding children, dependencies or result",
                    ));
                }
                self.completed = true;
                self.reopened = false;
            }
            Action::Move {
                parent_id,
                sort_order,
                ..
            } => {
                if *parent_id != self.parent_id {
                    if let Some(old) = self.parent_id {
                        let parent = tree.get(old)?;
                        if parent.references(self.id) || parent.status == TaskStatus::Done {
                            return Err(Error::Conflict(
                                "cannot move accepted evidence out of its parent",
                            ));
                        }
                    }
                    if let Some(new) = parent_id {
                        if *new == self.id {
                            return Err(Error::Conflict("cannot parent a task to itself"));
                        }
                        tree.get(*new)?.active()?;
                    }
                    self.parent_id = *parent_id;
                }
                self.sort_order = sort_order.ok_or(Error::Invalid("unresolved task position"))?;
            }
            Action::Edit {
                title,
                description,
                constraints,
                priority,
                ordered,
                depends_on,
            } => {
                if title.trim().is_empty() {
                    return Err(Error::Invalid("provide a title"));
                }
                self.title = title.trim().to_owned();
                self.description.clone_from(description);
                self.priority = *priority;
                if let Some(ordered) = ordered {
                    self.ordered = *ordered;
                }
                self.constraints.clone_from(constraints);
                self.depends_on.clone_from(depends_on);
            }
        }
        if done && !archival && !matches!(command.action, Action::Move { .. }) {
            self.reopen();
        }
        self.bump();
        self.decisions.push(Record {
            version,
            at: self.updated_at,
            reviewer: command.reviewer,
            action: serde_json::to_value(command.action)?,
            criterion_revision: None,
            evidence_sha256: None,
        });
        Ok(())
    }
}

/// A single consistent view for rendering, validating ancestry and dispatch.
#[derive(Default)]
pub(super) struct Tree {
    pub nodes: HashMap<Uuid, Task>,
    pub children: HashMap<Uuid, Vec<Uuid>>,
}

impl Tree {
    pub fn get(&self, id: Uuid) -> Result<&Task> {
        self.nodes.get(&id).ok_or(Error::Missing)
    }
    pub fn take(&mut self, id: Uuid) -> Result<Task> {
        self.nodes.remove(&id).ok_or(Error::Missing)
    }
    pub fn children_of(&self, id: Uuid) -> &[Uuid] {
        self.children.get(&id).map_or(&[], Vec::as_slice)
    }
    // Leave room
    // between siblings so moving a task between them is possible immediately.
    pub fn insert_new(&mut self, mut task: Task) -> Result<()> {
        if task.input.sort_order.is_none() {
            let last = match task.parent_id {
                Some(parent) => self
                    .children_of(parent)
                    .last()
                    .map(|id| self.nodes[id].sort_order),
                None => self
                    .nodes
                    .values()
                    .filter(|t| t.parent_id.is_none() && t.project_id == task.project_id)
                    .map(|t| t.sort_order)
                    .max(),
            };
            if let Some(order) = last {
                let next = order
                    .checked_add(1024)
                    .ok_or(Error::Conflict("task sort order overflow"))?;
                task.sort_order = task.sort_order.max(next);
            }
        }
        if let Some(parent) = task.parent_id {
            self.children.entry(parent).or_default().push(task.id);
        }
        self.nodes.insert(task.id, task);
        Ok(())
    }

    pub fn subtree(&self, id: Uuid) -> Vec<Uuid> {
        let mut nodes = vec![id];
        let mut i = 0;
        while i < nodes.len() {
            nodes.extend_from_slice(self.children_of(nodes[i]));
            i += 1;
        }
        nodes
    }
    fn dependencies_met(&self, task: &Task) -> bool {
        task.depends_on.iter().all(|id| {
            self.nodes
                .get(id)
                .is_some_and(|t| t.status == TaskStatus::Done)
        })
    }

    pub fn ready(&self, task: &Task) -> bool {
        task.order_blocked_by.is_none() && self.dependencies_met(task)
    }

    // A branch must be allowed to start before its children can start, but
    // the children must finish before it can finish. Separate the two steps
    // so dependencies on descendants of a later ordered sibling form a cycle.
    pub fn refresh(&mut self) -> Result<()> {
        #[derive(Clone, Copy, Hash, PartialEq, Eq)]
        enum Step {
            Start(Uuid),
            Finish(Uuid),
        }
        use Step::{Finish, Start};
        self.children.clear();
        let mut roots: HashMap<&str, Vec<Uuid>> = HashMap::new();
        let mut counts = HashMap::new();
        let mut after: HashMap<Step, Vec<Step>> = HashMap::new();
        let mut link = |from, to| {
            counts.entry(from).or_insert(0usize);
            *counts.entry(to).or_default() += 1;
            after.entry(from).or_default().push(to);
        };
        for t in self.nodes.values() {
            link(Start(t.id), Finish(t.id));
            let mut seen = HashSet::new();
            for id in t.depends_on.iter().chain(t.parent_id.iter()) {
                let other = self.get(*id)?;
                if !seen.insert(*id)
                    || t.project_id != other.project_id
                    || t.input.workspace_id != other.input.workspace_id
                {
                    return Err(Error::Conflict("invalid or cross-project task link"));
                }
            }
            if let Some(p) = t.parent_id {
                self.children.entry(p).or_default().push(t.id);
                link(Start(p), Start(t.id));
                link(Finish(t.id), Finish(p));
            } else {
                roots.entry(&t.project_id).or_default().push(t.id);
            }
            for dep in &t.depends_on {
                link(Finish(*dep), Finish(t.id));
            }
        }
        // The last ordered sibling already waits for the entire prefix before
        // it. Keep only that sibling and the unordered tasks since it, so a
        // long ordered list needs linear space and no persisted dependency IDs.
        let mut preceding = HashMap::new();
        for siblings in self.children.values_mut().chain(roots.values_mut()) {
            siblings.sort_by_key(|id| (self.nodes[id].sort_order, *id));
            let mut group = Vec::new();
            for &id in siblings.iter() {
                let task = &self.nodes[&id];
                if task.archived_by.is_some() {
                    continue;
                }
                if task.ordered && !group.is_empty() {
                    for &previous in &group {
                        link(Finish(previous), Start(id));
                    }
                    preceding.insert(id, std::mem::take(&mut group));
                }
                group.push(id);
            }
        }
        let mut queue: Vec<_> = counts
            .iter()
            .filter_map(|(&step, &n)| (n == 0).then_some(step))
            .collect();
        let mut visited = 0;
        while let Some(step) = queue.pop() {
            visited += 1;
            for next in after.get(&step).into_iter().flatten() {
                let left = counts.get_mut(next).ok_or(Error::Missing)?;
                *left -= 1;
                if *left == 0 {
                    queue.push(*next);
                }
            }
            let id = match step {
                Start(id) => {
                    let inherited = self.nodes[&id]
                        .parent_id
                        .and_then(|p| self.nodes[&p].order_blocked_by);
                    let blocker = inherited.or_else(|| {
                        preceding.get(&id)?.iter().find_map(|prev| {
                            let task = &self.nodes[prev];
                            task.order_blocked_by
                                .or_else(|| (task.status != TaskStatus::Done).then_some(*prev))
                        })
                    });
                    self.nodes
                        .get_mut(&id)
                        .ok_or(Error::Missing)?
                        .order_blocked_by = blocker;
                    continue;
                }
                Finish(id) => id,
            };
            let task = self.get(id)?;
            let children = self.children_of(id);
            let total = children.len();
            let done = children
                .iter()
                .filter(|id| self.nodes[id].status == TaskStatus::Done)
                .count();
            let run = &task.current;
            // Reordering gates future execution. Preserve the status of an
            // active turn or a previously delivered result.
            let waiting_for_order = task.order_blocked_by.is_some()
                && matches!(
                    run.status,
                    Status::Planned
                        | Status::Queued
                        | Status::Scheduled
                        | Status::AwaitingClaim
                        | Status::NeedsConfirmation
                );
            let status = if task.completed {
                TaskStatus::Done
            } else if task.cancelled || run.status == Status::Cancelled {
                TaskStatus::Cancelled
            } else if task.paused
                || run.goal_waiting()
                || !self.dependencies_met(task)
                || waiting_for_order
                || matches!(
                    run.status,
                    Status::Unknown | Status::Abandoned | Status::Failed
                )
                || run.returned()
            {
                TaskStatus::Blocked
            } else if task.plan.as_ref().is_some_and(PlanSummary::pending) {
                TaskStatus::Todo
            } else if run.status.is_unresolved() {
                TaskStatus::InProgress
            } else if run.status == Status::Succeeded && run.review.is_none() {
                TaskStatus::InReview
            } else if done < total {
                TaskStatus::InProgress
            } else if run.accepted() && !task.reopened {
                // The review and the last child can finish in either order.
                TaskStatus::Done
            } else if run.accepted() || total > 0 && run.is_planned() {
                TaskStatus::InReview
            } else {
                TaskStatus::Todo
            };
            let t = self.nodes.get_mut(&id).ok_or(Error::Missing)?;
            t.status = status;
            t.progress = Progress { total, done };
        }
        if visited != counts.len() {
            return Err(Error::Conflict("task tree or dependency cycle"));
        }
        self.refresh_subtrees()
    }

    pub fn ancestors(&self, t: &Task) -> Result<Vec<&Task>> {
        let mut path = vec![];
        let mut next = t.parent_id;
        while let Some(id) = next {
            let node = self.get(id)?;
            path.push(node);
            next = node.parent_id;
        }
        path.reverse();
        Ok(path)
    }

    pub fn require_path(&self, t: &Task) -> Result<()> {
        t.require_unarchived()?;
        for p in self.ancestors(t)? {
            p.active()?;
        }
        Ok(())
    }

    pub fn dispatchable(&self, t: &Task) -> Result<()> {
        self.require_path(t)?;
        if t.order_blocked_by.is_some() {
            return Err(Error::Conflict(
                "waiting for previous sibling tasks to complete",
            ));
        }
        if t.paused || t.completed || t.cancelled || !self.dependencies_met(t) {
            return Err(Error::Conflict(
                "task paused, completed or waiting for dependencies",
            ));
        }
        Ok(())
    }

    // Only mutate the in-memory tree until the entire operation validates.
    // The caller persists the reopened nodes together with the new work.
    pub fn reopen_path(&mut self, mut parent: Option<Uuid>) -> Result<Vec<Uuid>> {
        let mut changed = Vec::new();
        while let Some(id) = parent {
            let node = self.nodes.get_mut(&id).ok_or(Error::Missing)?;
            if node.status == TaskStatus::Done {
                node.reopen();
                node.bump();
                changed.push(id);
            }
            node.active()?;
            parent = node.parent_id;
        }
        Ok(changed)
    }

    // Resolve the drop against the locked snapshot, including hidden siblings.
    fn insertion_order(
        &mut self,
        id: Uuid,
        parent: Option<Uuid>,
        before: Option<Uuid>,
        after: Option<Uuid>,
        changed: &mut Vec<Uuid>,
    ) -> Result<i64> {
        let project = &self.get(id)?.project_id;
        let mut siblings: Vec<_> = self
            .nodes
            .values()
            .filter(|t| t.id != id && t.parent_id == parent && &t.project_id == project)
            .map(|t| (t.sort_order, t.id))
            .collect();
        siblings.sort_unstable();
        let index = if let Some(anchor) = before.or(after) {
            siblings
                .iter()
                .position(|(_, key)| *key == anchor)
                .ok_or(Error::Conflict("target task is no longer a sibling"))?
                + usize::from(after.is_some())
        } else {
            siblings.len()
        };
        let (left, right) = siblings.split_at(index);
        let order = match (left.last(), right.first()) {
            (Some((a, _)), Some((b, _))) => Some(a.midpoint(*b)).filter(|v| a < v && v < b),
            (None, Some((b, _))) => b.checked_sub(1024),
            (Some((a, _)), None) => a.checked_add(1024),
            (None, None) => Some(0),
        };
        if let Some(order) = order {
            return Ok(order);
        }
        // Dense or duplicate ranks. Preserve sibling order and leave a gap
        // for the moved node. Persist all ranks in the same transaction.
        for (i, (old, key)) in siblings.into_iter().enumerate() {
            let rank = (i + usize::from(i >= index)) as i64 * 1024;
            if old != rank {
                let sibling = self.nodes.get_mut(&key).ok_or(Error::Missing)?;
                sibling.sort_order = rank;
                sibling.bump();
                changed.push(key);
            }
        }
        Ok(index as i64 * 1024)
    }

    pub fn command(&mut self, id: Uuid, mut command: Command) -> Result<Vec<Uuid>> {
        let task = self.get(id)?;
        task.check_version(command.version)?;
        if matches!(command.action, Action::Restore) {
            if task.archived_by != Some(id)
                || task
                    .parent_id
                    .is_some_and(|p| self.nodes[&p].archived_by.is_some())
            {
                return Err(Error::Conflict("restore the archived parent first"));
            }
        } else {
            task.require_unarchived()?;
        }
        if matches!(command.action, Action::Move { .. })
            && self
                .subtree(id)
                .iter()
                .any(|key| self.nodes[key].current.status.is_unresolved())
        {
            return Err(Error::Conflict(
                "resolve running attempts before moving a subtree",
            ));
        }
        if matches!(command.action, Action::Move { .. })
            && self.subtree(id).iter().any(|key| {
                let run = &self.nodes[key].current;
                run.status == Status::Queued && run.dispatch_root_id.is_some()
            })
        {
            return Err(Error::Conflict("cannot move a queued assignment"));
        }
        let task = self.get(id)?;
        let mut changed = match &command.action {
            Action::Move { parent_id, .. } if *parent_id != task.parent_id => {
                self.reopen_path(*parent_id)?
            }
            Action::Edit { .. } if task.status == TaskStatus::Done => {
                self.reopen_path(task.parent_id)?
            }
            _ => Vec::new(),
        };
        if let Action::Move {
            parent_id,
            sort_order,
            before_id,
            after_id,
        } = &mut command.action
        {
            if (before_id.is_some() && after_id.is_some())
                || (sort_order.is_some() && (before_id.is_some() || after_id.is_some()))
            {
                return Err(Error::Invalid("choose only one task position"));
            }
            if sort_order.is_none() {
                *sort_order = Some(self.insertion_order(
                    id,
                    *parent_id,
                    before_id.take(),
                    after_id.take(),
                    &mut changed,
                )?);
            }
        }
        if matches!(command.action, Action::Archive | Action::Restore) {
            let restore = matches!(command.action, Action::Restore);
            let from = restore.then_some(id);
            let to = (!restore).then_some(id);
            for key in self.subtree(id) {
                let node = self.nodes.get_mut(&key).ok_or(Error::Missing)?;
                if node.archived_by != from {
                    continue;
                }
                let status = node.current.status;
                if node
                    .plan
                    .as_ref()
                    .is_some_and(|p| p.status == PlanStatus::Generating)
                    || status.is_unresolved()
                    || matches!(
                        status,
                        Status::Scheduled | Status::Queued | Status::NeedsConfirmation
                    )
                {
                    return Err(Error::Conflict(
                        "resolve active or scheduled runs before archiving",
                    ));
                }
                node.archived_by = to;
                if key != id {
                    node.bump();
                    changed.push(key);
                }
            }
        }
        let mut node = self.take(id)?;
        node.apply(command, self)?;
        self.nodes.insert(id, node);
        self.refresh()?;
        changed.push(id);
        Ok(changed)
    }

    pub fn context(&self, task: &Task) -> Result<Value> {
        let ancestors = self.ancestors(task)?;
        let constraints: Vec<_> = ancestors
            .iter()
            .copied()
            .chain(std::iter::once(task))
            .flat_map(|t| &t.constraints)
            .collect();
        let completed: Vec<_> = self
            .children_of(task.id)
            .iter()
            .map(|id| &self.nodes[id])
            .filter(|child| {
                child.archived_by.is_none()
                    && child.status == TaskStatus::Done
                    && task.current.includes_child(child.id)
            })
            .map(Task::completed_summary)
            .collect();
        let mut context = json!({
            "task": task.overview(),
            "ancestors": ancestors.iter().map(|p| p.overview()).collect::<Vec<_>>(),
            "constraints": constraints,
            "completed_children": completed,
            "checkpoint": task.current.checkpoint.as_ref().or(task.current.context.as_ref())
        });
        if let Some(root) = task.current.dispatch_root_id {
            let children: Vec<_> = self
                .children_of(task.id)
                .iter()
                .filter(|id| {
                    self.nodes[id].archived_by.is_none() && task.current.includes_child(**id)
                })
                .map(|id| {
                    let child = &self.nodes[id];
                    json!({"task_id": id, "title": child.title, "status": child.status})
                })
                .collect();
            context["dispatch"] =
                json!({"root_task_id":root,"assigned_task_id":task.id,"children":children});
        }
        if let Some(assignment) = &task.current.subtree {
            context["subtree_goal"] = json!({"id":assignment.id, "role":assignment.role});
        }
        Ok(context)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordering_uses_project_and_current_parent_even_for_tied_positions() {
        let mut tree = Tree::default();
        let [other, first, child, next] = [1, 2, 3, 4].map(Uuid::from_u128);
        for (id, project, parent) in [
            (other, "other", None),
            (first, "p", None),
            (child, "p", Some(first)),
            (next, "p", None),
        ] {
            let input = Input {
                project_id: Some(project.into()),
                workspace_id: project.into(),
                parent_id: parent,
                sort_order: Some(0),
                ordered: true,
                ..Default::default()
            };
            tree.insert_new(Task::new(id, input).unwrap()).unwrap();
        }
        tree.refresh().unwrap();
        assert!(tree.dispatchable(&tree.nodes[&first]).is_ok());
        assert!(tree.dispatchable(&tree.nodes[&child]).is_ok());
        assert_eq!(tree.nodes[&next].order_blocked_by, Some(first));

        let command = serde_json::from_value(json!({
            "reviewer":"user", "version":1,
            "action":{"kind":"move", "parent_id":first, "after_id":child}
        }))
        .unwrap();
        tree.command(next, command).unwrap();
        assert_eq!(tree.nodes[&next].order_blocked_by, Some(child));
    }
}

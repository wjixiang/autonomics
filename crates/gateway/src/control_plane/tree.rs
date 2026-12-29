//! Every node can own both child tasks and execution attempts. Rollups are
//! projections of one locked snapshot, never commands that approve work.
use super::*;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct CriterionInput {
    pub id: Uuid,
    pub description: String,
}

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub(super) struct Criterion {
    id: Uuid,
    description: String,
    revision: u64,
    accepted_at_version: Option<u64>,
}

impl From<&CriterionInput> for Criterion {
    fn from(c: &CriterionInput) -> Self {
        Self {
            id: c.id,
            description: c.description.clone(),
            revision: 1,
            accepted_at_version: None,
        }
    }
}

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
    action: Action,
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
    Revise {
        criterion_id: Uuid,
        description: String,
    },
    AddCriterion {
        criterion_id: Uuid,
        description: String,
    },
    Accept {
        criterion_id: Uuid,
        task_id: Uuid,
        run_id: Uuid,
        note: String,
    },
    Verify {
        criterion_id: Uuid,
        evidence: String,
        note: String,
    },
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
        depends_on: Vec<Uuid>,
    },
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct StartTask {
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
        let mut ids = HashSet::new();
        if self.title.is_empty()
            || self.workspace_id.trim() != self.workspace_id
            || self
                .allowed_harness_ids
                .iter()
                .any(|id| id.is_empty() || id.trim() != id)
            || self
                .criteria
                .iter()
                .any(|c| c.description.trim().is_empty() || !ids.insert(c.id))
        {
            return Err(Error::Invalid(
                "provide a title, valid harness names and unique nonempty criteria",
            ));
        }
        Ok(())
    }
}

impl Task {
    pub(super) fn references(&self, id: Uuid) -> bool {
        self.decisions
            .iter()
            .any(|r| matches!(r.action, Action::Accept { task_id, .. } if task_id == id))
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
        self.review_read = false;
        self.current.read_items.clear();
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
        Ok(())
    }

    pub(super) fn overview(&self) -> Value {
        let run = (!self.current.is_planned()).then_some(&self.current);
        json!({
            "task_id": self.id, "parent_id": self.parent_id, "project_id": self.project_id,
            "title": self.title, "description": self.description, "status": self.status,
            "paused": self.paused, "version": self.version, "constraints": self.constraints,
            "criteria": self.criteria, "priority": self.priority, "depends_on": self.depends_on,
            "progress": self.progress, "run_id": run.map(|r| r.id), "run_status": run.map(|r| r.status)
        })
    }

    fn completed_summary(&self) -> Value {
        let accepted = self
            .current
            .review
            .as_ref()
            .and_then(|r| r.evidence.as_deref());
        let manual = self.decisions.iter().rev().find_map(|record| {
            if self
                .criteria
                .iter()
                .any(|c| c.accepted_at_version == Some(record.version))
                && let Action::Verify { evidence, .. } = &record.action
            {
                return Some(evidence.as_str());
            }
            None
        });
        let summary = accepted
            .or(manual)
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
        let mut evidence_sha256 = None;
        let mut criterion_revision = None;
        let archival = matches!(command.action, Action::Archive | Action::Restore);
        let done = self.status == TaskStatus::Done;
        if done
            && !archival
            && !matches!(
                command.action,
                Action::Move { .. }
                    | Action::Edit { .. }
                    | Action::AddCriterion { .. }
                    | Action::Revise { .. }
            )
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
                    || self.cancelled
                    || self.progress.done != self.progress.total
                {
                    return Err(Error::Conflict("resolve child tasks and attempts first"));
                }
                self.cancelled = true;
            }
            Action::Complete => {
                self.active()?;
                if self
                    .criteria
                    .iter()
                    .any(|c| c.accepted_at_version.is_none())
                    || self.progress.total != self.progress.done
                    || (!self.current.is_planned() && !self.current.accepted())
                    || !tree.ready(self)
                {
                    return Err(Error::Conflict(
                        "outstanding children, dependencies, result or criteria",
                    ));
                }
                self.completed = true;
                self.reopened = false;
            }
            Action::AddCriterion {
                criterion_id,
                description,
            } => {
                if description.trim().is_empty()
                    || self.criteria.iter().any(|c| c.id == *criterion_id)
                {
                    return Err(Error::Invalid("provide a unique nonempty criterion"));
                }
                self.criteria.push(Criterion::from(&CriterionInput {
                    id: *criterion_id,
                    description: description.clone(),
                }));
                criterion_revision = Some(1);
            }
            Action::Revise {
                criterion_id,
                description,
            } => {
                let c = self.criterion(*criterion_id)?;
                if description.trim().is_empty() || *description == c.description {
                    return Err(Error::Invalid("provide a changed description"));
                }
                c.description.clone_from(description);
                c.revision += 1;
                c.accepted_at_version = None;
                criterion_revision = Some(c.revision);
            }
            Action::Verify {
                criterion_id, note, ..
            }
            | Action::Accept {
                criterion_id, note, ..
            } => {
                if note.trim().is_empty() {
                    return Err(Error::Invalid("explain the evidence"));
                }
                evidence_sha256 = Some(match &command.action {
                    Action::Accept {
                        task_id, run_id, ..
                    } => {
                        let source = if *task_id == self.id {
                            &*self
                        } else {
                            tree.get(*task_id)?
                        };
                        if (source.id != self.id && source.parent_id != Some(self.id))
                            || source.current.id != *run_id
                        {
                            return Err(Error::Conflict(
                                "use an accepted run of this task or a direct child",
                            ));
                        }
                        source.accepted_digest()?
                    }
                    Action::Verify { evidence, .. } if !evidence.trim().is_empty() => {
                        digest(evidence)
                    }
                    _ => return Err(Error::Invalid("provide evidence")),
                });
                let c = self.criterion(*criterion_id)?;
                if c.accepted_at_version.is_some() {
                    return Err(Error::Conflict("criterion already confirmed"));
                }
                c.accepted_at_version = Some(version);
                criterion_revision = Some(c.revision);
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
                depends_on,
            } => {
                if title.trim().is_empty() {
                    return Err(Error::Invalid("provide a title"));
                }
                self.title = title.trim().to_owned();
                self.description.clone_from(description);
                self.priority = *priority;
                self.constraints.clone_from(constraints);
                self.depends_on.clone_from(depends_on);
            }
        }
        if done && !archival && !matches!(command.action, Action::Move { .. }) {
            self.reopen();
        }
        if !archival {
            self.review_read = false;
            self.current.read_items.clear();
        }
        self.bump();
        self.decisions.push(Record {
            version,
            at: self.updated_at,
            reviewer: command.reviewer,
            action: command.action,
            criterion_revision,
            evidence_sha256,
        });
        Ok(())
    }
    fn criterion(&mut self, id: Uuid) -> Result<&mut Criterion> {
        self.criteria
            .iter_mut()
            .find(|c| c.id == id)
            .ok_or(Error::Conflict("unknown criterion"))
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
    pub fn ready(&self, task: &Task) -> bool {
        task.depends_on.iter().all(|id| {
            self.nodes
                .get(id)
                .is_some_and(|t| t.status == TaskStatus::Done)
        })
    }

    // Process children and dependencies before dependents. This rejects both
    // ancestry cycles and cycles mixing dependency and containment edges.
    pub fn refresh(&mut self) -> Result<()> {
        self.children.clear();
        let mut counts = HashMap::new();
        let mut after: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
        for t in self.nodes.values() {
            counts.insert(t.id, t.depends_on.len());
            let mut seen = HashSet::new();
            for link in t.depends_on.iter().chain(t.parent_id.iter()) {
                let other = self.get(*link)?;
                if !seen.insert(*link)
                    || t.project_id != other.project_id
                    || t.input.workspace_id != other.input.workspace_id
                {
                    return Err(Error::Conflict("invalid or cross-project task link"));
                }
            }
            if let Some(p) = t.parent_id {
                self.children.entry(p).or_default().push(t.id);
            }
            for dep in &t.depends_on {
                after.entry(*dep).or_default().push(t.id);
            }
        }
        for (p, children) in &mut self.children {
            children.sort_by_key(|id| (self.nodes[id].sort_order, *id));
            *counts.get_mut(p).ok_or(Error::Missing)? += children.len();
        }
        let mut queue: Vec<_> = counts
            .iter()
            .filter_map(|(id, n)| (*n == 0).then_some(*id))
            .collect();
        let mut visited = 0;
        while let Some(id) = queue.pop() {
            visited += 1;
            let task = self.get(id)?;
            let children = self.children_of(id);
            let total = children.len();
            let done = children
                .iter()
                .filter(|id| self.nodes[id].status == TaskStatus::Done)
                .count();
            let run = &task.current;
            let status = if task.completed {
                TaskStatus::Done
            } else if task.cancelled || run.status == Status::Cancelled {
                TaskStatus::Cancelled
            } else if task.paused
                || !self.ready(task)
                || matches!(
                    run.status,
                    Status::Unknown | Status::Abandoned | Status::Failed
                )
                || run.returned()
            {
                TaskStatus::Blocked
            } else if run.status.occupies_workspace() {
                TaskStatus::InProgress
            } else if run.status == Status::Succeeded && run.review.is_none() {
                TaskStatus::InReview
            } else if total > 0 && done < total {
                TaskStatus::InProgress
            } else if run.accepted() && !task.reopened && total == 0 && task.criteria.is_empty() {
                TaskStatus::Done
            } else if run.accepted() || total > 0 && run.is_planned() {
                TaskStatus::InReview
            } else {
                TaskStatus::Todo
            };
            for parent in task
                .parent_id
                .iter()
                .chain(after.get(&id).into_iter().flatten())
            {
                let left = counts.get_mut(parent).ok_or(Error::Missing)?;
                *left -= 1;
                if *left == 0 {
                    queue.push(*parent);
                }
            }
            let t = self.nodes.get_mut(&id).ok_or(Error::Missing)?;
            t.status = status;
            t.progress = Progress { total, done };
        }
        if visited != self.nodes.len() {
            return Err(Error::Conflict("task tree or dependency cycle"));
        }
        Ok(())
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
        if t.paused || t.completed || t.cancelled || !self.ready(t) {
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
        if matches!(command.action, Action::Move { .. } | Action::Edit { .. })
            && self
                .subtree(id)
                .iter()
                .any(|key| self.nodes[key].current.status.occupies_workspace())
        {
            return Err(Error::Conflict(
                "resolve running attempts before moving or editing a subtree",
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
            Action::Edit { .. } | Action::Revise { .. } | Action::AddCriterion { .. }
                if task.status == TaskStatus::Done =>
            {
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
                if status.occupies_workspace()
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
            .filter(|child| child.archived_by.is_none() && child.status == TaskStatus::Done)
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
                .filter(|id| self.nodes[id].archived_by.is_none())
                .map(|id| {
                    let child = &self.nodes[id];
                    json!({"task_id": id, "title": child.title, "status": child.status})
                })
                .collect();
            context["dispatch"] =
                json!({"root_task_id":root,"assigned_task_id":task.id,"children":children});
        }
        Ok(context)
    }
}

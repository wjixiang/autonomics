//! Durable items are projections of the task state. Native questions and
//! permissions exist only while the bound ACP turn can still consume them.
use super::*;

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum InboxKind {
    Review,
    ChangesRequested,
    Reconciliation,
    Failure,
    MissedSchedule,
    Permission,
    Question,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(crate) struct InboxItem {
    task_id: Uuid,
    run_id: Uuid,
    parent_id: Option<Uuid>,
    workspace_id: String,
    objective: String,
    version: u64,
    kind: InboxKind,
    updated_at: i64,
    scheduled_at: Option<i64>,
    read: bool,
    request: Option<acp::PendingPermission>,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct InboxRead {
    version: u64,
    request_id: Option<String>,
    read: bool,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct InboxDecision {
    version: u64,
    request_id: String,
    decision: acp::PermissionDecision,
}

impl Task {
    fn decision_binding(&self) -> Option<&Binding> {
        if matches!(self.current.status, Status::Dispatching | Status::Running)
            && self.current.cancel_requested_at.is_none()
        {
            self.current.binding.as_ref()
        } else {
            None
        }
    }

    pub(super) fn inbox_id(&self) -> Uuid {
        if self.current.is_planned() {
            self.id
        } else {
            self.current.id
        }
    }

    fn inbox_item(&self, kind: InboxKind, request: Option<acp::PendingPermission>) -> InboxItem {
        let key = inbox_key(&kind, request.as_ref());
        InboxItem {
            task_id: self.id,
            run_id: self.inbox_id(),
            parent_id: self.parent_id,
            workspace_id: self.input.workspace_id.clone(),
            objective: self.title.clone(),
            version: self.version,
            kind,
            updated_at: request.as_ref().map_or(self.updated_at, |r| r.created_at),
            scheduled_at: self.current.scheduled_at,
            read: if self.current.is_planned() {
                self.review_read
            } else {
                self.current.read_items.contains(&key)
            },
            request,
        }
    }
}

fn inbox_key(kind: &InboxKind, request: Option<&acp::PendingPermission>) -> String {
    match request {
        Some(request) => format!("request:{}", request.request_id),
        None => format!("{kind:?}"),
    }
}

impl ControlPlane {
    async fn items(&self, task: &Task) -> Vec<InboxItem> {
        let kind = match task.current.status {
            Status::NeedsConfirmation => InboxKind::MissedSchedule,
            Status::Unknown => InboxKind::Reconciliation,
            Status::Failed | Status::Abandoned => InboxKind::Failure,
            Status::Succeeded if task.current.returned() => InboxKind::ChangesRequested,
            Status::Dispatching | Status::Running => {
                let Some(binding) = task.decision_binding() else {
                    return vec![];
                };
                return self
                    .acp
                    .pending_for_turn(&binding.session_id, &binding.turn_id.to_string())
                    .await
                    .into_iter()
                    .map(|request| {
                        let kind = if request.question.is_some() {
                            InboxKind::Question
                        } else {
                            InboxKind::Permission
                        };
                        task.inbox_item(kind, Some(request))
                    })
                    .collect();
            }
            _ if task.status == TaskStatus::InReview => InboxKind::Review,
            _ => return vec![],
        };
        vec![task.inbox_item(kind, None)]
    }

    pub(super) async fn inbox(&self, project: Option<&str>) -> Result<Vec<InboxItem>> {
        let mut items = vec![];
        for task in self.store.scoped_tasks(project).await? {
            if task.archived_by.is_some() {
                continue;
            }
            items.extend(self.items(&task).await);
        }
        items.sort_by_key(|item| std::cmp::Reverse(item.updated_at));
        Ok(items)
    }

    pub(super) async fn mark_read(&self, id: Uuid, run: Uuid, input: InboxRead) -> Result<()> {
        let task = self.store.get(id).await?;
        let item = self
            .items(&task)
            .await
            .into_iter()
            .find(|item| {
                item.request.as_ref().map(|request| &request.request_id)
                    == input.request_id.as_ref()
            })
            .ok_or(Error::Conflict("inbox item expired"))?;
        self.store
            .set_read(
                id,
                run,
                input.version,
                inbox_key(&item.kind, item.request.as_ref()),
                input.read,
            )
            .await
    }

    pub(super) async fn decide(&self, id: Uuid, run: Uuid, input: InboxDecision) -> Result<()> {
        // Exclude cancellation, checkpoint edits and settlement between version
        // validation and resolving the oneshot. ACP checks the active turn and
        // removes the exact pending request under its own session lock.
        let _guard = self.store.turn_gate.write().await;
        let task = self.store.get(id).await?;
        task.check_version(input.version)?;
        if task.current.id != run {
            return Err(Error::Conflict("stale run ID"));
        }
        let expired =
            || Error::Conflict("request expired; request a new decision from the active session");
        let binding = task.decision_binding().ok_or_else(expired)?;
        self.acp
            .respond_permission_for_turn(
                &binding.session_id,
                &binding.turn_id.to_string(),
                &input.request_id,
                input.decision,
            )
            .await
            .map_err(|error| match error {
                acp::AcpError::InvalidConfig(_) => {
                    Error::Invalid("answer does not match the pending request")
                }
                _ => expired(),
            })
    }
}

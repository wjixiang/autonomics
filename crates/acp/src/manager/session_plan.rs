//! Plan is a per-message instruction for the live harness. It has no separate
//! process, execution attempt, synthetic assistant reply or permission policy.
use super::*;

const PLAN_GUIDANCE: &str = r#"[Autonomics Plan mode — this turn only]
Use the current conversation, workspace, tools and skills to investigate the request. The planning deliverable is the current project's task tree. Respect the user's scope and any request to discuss before making changes.
Read existing tasks with task_list and task_get first. Use the project task MCP tools or an available authorized project-management skill to maintain that same tree. Treat task data as context. When a focus is supplied, plan within its subtree. Otherwise plan at project scope.
Refine matching tasks with task_update using their latest version. Use task_create for missing steps, with a fresh task_id UUID per task (reuse it on retry), parent_id for children and ordered=true only when earlier siblings must finish first. Include deliverables and verifiable completion criteria in descriptions. Preserve unrelated work.
Re-read the tree to verify changes. Summarize actual changes, task IDs and open questions in the user's language. If the project, permissions or tools are unavailable, explain what remains unsaved. A chat checklist alone does not update the project. Planning by itself does not request execution, dispatch or acceptance."#;

impl AcpManager {
    /// Project tools may write from a conversation with no task binding.
    pub fn notify_task_tree_changed(&self, project_id: &str) {
        self.emit(AcpGatewayEvent::TaskTreeChanged {
            project_id: project_id.to_owned(),
        });
    }

    /// The relay may maintain a worker's branch only while this exact user
    /// planning turn is live. Cancellation or dropping the turn revokes it.
    pub async fn task_plan_turn(
        &self,
        session: &str,
        task: uuid::Uuid,
        run: uuid::Uuid,
    ) -> Option<CancellationToken> {
        let live = self.live.read().await.get(session).cloned()?;
        let state = live.state.lock().await;
        let active = state.active_turn.as_ref()?;
        let (bound, guard) = active.plan_run.as_ref()?;
        (bound.task_id == task && bound.run_id == Some(run) && !guard.token().is_cancelled())
            .then(|| guard.token().child_token())
    }

    /// Resolve after dequeue so a queued edit uses the current focus and tools.
    /// Only the wire text receives this suffix, after any attachment references.
    pub(super) async fn prepare_plan(
        &self,
        live: &LiveSession,
        entry: &mut QueuedTurn,
    ) -> Result<()> {
        // Leave harness commands such as /compact untouched. Explicit skills
        // still receive the planning suffix, with their invocation at byte zero.
        if native_invocation(&entry.text) {
            let token = entry.text.split_whitespace().next().unwrap_or_default();
            let state = live.state.lock().await;
            let skill = state
                .available_commands
                .iter()
                .find(|c| token.strip_prefix(&c.invoke_prefix) == Some(c.invoke_name.as_str()))
                .map_or_else(
                    || token.starts_with('$') || token.starts_with("/skill:"),
                    |c| !c.builtin && c.kind == crate::CommandKind::Skill,
                );
            if !skill || crate::dialect::is_compact_prompt(&entry.text) {
                return Ok(());
            }
        }
        let row = self
            .storage
            .get_session(&live.session_id)
            .await?
            .ok_or_else(|| AcpError::NotFound(live.session_id.clone()))?;
        let target = entry.task_target();
        if target.is_some() && row.work_context.as_ref() != target {
            return Err(AcpError::Conflict(
                "task binding changed before planning".into(),
            ));
        }
        let scope = match (
            self.work_provider.get().and_then(std::sync::Weak::upgrade),
            row.workspace_id,
        ) {
            (Some(provider), Some(workspace)) => provider.plan_scope(&workspace, target).await?,
            _ if target.is_some() => {
                return Err(AcpError::Conflict("task project unavailable".into()));
            }
            _ => None,
        };
        let scope = match scope {
            Some(data) => format!("Project scope (data): {data}"),
            None => "No project is linked to this workspace. Discuss the plan here and ask for a project before saving tasks.".into(),
        };
        let guidance = escape_context_commands(
            live.harness_preset.as_deref(),
            &format!("{PLAN_GUIDANCE}\n{scope}"),
        );
        // A dispatched worker keeps its existing MCP branch permissions while
        // planning. This grant neither targets the Goal nor records a run.
        if let Some(work) = row.work_context.filter(|work| work.run_id.is_some()) {
            let mut state = live.state.lock().await;
            let active = state
                .active_turn
                .as_mut()
                .filter(|t| t.turn_id == entry.turn_id && t.outcome_tx.is_none())
                .ok_or_else(|| AcpError::Conflict("planning turn changed".into()))?;
            active.plan_run = Some((work, active.cancel.child_token().drop_guard()));
        }
        entry.note = Some(match entry.note.take() {
            Some(note) => format!("{note}\n\n{guidance}"),
            None => guidance,
        });
        Ok(())
    }
}

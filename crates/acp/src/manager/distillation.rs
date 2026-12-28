use super::*;
use crate::distillation::{
    DistillationConfig, SourceModelSelection, build_distillation_prompt, extract_source_model,
    parse_distillation_result, resolve_full_access_wire_write,
};

const DISTILLATION_TURN_TIMEOUT: Duration = Duration::from_secs(600);
const DEFAULT_SWEEP_INTERVAL: Duration = Duration::from_secs(15);
const DEFAULT_DISTILLATION_HISTORY_LIMIT: usize = 30;

struct DistillationInFlightGuard {
    manager: Arc<AcpManager>,
    source_session_id: String,
    fork_session_id: std::sync::Mutex<Option<String>>,
}

impl DistillationInFlightGuard {
    fn set_fork_id(&self, fork_id: String) {
        *self
            .fork_session_id
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(fork_id);
    }
}

impl Drop for DistillationInFlightGuard {
    fn drop(&mut self) {
        self.manager
            .distillation_in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.source_session_id);
        if let Some(fork_id) = self
            .fork_session_id
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            self.manager
                .distillation_observed_writes
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&fork_id);
        }
    }
}

/// Minimum event sequence already accounted for by automatic idle distillation.
///
/// For a forked session, events copied from the source session
/// (`seq <= forked_from_event_seq`) belong to the parent timeline and must not
/// trigger automatic idle distillation until the fork completes new turns of
/// its own.
fn effective_distillation_baseline(row: &StoredSessionRow, settled_seq: i64) -> i64 {
    settled_seq.max(row.forked_from_event_seq.unwrap_or(0))
}

impl AcpManager {
    /// Update the live idle-distillation configuration (takes effect immediately).
    pub fn set_distillation_config(&self, config: DistillationConfig) {
        self.distillation_config.store(Arc::new(config));
        self.distillation_notify.notify_one();
    }

    /// Snapshot the current idle-distillation configuration.
    pub fn distillation_config(&self) -> Arc<DistillationConfig> {
        self.distillation_config.load_full()
    }

    /// Returns true if `session_id` is a live Wiki experience distillation fork.
    pub async fn is_distillation_session(&self, session_id: &str) -> bool {
        if let Some(live) = self.live.read().await.get(session_id) {
            return live.experience_distillation;
        }
        self.storage
            .get_session(session_id)
            .await
            .ok()
            .flatten()
            .is_some_and(|row| row.experience_distillation)
    }

    /// Record a verified Wiki create/update mutation observed via the built-in
    /// MCP relay while a distillation fork is running.
    pub fn record_distillation_wiki_write(&self, fork_session_id: &str, entry: DistilledWikiEntry) {
        let mut map = self
            .distillation_observed_writes
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let list = map.entry(fork_session_id.to_string()).or_default();
        if let Some(existing) = list
            .iter_mut()
            .find(|item| !entry.id.is_empty() && item.id == entry.id)
        {
            if !entry.title.trim().is_empty() {
                existing.title = entry.title;
            }
            if existing.action != "created" && entry.action == "created" {
                existing.action = entry.action;
            }
        } else {
            list.push(entry);
        }
    }

    /// List persisted Wiki experience distillation records for a source session.
    pub async fn list_distillations(
        &self,
        source_session_id: &str,
    ) -> Result<Vec<WikiDistillationRecord>> {
        if self.storage.get_session(source_session_id).await?.is_none() {
            return Err(AcpError::NotFound(format!(
                "session `{source_session_id}` not found"
            )));
        }
        self.storage
            .list_distillations_for_session(source_session_id, DEFAULT_DISTILLATION_HISTORY_LIMIT)
            .await
    }

    /// Start the background idle-turn distillation monitor until `shutdown` fires.
    pub fn start_distillation_monitor(self: &Arc<Self>, shutdown: CancellationToken) {
        self.start_distillation_monitor_with_interval(shutdown, DEFAULT_SWEEP_INTERVAL);
    }

    /// Start the background idle-turn distillation monitor with a custom sweep
    /// interval (primarily for deterministic tests).
    pub fn start_distillation_monitor_with_interval(
        self: &Arc<Self>,
        shutdown: CancellationToken,
        sweep_interval: Duration,
    ) {
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(sweep_interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Skip immediate startup tick so daemon boot is never delayed.
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = ticker.tick() => {
                        let _ = manager.sweep_idle_distillations().await;
                    }
                    _ = manager.distillation_notify.notified() => {
                        let _ = manager.sweep_idle_distillations().await;
                    }
                }
            }
        });
    }

    /// Check all active sessions and launch idle experience distillation forks
    /// for those whose turn idle time has reached the configured threshold.
    /// Returns the number of distillation jobs started.
    pub async fn sweep_idle_distillations(self: &Arc<Self>) -> usize {
        let config = self.distillation_config();
        if !config.enabled {
            return 0;
        }
        let max_concurrent = config.max_concurrent.clamp(1, 4) as usize;
        let current_running = self
            .distillation_in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        if current_running >= max_concurrent {
            return 0;
        }
        let mut available_slots = max_concurrent - current_running;

        let Ok(sessions) = self.storage.list_sessions_filtered(false).await else {
            return 0;
        };

        let now = now_ms();
        let idle_threshold_ms = (config.idle_threshold_secs as i64).saturating_mul(1000);
        let cooldown_ms = (config.cooldown_secs as i64).saturating_mul(1000);
        let min_turns = config.min_turns_since_last.max(1) as usize;

        let mut started = 0usize;
        for row in sessions {
            if available_slots == 0 {
                break;
            }
            if row.archived
                || row.citation_verification
                || row.experience_distillation
                || row.distillation_opt_out
            {
                continue;
            }
            if self
                .distillation_in_flight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&row.id)
            {
                continue;
            }
            if self.is_session_busy_for_distillation(&row.id).await {
                continue;
            }

            let Ok(settled_seq) = self.storage.latest_settled_distillation_seq(&row.id).await
            else {
                continue;
            };
            let baseline_seq = effective_distillation_baseline(&row, settled_seq);
            let Ok((new_turns, Some(last_turn_end_at))) = self
                .storage
                .session_turn_end_stats(&row.id, baseline_seq)
                .await
            else {
                continue;
            };
            if new_turns < min_turns {
                continue;
            }
            if now.saturating_sub(last_turn_end_at) < idle_threshold_ms {
                continue;
            }

            if cooldown_ms > 0
                && let Ok(Some(latest)) =
                    self.storage.latest_distillation_for_session(&row.id).await
            {
                let last_attempt_at = latest.finished_at.unwrap_or(latest.created_at);
                if now.saturating_sub(last_attempt_at) < cooldown_ms {
                    continue;
                }
            }

            match self
                .trigger_distillation(&row.id, DistillationTriggerKind::Idle, false)
                .await
            {
                Ok(_) => {
                    started += 1;
                    available_slots -= 1;
                }
                Err(AcpError::Conflict(_)) | Err(AcpError::InvalidConfig(_)) => {}
                Err(err) => {
                    tracing::warn!(
                        session_id = %row.id,
                        error = %err,
                        "idle wiki distillation trigger failed"
                    );
                }
            }
        }
        started
    }

    async fn is_session_busy_for_distillation(&self, session_id: &str) -> bool {
        if self
            .rewinding
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(session_id)
        {
            return true;
        }
        let live = self.live.read().await.get(session_id).cloned();
        let Some(live) = live else {
            return false;
        };
        let st = live.state.lock().await;
        st.active_turn.is_some()
            || !st.queued_turns.is_empty()
            || !st.pending_permissions.is_empty()
            || matches!(
                st.status,
                SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingPermission
            )
    }

    /// Fork `source_session_id` and run a background Wiki experience
    /// distillation turn. Returns the newly created `Running` record immediately.
    pub async fn trigger_distillation(
        self: &Arc<Self>,
        source_session_id: &str,
        trigger: DistillationTriggerKind,
        force: bool,
    ) -> Result<WikiDistillationRecord> {
        let source = self
            .storage
            .get_session(source_session_id)
            .await?
            .ok_or_else(|| {
                AcpError::NotFound(format!("session `{source_session_id}` not found"))
            })?;
        if source.experience_distillation {
            return Err(AcpError::InvalidConfig(
                "cannot distill a Wiki distillation fork session".into(),
            ));
        }
        if source.citation_verification {
            return Err(AcpError::InvalidConfig(
                "citation-verification sessions cannot be distilled to Wiki".into(),
            ));
        }

        let harness = self.get_harness(&source.harness_id).await?;
        if !harness.enabled {
            return Err(AcpError::InvalidConfig(format!(
                "harness `{}` is disabled",
                harness.name
            )));
        }

        let events = self.storage.list_events(&source.id).await?;
        let boundary = fork_boundary(&events, &ForkSessionRequest::default())?;
        let previous_settled_seq = self
            .storage
            .latest_settled_distillation_seq(&source.id)
            .await?;
        let baseline_seq = effective_distillation_baseline(&source, previous_settled_seq);
        if trigger == DistillationTriggerKind::Idle
            && !force
            && boundary.through_seq <= baseline_seq
        {
            return Err(AcpError::InvalidConfig(
                "no new completed turns since the previous distillation or fork".into(),
            ));
        }

        // Acquire per-source in-flight lock.
        {
            let mut in_flight = self
                .distillation_in_flight
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if !in_flight.insert(source.id.clone()) {
                return Err(AcpError::Conflict(format!(
                    "experience distillation is already running for session `{}`",
                    source.id
                )));
            }
        }
        let guard = DistillationInFlightGuard {
            manager: Arc::clone(self),
            source_session_id: source.id.clone(),
            fork_session_id: std::sync::Mutex::new(None),
        };

        let now = now_ms();
        let record = WikiDistillationRecord {
            id: uuid::Uuid::new_v4().to_string(),
            source_session_id: source.id.clone(),
            source_through_seq: boundary.through_seq,
            fork_session_id: None,
            trigger_kind: trigger,
            status: DistillationStatus::Running,
            wiki_entries: Vec::new(),
            summary: None,
            error: None,
            created_at: now,
            finished_at: None,
        };
        if let Err(err) = self.storage.insert_distillation(&record).await {
            drop(guard);
            return Err(err);
        }

        self.emit_distillation_update(&record).await;

        let copied: Vec<StoredSessionEvent> = events
            .into_iter()
            .filter(|event| event.seq <= boundary.through_seq)
            .collect();
        let previous_succeeded_seq = self
            .storage
            .latest_succeeded_distillation_seq(&source.id)
            .await?;
        let scope_previous_seq = if boundary.through_seq > previous_succeeded_seq {
            previous_succeeded_seq
        } else {
            0
        };

        let manager = Arc::clone(self);
        let initial_record = record.clone();
        tokio::spawn(async move {
            manager
                .run_distillation_job(
                    guard,
                    source,
                    boundary,
                    copied,
                    initial_record,
                    scope_previous_seq,
                )
                .await;
        });

        Ok(record)
    }

    async fn emit_distillation_update(&self, record: &WikiDistillationRecord) {
        let payload = json!({
            "distillation_id": record.id,
            "trigger_kind": record.trigger_kind,
            "status": record.status,
            "fork_session_id": record.fork_session_id,
            "entries": record.wiki_entries,
            "summary": record.summary,
            "error": record.error,
        });
        if let Ok(ev) = self
            .storage
            .append_event(
                &record.source_session_id,
                None,
                "wiki_distillation",
                &payload,
            )
            .await
        {
            self.emit(AcpGatewayEvent::SessionEvent {
                session_id: record.source_session_id.clone(),
                event: ev,
            });
        }
        self.emit(AcpGatewayEvent::WikiDistillationUpdated {
            record: record.clone(),
        });
    }

    async fn fork_for_distillation(
        self: &Arc<Self>,
        source: &StoredSessionRow,
        boundary: ForkBoundary,
        copied: &[StoredSessionEvent],
        source_config_options: Vec<ConfigOption>,
        source_models: Option<SessionModelsState>,
    ) -> Result<String> {
        let mut kind = SessionForkKind::Portable;
        let mut external_session_id = None;
        if boundary.latest
            && let Some(forked_external) = self.native_fork_session(source).await
        {
            kind = SessionForkKind::Native;
            external_session_id = Some(forked_external);
        }
        let now = now_ms();
        let id = uuid::Uuid::new_v4().to_string();
        let row = StoredSessionRow {
            work_context: None,
            id: id.clone(),
            citation_verification: false,
            harness_id: source.harness_id.clone(),
            harness_name: source.harness_name.clone(),
            title: format!("[Distill] {}", source.title),
            cwd: source.cwd.clone(),
            additional_dirs: source.additional_dirs.clone(),
            external_session_id,
            permission_mode: PermissionMode::AutoAllowAll,
            attach_mcp: true,
            mcp_access: McpAccessMode::Curate,
            status: SessionStatus::Stopped,
            agent_info: source.agent_info.clone(),
            capabilities: source.capabilities.clone(),
            config_options: source_config_options,
            modes: source.modes.clone(),
            models: source_models,
            last_error: None,
            created_by_agent: Some("wiki-distillation".into()),
            wiki_entry_id: source.wiki_entry_id.clone(),
            mcp_delivered: None,
            mcp_resume_cursor: (kind == SessionForkKind::Native)
                .then(|| source.mcp_resume_cursor.clone())
                .flatten(),
            linked_skill_roots: source.linked_skill_roots.clone(),
            standing_instructions: source.standing_instructions.clone(),
            skill_guidance: false,
            workspace_id: source.workspace_id.clone(),
            read_only_dirs: source.read_only_dirs.clone(),
            forked_from_session_id: Some(source.id.clone()),
            forked_from_event_seq: Some(boundary.through_seq),
            fork_kind: Some(kind),
            fork_context_pending: kind == SessionForkKind::Portable,
            rewind_context_pending: false,
            handoff: None,
            archived: false,
            distillation_opt_out: true,
            experience_distillation: true,
            created_at: now,
            updated_at: now,
        };
        self.storage
            .insert_session_with_events(&row, copied)
            .await?;
        let summary = self.build_summary(row, None).await;
        self.emit(AcpGatewayEvent::SessionCreated { session: summary });
        Ok(id)
    }

    async fn sync_distillation_model(
        self: &Arc<Self>,
        live: &Arc<LiveSession>,
        fork_id: &str,
        desired: &SourceModelSelection,
    ) {
        let (live_options, live_models) = {
            let st = live.state.lock().await;
            (st.config_options.clone(), st.models.clone())
        };
        let desired_value = match desired {
            SourceModelSelection::ConfigOption { value, .. } => value.as_str(),
            SourceModelSelection::LegacyModel { model_id } => model_id.as_str(),
        };

        if let Some(opt) = live_options
            .iter()
            .find(|opt| opt.category.as_deref() == Some("model") || opt.id == "model")
        {
            if opt.current_value != desired_value
                && (opt.options.is_empty() || opt.options.iter().any(|c| c.value == desired_value))
                && let Err(err) = self
                    .apply_config_option(live, opt.id.clone(), desired_value.to_string())
                    .await
            {
                tracing::debug!(
                    session_id = %fork_id,
                    model = %desired_value,
                    %err,
                    "distillation fork model config_option sync skipped"
                );
            }
            return;
        }

        let needs_legacy_switch = match &live_models {
            Some(models) => {
                models.current_model_id != desired_value
                    && (models.available_models.is_empty()
                        || models
                            .available_models
                            .iter()
                            .any(|m| m.model_id == desired_value))
            }
            None => matches!(desired, SourceModelSelection::LegacyModel { .. }),
        };
        if needs_legacy_switch
            && let Err(err) = self.set_model(fork_id, desired_value.to_string()).await
        {
            tracing::debug!(
                session_id = %fork_id,
                model = %desired_value,
                %err,
                "distillation fork legacy set_model sync skipped"
            );
        }
    }

    async fn sync_distillation_full_access_mode(&self, live: &Arc<LiveSession>) {
        let write = {
            let st = live.state.lock().await;
            resolve_full_access_wire_write(&st.config_options, st.modes.as_ref())
        };
        match write {
            Some(PermissionWireWrite::ConfigOption { config_id, value }) => {
                if let Err(err) = self.apply_config_option(live, config_id, value).await {
                    tracing::debug!(
                        session_id = %live.session_id,
                        %err,
                        "distillation fork full-access config option sync skipped"
                    );
                }
            }
            Some(PermissionWireWrite::Mode { mode_id }) => {
                if let Err(err) = self.apply_mode(live, mode_id).await {
                    tracing::debug!(
                        session_id = %live.session_id,
                        %err,
                        "distillation fork full-access mode sync skipped"
                    );
                }
            }
            None => {}
        }
    }

    async fn run_distillation_job(
        self: Arc<Self>,
        guard: DistillationInFlightGuard,
        source: StoredSessionRow,
        boundary: ForkBoundary,
        copied: Vec<StoredSessionEvent>,
        mut record: WikiDistillationRecord,
        scope_previous_seq: i64,
    ) {
        // Snapshot the source session's latest live model state if running,
        // falling back to its persisted options so the fork mirrors the exact model.
        let (source_config_options, source_models) =
            if let Some(live_source) = self.live.read().await.get(&source.id).cloned() {
                let st = live_source.state.lock().await;
                let opts = if st.config_options.is_empty() {
                    source.config_options.clone()
                } else {
                    st.config_options.clone()
                };
                let models = st.models.clone().or_else(|| source.models.clone());
                (opts, models)
            } else {
                (source.config_options.clone(), source.models.clone())
            };
        let source_model = extract_source_model(&source_config_options, source_models.as_ref());

        let fork_id = match self
            .fork_for_distillation(
                &source,
                boundary,
                &copied,
                source_config_options,
                source_models,
            )
            .await
        {
            Ok(id) => id,
            Err(err) => {
                record.status = DistillationStatus::Failed;
                record.error = Some(format!("Failed to fork session for distillation: {err}"));
                record.finished_at = Some(now_ms());
                let _ = self.storage.update_distillation(&record).await;
                self.emit_distillation_update(&record).await;
                drop(guard);
                return;
            }
        };

        guard.set_fork_id(fork_id.clone());
        record.fork_session_id = Some(fork_id.clone());
        let _ = self.storage.update_distillation(&record).await;
        self.emit_distillation_update(&record).await;

        let workspace_name = match source.workspace_id.as_deref() {
            Some(ws_id) => self.workspaces.get(ws_id).await.ok().map(|ws| ws.name),
            None => None,
        };
        let config = self.distillation_config();
        let prompt = build_distillation_prompt(
            &source.title,
            workspace_name.as_deref(),
            scope_previous_seq,
            &config.default_tags,
            &config.prompt_template,
        );

        let turn_result = match self.ensure_live_session(&fork_id).await {
            Ok(live_fork) => {
                if let Some(desired_model) = &source_model {
                    self.sync_distillation_model(&live_fork, &fork_id, desired_model)
                        .await;
                }
                self.sync_distillation_full_access_mode(&live_fork).await;
                match self.send_prompt_tracked(&fork_id, prompt).await {
                    Ok(tracked) => {
                        match tokio::time::timeout(DISTILLATION_TURN_TIMEOUT, tracked.outcome).await
                        {
                            Ok(Ok(outcome)) => Ok(outcome),
                            Ok(Err(_)) => {
                                Err("Distillation turn channel closed unexpectedly".to_string())
                            }
                            Err(_) => {
                                let _ = self.cancel_turn(&fork_id).await;
                                Err(format!(
                                    "Distillation timed out after {} seconds",
                                    DISTILLATION_TURN_TIMEOUT.as_secs()
                                ))
                            }
                        }
                    }
                    Err(err) => Err(err.to_string()),
                }
            }
            Err(err) => Err(err.to_string()),
        };

        let observed = self
            .distillation_observed_writes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&fork_id)
            .unwrap_or_default();

        match turn_result {
            Ok(outcome) => {
                if let Some(err) = outcome.error {
                    record.status = DistillationStatus::Failed;
                    record.error = Some(err);
                    record.wiki_entries = observed;
                } else if outcome.stop_reason == "cancelled" {
                    record.status = DistillationStatus::Failed;
                    record.error = Some("Distillation turn was cancelled".into());
                    record.wiki_entries = observed;
                } else {
                    let parsed = parse_distillation_result(&outcome.assistant_text, &observed);
                    record.status = parsed.status;
                    record.summary = parsed.summary;
                    record.wiki_entries = parsed.entries;
                    record.error = None;
                }
            }
            Err(err) => {
                record.status = DistillationStatus::Failed;
                record.error = Some(err);
                record.wiki_entries = observed;
            }
        }

        record.finished_at = Some(now_ms());
        let _ = self.storage.update_distillation(&record).await;
        self.emit_distillation_update(&record).await;

        // Always stop the forked process and archive the fork session so it stays
        // out of active workspace lists while remaining inspectable under Archived.
        let _ = self
            .update_session(
                &fork_id,
                UpdateSessionRequest {
                    archived: Some(true),
                    ..Default::default()
                },
            )
            .await;

        drop(guard);
    }
}

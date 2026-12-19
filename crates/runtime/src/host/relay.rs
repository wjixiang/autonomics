//! Per-agent relay: the registry entry, the command/event bridge task, and
//! the message-transport + shutdown paths that talk to registered agents.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use agentik_core::memory::MemoryBackend;
use agentik_sdk::model::Model;
use arc_swap::ArcSwapOption;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;

use super::{AgentHandle, HostEvent, RuntimeHost, TaggedEvent};

/// Commands sent to a per-agent relay task.
pub(super) enum AgentCommand {
    Message {
        text: String,
        delegation_id: Option<uuid::Uuid>,
        origin: agentik_types::MessageOrigin,
    },
    Shutdown,
    Cancel,
    ListContexts,
    SetModel(crate::model_actor::ModelBinding),
    Compact,
}

/// Internal entry for one registered agent.
pub(super) struct AgentEntry {
    pub(super) cmd_tx: UnboundedSender<AgentCommand>,
    pub(super) _relay_task: JoinHandle<std::result::Result<(), agentik_core::supervise::TaskPanic>>,
    /// Capability metadata for routing and discovery.
    ///
    /// `status` and `last_event` mirror the live runtime fields — the
    /// host writes to both this struct and `info` so that
    /// `GetAgentInfo` / `GetStatus` (which serialize `AgentInfo`) see the
    /// same value that `update_agent_status` last set.
    pub(super) info: crate::control::AgentInfo,
    /// Live runtime status — the agent's unified
    /// [`agentik_types::AgentLifecycleStatus`]. Updated on every observed
    /// [`agentik_sdk::types::AgentEvent`] that carries a lifecycle signal.
    /// Surfaces "what is agent X doing?" without requiring the agent to
    /// expose anything new.
    pub(super) status: agentik_types::AgentLifecycleStatus,
    /// Most recent event summary (tool name on AwaitingTool, error
    /// message on Failed, etc.). `None` until the first event lands.
    pub(super) last_event: Option<String>,
    /// Shared model slot — same Arc as the relay's AgentHandle.
    /// Allows querying and hot-swapping the model without direct
    /// access to the moved AgentHandle.
    pub(super) model: Arc<ArcSwapOption<Model>>,
    /// The agent's published route (group member of the current turn).
    pub(super) route: Arc<agentik_core::model_router::RouteCell>,
    /// Name of the strategy group the agent is configured with. Set when
    /// the binding is applied — before any turn runs — so status readers
    /// can name the group from the start.
    pub(super) group: Option<String>,
    /// Last `RouteInfo::seq` observed on `route`; a change is announced as
    /// `AgentModelChanged`.
    pub(super) observed_route_seq: u64,
    /// Shared memory backend — same Arc as the agent's runtime.
    pub(super) memory: Arc<MemoryBackend>,
    /// Set when the host enqueues an inbound message but the target agent has
    /// not yet emitted `TurnStarted`. This closes the Idle-status race where
    /// several peer messages could queue before the runtime status caught up.
    pub(super) inbound_pending: Arc<AtomicBool>,
    /// When the entry last settled into a passivation-idle state with no
    /// pending work (virtual-actor passivation timer). `None` while busy
    /// or while background tasks / queued input remain.
    pub(super) idle_since: Option<std::time::Instant>,
    /// Background tool tasks dispatched without their completion observed
    /// yet (ToolCallBackground without ToolBackgroundComplete). The
    /// passivation sweep waits for these to drain — a fire-and-forget
    /// download outlives its turn, and evicting the instance would kill it.
    pub(super) background_pending: usize,
    /// Final status of this agent's most recent `TurnCompleted`, awaiting
    /// the trailing `Done` event. Written on `TurnCompleted`, consumed by
    /// the `Done` arm to resolve delegations with the correct terminal
    /// status. `None` when no turn completed since the last `Done`.
    pub(super) turn_outcome: Option<agentik_types::TurnExecutionStatus>,
    /// True while a turn has been dispatched or is running on this agent.
    /// User messages arriving while `turn_in_flight` is true are held in
    /// `queued_messages` so they can be reordered, edited, steered, or deleted.
    pub(super) turn_in_flight: bool,
    /// User messages waiting behind an active turn in FIFO order.
    pub(super) queued_messages: VecDeque<crate::control::QueuedAgentMessage>,
}

impl RuntimeHost {
    // ── Agent registration + multiplexed transport ─────────

    /// Register an [`AgentHandle`] with the host's internal multiplexer.
    ///
    /// After registration, use [`send_to`](Self::send_to) for message
    /// delivery and [`recv_any`](Self::recv_any) for unified event polling.
    /// The host takes ownership of the handle — do not use it directly
    /// after registration.
    ///
    /// Returns the enriched info (with `agent_id` and the model fields
    /// filled from the live slot) for callers to broadcast in
    /// [`HostEvent::AgentRegistered`].
    pub fn register_agent(
        &mut self,
        handle: AgentHandle,
        info: crate::control::AgentInfo,
    ) -> crate::control::AgentInfo {
        let path = handle.path.clone();
        let agent_id = handle.agent_id;
        let relay_name = path.as_str().to_string();
        let model = handle.model.clone(); // Clone Arc before moving handle
        let route = handle.route.clone();
        let group = handle.group.clone();
        let memory = Arc::clone(&handle.memory);
        let mut info = info;
        info.agent_id = Some(agent_id);
        fill_model_fields(&mut info, &model);
        let event_tx = self.event_tx.clone();
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<AgentCommand>();

        let relay = AgentRelay {
            handle,
            cmd_rx,
            event_tx,
            name: relay_name.clone(),
        };
        let relay_task = agentik_core::supervise::spawn_safe(
            &self.infra.runtime_handle,
            &format!("relay::{relay_name}"),
            async move {
                relay.run().await;
            },
        );

        self.agents.insert(
            path.as_str().to_string(),
            AgentEntry {
                cmd_tx,
                _relay_task: relay_task,
                status: info.status,
                last_event: info.last_event.clone(),
                info: info.clone(),
                model,
                route,
                group,
                observed_route_seq: 0,
                memory,
                inbound_pending: Arc::new(AtomicBool::new(false)),
                idle_since: Some(std::time::Instant::now()),
                background_pending: 0,
                turn_outcome: None,
                turn_in_flight: false,
                queued_messages: VecDeque::new(),
            },
        );

        info
    }

    /// Send a message to a named agent (via the relay task).
    ///
    /// `name` should already be a resolved full path. Callers that receive
    /// user/LLM-provided names should call [`resolve_agent`](Self::resolve_agent)
    /// first.
    ///
    /// Returns `Err` when the message was dropped — the agent is not in the
    /// live registry (e.g. the registry was emptied by a restart) or its
    /// command loop has exited. Historically both cases failed silently,
    /// which let callers acknowledge messages that never reached anyone.
    pub fn send_to(&self, name: &str, message: String) -> std::result::Result<(), String> {
        self.send_with_origin(name, message, agentik_types::MessageOrigin::User)
    }

    fn send_with_origin(
        &self,
        name: &str,
        message: String,
        origin: agentik_types::MessageOrigin,
    ) -> std::result::Result<(), String> {
        if !self.agents.contains_key(name) {
            return Err(format!(
                "Agent '{name}' is not registered. The live registry is empty until \
                 agents are spawned and resets on daemon restart; re-spawn or recover \
                 the agent before delivering messages."
            ));
        }
        if !self.enqueue_agent_message(name, message, None, origin) {
            return Err(format!(
                "Agent '{name}' is not accepting commands (its loop has exited)."
            ));
        }
        Ok(())
    }

    pub(super) fn enqueue_agent_message(
        &self,
        name: &str,
        message: String,
        delegation_id: Option<uuid::Uuid>,
        origin: agentik_types::MessageOrigin,
    ) -> bool {
        if let Some(entry) = self.agents.get(name) {
            let sent = entry
                .cmd_tx
                .send(AgentCommand::Message {
                    text: message,
                    delegation_id,
                    origin,
                })
                .is_ok();
            if sent {
                entry.inbound_pending.store(true, Ordering::Release);
            }
            sent
        } else {
            false
        }
    }

    /// Query the model info for a named agent (for TUI rendering).
    /// The string is the provider-precise `provider:model` spec.
    pub fn agent_model_info(&self, name: &str) -> Option<(String, u64)> {
        self.agents.get(name).and_then(|e| {
            e.model
                .load_full()
                .as_deref()
                .map(|m| (m.model_spec(), m.model_info.context_length))
        })
    }

    /// Clone an entry's capability info with the model fields refreshed
    /// from the live slot. `GetStatus` / `GetAgentInfo` serialize through
    /// this so a later hot-swap (per-agent override or the shared daemon
    /// default) is reflected without re-registering.
    /// Deliver a user message to a live agent, queueing it if a turn is already
    /// in flight so the user can reorder, edit, steer, or delete it before it runs.
    pub(super) fn deliver_user_message(
        &mut self,
        name: &str,
        message: String,
    ) -> std::result::Result<(), String> {
        let Some(entry) = self.agents.get_mut(name) else {
            return Err(format!(
                "Agent '{name}' is not registered. The live registry is empty until \
                 agents are spawned and resets on daemon restart; re-spawn or recover \
                 the agent before delivering messages."
            ));
        };
        if entry.turn_in_flight || entry.inbound_pending.load(Ordering::Acquire) {
            if entry.cmd_tx.is_closed() {
                return Err(format!(
                    "Agent '{name}' is not accepting commands (its loop has exited)."
                ));
            }
            entry
                .queued_messages
                .push_back(crate::control::QueuedAgentMessage {
                    id: uuid::Uuid::new_v4().to_string(),
                    text: message,
                    created_at: chrono::Utc::now().timestamp_millis(),
                });
            entry.idle_since = None;
            let snapshot: Vec<_> = entry.queued_messages.iter().cloned().collect();
            self.emit_host_event(HostEvent::AgentQueueUpdated {
                path: name.to_string(),
                queued_messages: snapshot,
            });
            return Ok(());
        }
        if !self.enqueue_agent_message(name, message, None, agentik_types::MessageOrigin::User) {
            return Err(format!(
                "Agent '{name}' is not accepting commands (its loop has exited)."
            ));
        }
        if let Some(entry) = self.agents.get_mut(name) {
            entry.turn_in_flight = true;
            entry.idle_since = None;
        }
        Ok(())
    }

    /// Pop and dispatch the next queued user message for `name` once a turn settles.
    pub(super) fn drain_next_queued_message(&mut self, name: &str) {
        let next = {
            let Some(entry) = self.agents.get_mut(name) else {
                return;
            };
            let next = entry.queued_messages.pop_front();
            match next {
                Some(msg) => {
                    entry.turn_in_flight = true;
                    entry.idle_since = None;
                    let snapshot: Vec<_> = entry.queued_messages.iter().cloned().collect();
                    Some((msg, snapshot))
                }
                None => {
                    entry.turn_in_flight = false;
                    if super::status::is_passivation_idle_status(entry.status)
                        && entry.background_pending == 0
                        && !entry.inbound_pending.load(Ordering::Acquire)
                    {
                        entry.idle_since =
                            Some(entry.idle_since.unwrap_or_else(std::time::Instant::now));
                    }
                    None
                }
            }
        };
        if let Some((msg, snapshot)) = next {
            self.emit_host_event(HostEvent::AgentQueueUpdated {
                path: name.to_string(),
                queued_messages: snapshot,
            });
            if !self.enqueue_agent_message(name, msg.text, None, agentik_types::MessageOrigin::User)
                && let Some(entry) = self.agents.get_mut(name)
            {
                entry.turn_in_flight = false;
            }
        }
    }

    /// Update the text of a queued user message.
    pub(super) fn update_queued_message(
        &mut self,
        name: &str,
        id: &str,
        text: String,
    ) -> std::result::Result<Vec<crate::control::QueuedAgentMessage>, String> {
        if text.trim().is_empty() {
            return Err("queued message text must not be empty".into());
        }
        let resolved = self.resolve_agent(name).unwrap_or_else(|| name.to_string());
        let snapshot = {
            let entry = self
                .agents
                .get_mut(&resolved)
                .ok_or_else(|| format!("Agent '{resolved}' is not registered."))?;
            let item = entry
                .queued_messages
                .iter_mut()
                .find(|item| item.id == id)
                .ok_or_else(|| format!("queued message '{id}' not found or already started"))?;
            item.text = text;
            entry.queued_messages.iter().cloned().collect::<Vec<_>>()
        };
        self.emit_host_event(HostEvent::AgentQueueUpdated {
            path: resolved,
            queued_messages: snapshot.clone(),
        });
        Ok(snapshot)
    }

    /// Remove a queued user message before it starts running.
    pub(super) fn delete_queued_message(
        &mut self,
        name: &str,
        id: &str,
    ) -> std::result::Result<Vec<crate::control::QueuedAgentMessage>, String> {
        let resolved = self.resolve_agent(name).unwrap_or_else(|| name.to_string());
        let snapshot = {
            let entry = self
                .agents
                .get_mut(&resolved)
                .ok_or_else(|| format!("Agent '{resolved}' is not registered."))?;
            let pos = entry
                .queued_messages
                .iter()
                .position(|item| item.id == id)
                .ok_or_else(|| format!("queued message '{id}' not found or already started"))?;
            entry.queued_messages.remove(pos);
            entry.queued_messages.iter().cloned().collect::<Vec<_>>()
        };
        self.emit_host_event(HostEvent::AgentQueueUpdated {
            path: resolved,
            queued_messages: snapshot.clone(),
        });
        Ok(snapshot)
    }

    /// Reorder queued user messages according to `ids`.
    pub(super) fn reorder_queued_messages(
        &mut self,
        name: &str,
        ids: Vec<String>,
    ) -> std::result::Result<Vec<crate::control::QueuedAgentMessage>, String> {
        let resolved = self.resolve_agent(name).unwrap_or_else(|| name.to_string());
        let snapshot = {
            let entry = self
                .agents
                .get_mut(&resolved)
                .ok_or_else(|| format!("Agent '{resolved}' is not registered."))?;
            let mut remaining: Vec<_> = entry.queued_messages.drain(..).collect();
            for id in ids {
                if let Some(pos) = remaining.iter().position(|item| item.id == id) {
                    entry.queued_messages.push_back(remaining.remove(pos));
                }
            }
            for item in remaining {
                entry.queued_messages.push_back(item);
            }
            entry.queued_messages.iter().cloned().collect::<Vec<_>>()
        };
        self.emit_host_event(HostEvent::AgentQueueUpdated {
            path: resolved,
            queued_messages: snapshot.clone(),
        });
        Ok(snapshot)
    }

    /// Move a queued user message to the front and cancel the active turn so it runs next.
    pub(super) fn steer_queued_message(
        &mut self,
        name: &str,
        id: &str,
    ) -> std::result::Result<Vec<crate::control::QueuedAgentMessage>, String> {
        let resolved = self.resolve_agent(name).unwrap_or_else(|| name.to_string());
        let (snapshot, was_in_flight) = {
            let entry = self
                .agents
                .get_mut(&resolved)
                .ok_or_else(|| format!("Agent '{resolved}' is not registered."))?;
            let pos = entry
                .queued_messages
                .iter()
                .position(|item| item.id == id)
                .ok_or_else(|| format!("queued message '{id}' not found or already started"))?;
            let item = entry.queued_messages.remove(pos).expect("position valid");
            entry.queued_messages.push_front(item);
            let was_in_flight = entry.turn_in_flight;
            if was_in_flight {
                let _ = entry.cmd_tx.send(AgentCommand::Cancel);
            }
            (
                entry.queued_messages.iter().cloned().collect::<Vec<_>>(),
                was_in_flight,
            )
        };
        if was_in_flight {
            self.emit_host_event(HostEvent::AgentQueueUpdated {
                path: resolved,
                queued_messages: snapshot.clone(),
            });
            Ok(snapshot)
        } else {
            self.drain_next_queued_message(&resolved);
            let updated = self
                .agents
                .get(&resolved)
                .map(|entry| entry.queued_messages.iter().cloned().collect())
                .unwrap_or_default();
            Ok(updated)
        }
    }

    pub(super) fn snapshot_info(&self, entry: &AgentEntry) -> crate::control::AgentInfo {
        let mut info = entry.info.clone();
        fill_model_fields(&mut info, &entry.model);
        info.queued_messages = entry.queued_messages.iter().cloned().collect();
        info
    }

    /// Notify listeners that an agent has been shut down.
    /// Called from `shutdown_agent` / `shutdown_all_agents`.
    fn notify_unregistered(&self, name: &str, cause: super::events::RemovalCause) {
        self.emit_host_event(HostEvent::AgentUnregistered {
            path: name.to_string(),
            cause,
        });
    }

    /// Shut down a named agent and remove it from the registry.
    pub fn shutdown_agent(&mut self, name: &str) {
        self.shutdown_agent_with(name, super::events::RemovalCause::Explicit);
    }

    /// Shut down a named agent and remove it from the registry, tagging
    /// the `AgentUnregistered` event with why the instance left. The
    /// identity survives in storage for every cause.
    pub fn shutdown_agent_with(&mut self, name: &str, cause: super::events::RemovalCause) {
        self.fail_pending_delegations(name, "target agent shut down before completion");
        if let Some(entry) = self.agents.remove(name) {
            let _ = entry.cmd_tx.send(AgentCommand::Shutdown);
        }
        self.notify_unregistered(name, cause);
    }

    /// Shut down all registered agents and await their graceful exit.
    ///
    /// Each agent's relay task calls `handle.join()` which waits for the
    /// agent's `run()` loop to process the `Shutdown` event, pause all
    /// sessions (persist snapshots + end WAL sessions), and flush pending
    /// `persist_worker` operations.
    ///
    /// **Must be called from within the tokio runtime** (e.g. inside a
    /// `block_on`) so that background tasks can make progress while we
    /// await their completion.
    pub async fn shutdown_all_agents_and_wait(&mut self) {
        let names: Vec<String> = self.agents.keys().cloned().collect();
        for name in &names {
            self.fail_pending_delegations(name, "target agent shut down before completion");
        }
        let mut relay_tasks = Vec::new();
        for (_, entry) in self.agents.drain() {
            let _ = entry.cmd_tx.send(AgentCommand::Shutdown);
            relay_tasks.push(entry._relay_task);
        }
        for name in names {
            self.notify_unregistered(&name, super::events::RemovalCause::DaemonShutdown);
        }
        // Wait for all relay tasks to finish. Each relay loop calls
        // `handle.join().await` before exiting, which in turn waits for
        // the agent's `run()` to complete its session-pause shutdown.
        for task in relay_tasks {
            match task.await {
                Ok(Ok(())) => {}
                Ok(Err(panic)) => {
                    tracing::error!(
                        target: "spawn_safe",
                        task = %panic.task,
                        panic = %panic.msg,
                        "relay task panicked during shutdown"
                    );
                }
                Err(join_err) => {
                    tracing::error!(error = %join_err, "relay task join error during shutdown");
                }
            }
        }
    }

    /// Shut down all registered agents (fire-and-forget).
    ///
    /// **Prefer [`shutdown_all_agents_and_wait`](Self::shutdown_all_agents_and_wait)
    /// when the runtime is still alive** — this method does NOT wait for
    /// agents to gracefully pause their sessions. It exists for scenarios
    /// where the caller cannot await (e.g. sync code paths).
    pub fn shutdown_all_agents(&mut self) {
        let names: Vec<String> = self.agents.keys().cloned().collect();
        for name in &names {
            self.fail_pending_delegations(name, "target agent shut down before completion");
        }
        for (_, entry) in self.agents.drain() {
            let _ = entry.cmd_tx.send(AgentCommand::Shutdown);
        }
        for name in names {
            self.notify_unregistered(&name, super::events::RemovalCause::DaemonShutdown);
        }
    }
}

/// The per-agent messenger: owns one [`AgentHandle`] and bridges
/// - **Inbound**: `AgentCommand`s from the host → `send_message`/`shutdown`
/// - **Outbound**: `AgentEvent`s from the agent → tagged events to host
struct AgentRelay {
    handle: AgentHandle,
    cmd_rx: UnboundedReceiver<AgentCommand>,
    event_tx: UnboundedSender<TaggedEvent>,
    name: String,
}

impl AgentRelay {
    async fn run(mut self) {
        tracing::debug!(agent = %self.name, "relay task started");

        loop {
            tokio::select! {
                biased;

                cmd = self.cmd_rx.recv() => match cmd {
                    Some(AgentCommand::Message {
                        text,
                        delegation_id,
                        origin,
                    }) => self.handle.send_with_origin(text, origin, delegation_id),
                    Some(AgentCommand::Cancel) => {
                        self.handle.cancel();
                    }
                    Some(AgentCommand::ListContexts) => {
                        self.handle.list_contexts();
                    }
                    Some(AgentCommand::SetModel(binding)) => {
                        self.handle.set_binding(binding);
                    }
                    Some(AgentCommand::Compact) => {
                        self.handle.compact();
                    }
                    Some(AgentCommand::Shutdown) | None => {
                        self.handle.shutdown();
                        break;
                    }
                },

                // Events are checked AFTER commands so that a streaming
                // event flood cannot starve Cancel / Shutdown.  Commands are
                // infrequent, so prioritising them adds negligible latency
                // to event forwarding while guaranteeing prompt interrupts.
                event = self.handle.recv_event() => match event {
                    Some(ev) => {
                        if self.event_tx.send((self.name.clone(), ev)).is_err() {
                            break;
                        }
                    }
                    None => break,
                },
            }
        }

        // After breaking out of the relay loop, wait for the agent's `run()`
        // task to finish. The agent needs time to process the Shutdown event,
        // pause all sessions (persist snapshots + end WAL sessions), and flush
        // any remaining persist_worker messages. Without this await, dropping
        // the runtime would kill the task mid-shutdown, causing data loss.
        self.handle.join().await;

        tracing::debug!(agent = %self.name, "relay task exited");
    }
}

// ═══════════════════════════════════════════════════════════════════════
// Drop — best-effort shutdown
// ═══════════════════════════════════════════════════════════════════════

impl Drop for RuntimeHost {
    fn drop(&mut self) {
        for (_, entry) in self.agents.drain() {
            let _ = entry.cmd_tx.send(AgentCommand::Shutdown);
        }
    }
}

/// Overlay the live model spec onto an [`AgentInfo`](crate::control::AgentInfo).
/// Reads through the shared `ArcSwapOption`, so agents that inherited the
/// daemon-wide default slot report the current default, not the one at
/// registration time. Clears both fields when the slot is empty.
fn fill_model_fields(info: &mut crate::control::AgentInfo, model: &Arc<ArcSwapOption<Model>>) {
    match model.load_full().as_deref() {
        Some(model) => {
            info.model = Some(model.model_spec());
            info.context_length = Some(model.model_info.context_length);
        }
        None => {
            info.model = None;
            info.context_length = None;
        }
    }
}

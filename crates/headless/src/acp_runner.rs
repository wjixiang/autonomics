//! Execute a headless run in its own external ACP session.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use gateway::{GatewayClient, acp};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{RunError, RunSummary, event::*, processor::OutputProcessor};

pub struct AcpRunConfig {
    pub run_id: Uuid,
    pub harness: String,
    pub workspace_id: Option<String>,
    pub title: String,
    pub prompt: String,
    pub model: Option<String>,
    pub timeout: Option<Duration>,
    pub cancel: CancellationToken,
}

pub async fn run_acp<P: OutputProcessor>(
    config: AcpRunConfig,
    processor: &mut P,
) -> Result<(RunSummary, Option<String>), RunError> {
    let client = connect_or_hint().await?;
    run_acp_with_client(client, config, processor).await
}

pub async fn run_acp_with_client<P: OutputProcessor>(
    client: GatewayClient,
    config: AcpRunConfig,
    processor: &mut P,
) -> Result<(RunSummary, Option<String>), RunError> {
    let started = Instant::now();
    let cancel = config.cancel.clone();
    let timeout = config.timeout;
    let deadline = async {
        match timeout {
            Some(duration) => tokio::time::sleep(duration).await,
            None => std::future::pending().await,
        }
    };
    tokio::pin!(deadline);

    let create = async {
        let harnesses = client.acp_harnesses().await.map_err(gateway_error)?;
        let enabled = || harnesses.iter().filter(|harness| harness.enabled);
        let harness = match enabled().find(|item| item.id == config.harness) {
            Some(harness) => harness,
            None => {
                let mut matches = enabled().filter(|item| item.name == config.harness);
                match (matches.next(), matches.next()) {
                    (Some(harness), None) => harness,
                    _ => {
                        return Err(RunError::Spawn {
                            message: format!(
                                "select an enabled ACP harness by its unique name or ID: `{}`",
                                config.harness
                            ),
                        });
                    }
                }
            }
        };
        let cwd = if config.workspace_id.is_none() {
            Some(
                std::env::current_dir()
                    .map_err(|error| RunError::Spawn {
                        message: error.to_string(),
                    })?
                    .to_string_lossy()
                    .into_owned(),
            )
        } else {
            None
        };
        client
            .acp_create_session(&acp::CreateSessionRequest {
                harness_id: harness.id.clone(),
                title: Some(config.title.clone()),
                cwd,
                workspace_id: config.workspace_id.clone(),
                permission_mode: Some(acp::PermissionMode::Ask),
                additional_dirs: Vec::new(),
                attach_mcp: None,
                mcp_access: None,
                created_by_agent: None,
                wiki_entry_id: None,
                linked_skill_roots: Vec::new(),
                standing_instructions: None,
                auto_start: false,
            })
            .await
            .map_err(gateway_error)
    };

    // During creation there is no running process or submitted prompt.
    let session = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(RunError::Cancelled),
        _ = &mut deadline => return Err(RunError::Cancelled),
        result = create => result?,
    };
    let session_id = &session.summary.id;
    let setup = configure_model(&client, session_id, config.model.as_deref());
    let model = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(RunError::Cancelled),
        _ = &mut deadline => Err(RunError::Cancelled),
        result = setup => result,
    };
    let model = match model {
        Ok(model) => model,
        Err(error) => {
            let _ = client.acp_stop_session(session_id).await;
            return Err(error);
        }
    };
    let agent_id = Uuid::parse_str(session_id).map_err(|error| RunError::Spawn {
        message: error.to_string(),
    })?;
    let submit = client.acp_submit_prompt(session_id, &config.prompt);
    let receipt = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(RunError::Cancelled),
        _ = &mut deadline => Err(RunError::Cancelled),
        result = submit => result.map_err(|error| RunError::Send { message: error.to_string() }),
    };
    let turn = match receipt {
        Ok((id, false)) => id,
        Ok((_, true)) => {
            let _ = client.acp_stop_session(session_id).await;
            return Err(RunError::Send {
                message: "ACP session was already running a turn".into(),
            });
        }
        Err(error) => {
            let _ = client.acp_stop_session(session_id).await;
            return Err(error);
        }
    };
    let turn_id = Uuid::parse_str(&turn).map_err(|error| RunError::Send {
        message: error.to_string(),
    })?;
    processor.process(&RunEvent::RunStarted(RunStartedEvent {
        run_id: config.run_id,
        agent_id,
        model: model.clone(),
    }));
    processor.process(&RunEvent::TurnStarted(TurnStartedEvent { turn_id }));

    let mut completed_tools = HashSet::new();
    let outcome = tokio::select! {
        biased;
        _ = cancel.cancelled() => Ok(RunStatus::Cancelled),
        _ = &mut deadline => Ok(RunStatus::Cancelled),
        outcome = wait_for_turn(&client, session_id, &turn, processor, &mut completed_tools) => outcome,
    };
    if !matches!(outcome, Ok(RunStatus::Completed)) {
        let _ = client.acp_cancel_turn(session_id).await;
    }
    let _ = client.acp_stop_session(session_id).await;

    let status = match outcome {
        Ok(status) => status,
        Err(message) => {
            processor.process(&RunEvent::TurnFailed(TurnFailedEvent {
                turn_id,
                message,
                telemetry: Telemetry::default(),
            }));
            RunStatus::Failed
        }
    };
    if status == RunStatus::Completed {
        processor.process(&RunEvent::TurnCompleted(TurnCompletedEvent {
            turn_id,
            usage: Usage::default(),
            telemetry: Telemetry::default(),
        }));
    }
    let wall_time_secs = started.elapsed().as_secs_f64();
    let tool_calls = completed_tools.len() as u64;
    processor.process(&RunEvent::RunEnded(RunEndedEvent {
        run_id: config.run_id,
        status,
        wall_time_secs,
        usage: None,
        turns: 1,
        tool_calls,
        telemetry: Telemetry::default(),
    }));
    processor.finish();
    Ok((
        RunSummary {
            run_id: config.run_id,
            outcome: status.into(),
            agent_path: format!("/acp/{session_id}"),
            last_message: processor.last_message().map(str::to_string),
            wall_time_secs,
            usage: None,
            turns: 1,
            tool_calls,
            telemetry: Telemetry::default(),
        },
        model,
    ))
}

fn gateway_error(error: gateway::ClientError) -> RunError {
    RunError::Gateway(error.to_string())
}

async fn configure_model(
    client: &GatewayClient,
    session_id: &str,
    selection: Option<&str>,
) -> Result<Option<String>, RunError> {
    let detail = client
        .acp_start_session(session_id)
        .await
        .map_err(gateway_error)?;
    let selector = detail
        .config_options
        .iter()
        .find(|option| option.category.as_deref() == Some("model") || option.id == "model");
    if let Some(selection) = selection {
        if let Some(option) = selector {
            client
                .acp_set_config_option(
                    session_id,
                    &acp::SetConfigOptionRequest {
                        config_id: option.id.clone(),
                        value: selection.into(),
                    },
                )
                .await
                .map_err(gateway_error)?;
        } else {
            client
                .acp_set_model(
                    session_id,
                    &acp::SetModelRequest {
                        model_id: selection.into(),
                    },
                )
                .await
                .map_err(gateway_error)?;
        }
        return Ok(Some(selection.to_string()));
    }
    Ok(selector
        .map(|option| option.current_value.clone())
        .or_else(|| detail.models.map(|state| state.current_model_id)))
}

async fn wait_for_turn<P: OutputProcessor>(
    client: &GatewayClient,
    session_id: &str,
    turn: &str,
    processor: &mut P,
    completed_tools: &mut HashSet<String>,
) -> Result<RunStatus, String> {
    let mut seq = 0;
    let mut started_tools = HashSet::new();
    loop {
        let detail = client
            .acp_session(session_id)
            .await
            .map_err(|error| error.to_string())?;
        for event in detail
            .events
            .iter()
            .filter(|event| event.turn_id.as_deref() == Some(turn))
        {
            if event.seq <= seq {
                continue;
            }
            seq = event.seq;
            match event.kind.as_str() {
                "assistant_message" | "thought" => {
                    if let Some(text) = event.payload["text"].as_str() {
                        let details = if event.kind == "assistant_message" {
                            RunItemDetails::AgentMessage(AgentMessageItem { text: text.into() })
                        } else {
                            RunItemDetails::Reasoning(ReasoningItem { text: text.into() })
                        };
                        processor.process(&RunEvent::ItemCompleted(ItemEvent {
                            item: RunItem {
                                id: event.seq.to_string(),
                                details,
                            },
                        }));
                    }
                }
                "tool_call" => {
                    let payload = &event.payload;
                    let Some(id) = payload["toolCallId"]
                        .as_str()
                        .or_else(|| payload["tool_call_id"].as_str())
                    else {
                        continue;
                    };
                    let tool = || ToolCallItem {
                        tool: payload["title"].as_str().unwrap_or(id).into(),
                        input: payload["rawInput"].clone(),
                        result: None,
                        ok: None,
                    };
                    let item = |details| ItemEvent {
                        item: RunItem {
                            id: id.into(),
                            details: RunItemDetails::ToolCall(details),
                        },
                    };
                    if started_tools.insert(id.to_string()) {
                        processor.process(&RunEvent::ItemStarted(item(tool())));
                    }
                    let status = payload["status"].as_str();
                    if matches!(status, Some("completed" | "failed"))
                        && completed_tools.insert(id.to_string())
                    {
                        let mut detail = tool();
                        detail.result = payload.get("rawOutput").map(|value| {
                            value
                                .as_str()
                                .map(str::to_string)
                                .unwrap_or_else(|| value.to_string())
                        });
                        detail.ok = Some(status == Some("completed"));
                        processor.process(&RunEvent::ItemCompleted(item(detail)));
                    }
                }
                "turn_end" => {
                    return match event.payload["stop_reason"].as_str() {
                        Some("cancelled") => Ok(RunStatus::Cancelled),
                        Some("end_turn" | "stop_sequence") => Ok(RunStatus::Completed),
                        reason => Err(format!(
                            "ACP turn ended with {}",
                            reason.unwrap_or("an unknown reason")
                        )),
                    };
                }
                "error" => {
                    return Err(event.payload["message"]
                        .as_str()
                        .unwrap_or("ACP turn failed")
                        .into());
                }
                _ => {}
            }
        }
        if processor.is_broken() {
            return Ok(RunStatus::Cancelled);
        }
        if detail
            .pending_permissions
            .iter()
            .any(|permission| permission.turn_id.as_deref() == Some(turn))
        {
            return Err("ACP requested interactive approval. Run the task in the Autonomics interface to review approval requests.".into());
        }
        if !detail.summary.live || detail.summary.status == acp::SessionStatus::Error {
            return Err(detail
                .summary
                .last_error
                .unwrap_or_else(|| "ACP session stopped before completing the turn".into()));
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
}

async fn connect_or_hint() -> Result<gateway::GatewayClient, RunError> {
    match gateway::manager::probe().await {
        Ok(Some(_)) => {}
        Ok(None) => {
            return Err(RunError::Gateway(
                "the gateway daemon is not running — start it with `autonomics serve` \
                 before running headless prompts"
                    .into(),
            ));
        }
        Err(e) => {
            return Err(RunError::Gateway(format!(
                "cannot reach the gateway daemon: {e} (check `autonomics serve status`)"
            )));
        }
    }
    let token = gateway::manager::read_token();
    let addr = gateway::daemon::env_addr();
    gateway::GatewayClient::new(&addr, token.as_deref())
        .map_err(|e| RunError::Gateway(e.to_string()))
}

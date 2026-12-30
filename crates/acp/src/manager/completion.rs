//! Private ACP processes for text generation and isolated Goal audit forks.
//! Only the audit path records a transcript. None register gateway MCP.
use super::*;
use crate::CompletionResponse;

const ANSWER_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_PROMPT_BYTES: usize = 512 * 1024;
const MAX_ANSWER_BYTES: usize = 128 * 1024;

enum TextSession<'a> {
    Fresh,
    Isolated,
    NativeAudit(&'a StoredSessionRow),
}

impl AcpManager {
    /// Never silently route a prompt to another provider if a specific ID is stale.
    pub async fn complete(
        &self,
        harness_id: Option<&str>,
        prompt: &str,
    ) -> Result<CompletionResponse> {
        if prompt.trim().is_empty() || prompt.len() > MAX_PROMPT_BYTES {
            return Err(AcpError::InvalidConfig(
                "prompt must be nonblank and at most 512 KiB".into(),
            ));
        }
        let harness = match harness_id {
            Some(id) => self.get_harness(id).await?,
            None => {
                let mut enabled = self
                    .list_harnesses()
                    .await?
                    .into_iter()
                    .filter(|h| h.enabled);
                match (enabled.next(), enabled.next()) {
                    (Some(h), None) => h,
                    _ => {
                        return Err(AcpError::InvalidConfig(
                            "specify harness_id or configure a default ACP harness".into(),
                        ));
                    }
                }
            }
        };
        if !harness.enabled {
            return Err(AcpError::InvalidConfig(
                "selected harness is disabled".into(),
            ));
        }
        let prompt = format!(
            "Respond with text only, using only the supplied input. Do not call tools, run commands, or read or modify files.\n\n{prompt}"
        );
        // Include runner preparation, authentication and teardown in the deadline.
        tokio::time::timeout(
            Duration::from_secs(150),
            self.run_text_turn(&harness, &prompt, |_| {}),
        )
        .await
        .map_err(|_| AcpError::Timeout("ACP completion timed out".into()))?
    }

    /// Planning and evaluation are automatic, so require OS-enforced write
    /// isolation in addition to the existing tool-free ACP client.
    pub async fn complete_isolated(
        &self,
        harness_id: &str,
        prompt: &str,
    ) -> Result<CompletionResponse> {
        let harness = self.get_harness(harness_id).await?;
        if !harness.enabled || prompt.len() > MAX_PROMPT_BYTES || prompt.trim().is_empty() {
            return Err(AcpError::InvalidConfig(
                "invalid isolated task request".into(),
            ));
        }
        tokio::time::timeout(
            Duration::from_secs(150),
            self.text_process(&harness, prompt, |_| {}, TextSession::Isolated),
        )
        .await
        .map_err(|_| AcpError::Timeout("isolated completion timed out".into()))?
    }

    pub(super) async fn run_text_turn(
        &self,
        harness: &HarnessConfig,
        prompt: &str,
        on_chunk: impl FnMut(String) + Send,
    ) -> Result<CompletionResponse> {
        self.text_process(harness, prompt, on_chunk, TextSession::Fresh)
            .await
    }

    /// Fork exactly the completed executor turn. Run the review in a separate
    /// sandbox and publish it already archived, without starting a live chat.
    pub async fn audit_goal_fork(
        self: &Arc<Self>,
        session: &str,
        turn: uuid::Uuid,
        harness_id: &str,
        prompt: &str,
    ) -> Result<(String, CompletionResponse)> {
        let source = self
            .storage
            .get_session(session)
            .await?
            .ok_or_else(|| AcpError::NotFound(session.into()))?;
        if source.harness_id != harness_id
            || source.archived
            || source.citation_verification
            || source.experience_distillation
            || source.created_by_agent.as_deref() == Some("goal-audit")
        {
            return Err(AcpError::Conflict("goal audit source changed".into()));
        }
        let harness = self.get_harness(harness_id).await?;
        if !harness.enabled || prompt.trim().is_empty() || prompt.len() > MAX_PROMPT_BYTES {
            return Err(AcpError::InvalidConfig("invalid goal audit request".into()));
        }
        let req = ForkSessionRequest {
            through_turn_id: Some(turn.to_string()),
            title: Some(format!("[Goal audit] {}", source.title)),
            ..Default::default()
        };
        let (mut fork, mut events) = self.prepare_fork(source, req, None).await?;
        let boundary = fork
            .forked_from_event_seq
            .ok_or_else(|| AcpError::Protocol("missing audit boundary".into()))?;
        let portable;
        let (wire, mode) = if fork.fork_kind == Some(SessionForkKind::Native) {
            (prompt, TextSession::NativeAudit(&fork))
        } else {
            let history = build_portable_fork_context(&events, boundary)
                .ok_or_else(|| AcpError::Conflict("missing audit history".into()))?;
            portable = format!("{history}\n\n{prompt}");
            (portable.as_str(), TextSession::Isolated)
        };
        let response = tokio::time::timeout(
            Duration::from_secs(150),
            self.text_process(&harness, wire, |_| {}, mode),
        )
        .await
        .map_err(|_| AcpError::Timeout("goal audit timed out".into()))??;

        fork.archived = true;
        fork.distillation_opt_out = true;
        fork.created_by_agent = Some("goal-audit".into());
        fork.permission_mode = PermissionMode::Ask;
        fork.attach_mcp = false;
        fork.mcp_resume_cursor = None;
        fork.skill_guidance = false;
        fork.standing_instructions = None;
        fork.updated_at = now_ms();
        let audit_turn = uuid::Uuid::new_v4().to_string();
        for (kind, payload) in [
            ("user_prompt", json!({"text":prompt,"skip_task":true})),
            ("assistant_message", json!({"text":response.text})),
            ("turn_end", json!({"stop_reason":response.stop_reason})),
        ] {
            events.push(crate::StoredSessionEvent {
                seq: events.last().map_or(boundary, |e| e.seq) + 1,
                session_id: fork.id.clone(),
                turn_id: Some(audit_turn.clone()),
                kind: kind.into(),
                payload,
                created_at: if kind == "user_prompt" {
                    fork.created_at
                } else {
                    fork.updated_at
                },
            });
        }
        self.storage
            .insert_session_with_events(&fork, &events)
            .await?;
        let id = fork.id.clone();
        let session = self.build_summary(fork, None).await;
        self.emit(AcpGatewayEvent::SessionCreated { session });
        Ok((id, response))
    }

    async fn text_process(
        &self,
        harness: &HarnessConfig,
        prompt: &str,
        mut on_chunk: impl FnMut(String) + Send,
        mode: TextSession<'_>,
    ) -> Result<CompletionResponse> {
        let prompt = escape_context_commands(harness.preset.as_deref(), prompt);

        let cwd = tempfile::tempdir().map_err(|err| AcpError::Process(err.to_string()))?;
        let mut input = harness_to_input(harness);
        self.runners.ensure(&input).await?;
        self.runners.prepare(&mut input)?;
        if !matches!(mode, TextSession::Fresh) {
            isolate_task_process(&mut input, cwd.path())?;
        }
        let (process, channels) = AcpProcess::spawn(&input, cwd.path(), None)?;
        let AcpProcessChannels {
            mut notifications,
            mut requests,
        } = channels;
        let reject_requests = async {
            while let Some(req) = requests.recv().await {
                if req.method == "session/request_permission" {
                    let _ = process.rpc.respond_ok(
                        req.rpc_id,
                        format_permission_result(&PermissionDecision::Cancelled),
                    );
                } else {
                    let _ = process.rpc.respond_error(
                        req.rpc_id,
                        -32601,
                        "Text completions do not support client tools",
                    );
                }
            }
            std::future::pending::<()>().await;
        };

        let mut external_id = None;
        let mut supports_close = false;
        let answer = async {
            let fork = match mode {
                TextSession::NativeAudit(fork) => Some(fork),
                _ => None,
            };
            let (id, close) = open_text_session(&process, harness, cwd.path(), fork).await?;
            // session/load may replay the entire executor transcript.
            if fork.is_some() {
                while notifications.try_recv().is_ok() {}
            }
            supports_close = close;
            let id = external_id.insert(id);
            let call = process.rpc.call(
                "session/prompt",
                json!({ "sessionId": id, "prompt": [{ "type": "text", "text": prompt }] }),
                Some(ANSWER_TIMEOUT),
            );
            tokio::pin!(call);
            let mut text = String::new();
            let mut notifications_open = true;
            let result = loop {
                tokio::select! {
                    result = &mut call => break result?,
                    notification = notifications.recv(), if notifications_open => {
                        if let Some(notification) = notification {
                            append_text_chunk(&mut text, id, notification, &mut on_chunk)?;
                        } else {
                            notifications_open = false;
                        }
                    }
                }
            };
            // The stdout reader queues notifications before delivering the RPC reply.
            // Drain any that arrived between the last channel poll and the reply.
            for _ in 0..notifications.len() {
                if let Ok(notification) = notifications.try_recv() {
                    append_text_chunk(&mut text, id, notification, &mut on_chunk)?;
                }
            }
            let Some(reason @ ("end_turn" | "max_tokens")) = result["stopReason"].as_str() else {
                return Err(AcpError::Protocol(
                    "harness did not finish the text completion".into(),
                ));
            };
            if text.trim().is_empty() {
                return Err(AcpError::Protocol(
                    "harness returned an empty completion".into(),
                ));
            }
            Ok(CompletionResponse {
                harness_id: harness.id.clone(),
                text,
                stop_reason: reason.to_owned(),
            })
        };
        let result = tokio::select! {
            result = tokio::time::timeout(INIT_TIMEOUT + 3 * SETUP_TIMEOUT + CONTROL_TIMEOUT + ANSWER_TIMEOUT, answer) => {
                result.unwrap_or_else(|_| Err(AcpError::Timeout("text completion timed out".into())))
            }
            () = reject_requests => unreachable!(),
        };
        process
            .shutdown(external_id.as_deref(), supports_close)
            .await;
        result
    }
}

fn isolate_task_process(input: &mut HarnessInput, scratch: &std::path::Path) -> Result<()> {
    // Read-only host view, private PID namespace and a single writable scratch
    // directory. Never fall back to the unsandboxed process on setup failure.
    let wrapper = "/usr/bin/bwrap";
    if !cfg!(target_os = "linux") || !std::path::Path::new(wrapper).is_file() {
        return Err(AcpError::InvalidConfig(
            "isolated task completion requires Linux bubblewrap".into(),
        ));
    }
    let dirs = crate::presets::extra_install_dirs_for_preset(input.preset.as_deref());
    let command = crate::presets::resolve_executable_in_dirs(&input.command, &dirs)
        .unwrap_or_else(|| crate::presets::expand_tilde(&input.command));
    let dir = scratch
        .to_str()
        .ok_or_else(|| AcpError::Process("invalid temporary path".into()))?;
    let mut args: Vec<String> = [
        "--die-with-parent",
        "--unshare-pid",
        "--new-session",
        "--ro-bind",
        "/",
        "/",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--bind",
        dir,
        dir,
        "--setenv",
        "TMPDIR",
        dir,
        "--setenv",
        "XDG_CACHE_HOME",
        dir,
        "--chdir",
        dir,
        "--",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    args.push(command.to_string_lossy().into_owned());
    args.append(&mut input.args);
    input.command = wrapper.into();
    input.args = args;
    Ok(())
}

fn append_text_chunk(
    text: &mut String,
    id: &str,
    notification: InboundNotification,
    on_chunk: &mut impl FnMut(String),
) -> Result<()> {
    if notification.method != "session/update"
        || notification.params["sessionId"].as_str() != Some(id)
    {
        return Ok(());
    }
    match parse_session_update(&notification.params["update"]) {
        ParsedSessionUpdate::AgentMessageChunk(chunk) => {
            if text.len() + chunk.len() > MAX_ANSWER_BYTES {
                return Err(AcpError::Protocol("completion is too large".into()));
            }
            text.push_str(&chunk);
            if !chunk.is_empty() {
                on_chunk(chunk);
            }
        }
        ParsedSessionUpdate::ToolCall(_) | ParsedSessionUpdate::ToolCallUpdate(_) => {
            return Err(AcpError::Protocol(
                "harness attempted to use a tool for a text completion".into(),
            ));
        }
        _ => {}
    }
    Ok(())
}

async fn open_text_session(
    process: &AcpProcess,
    harness: &HarnessConfig,
    cwd: &Path,
    fork: Option<&StoredSessionRow>,
) -> Result<(String, bool)> {
    let init = process
        .rpc
        .call("initialize", build_initialize_params(), Some(INIT_TIMEOUT))
        .await?;
    let init = parse_initialize_result(&init)
        .filter(|init| init.protocol_version == 1)
        .ok_or_else(|| AcpError::Protocol("harness did not negotiate ACP v1".into()))?;
    let configured_auth = harness.auth_method.as_ref().filter(|method| {
        init.auth_methods.is_empty() || init.auth_methods.iter().any(|entry| &entry.id == *method)
    });
    if let Some(method) = configured_auth {
        process
            .rpc
            .call(
                "authenticate",
                json!({ "methodId": method }),
                Some(SETUP_TIMEOUT),
            )
            .await?;
    }

    let (method, params) = if let Some(fork) = fork {
        let method = if init.capabilities.resume_session {
            "session/resume"
        } else if init.capabilities.load_session {
            "session/load"
        } else {
            return Err(AcpError::Protocol(
                "cannot load the native audit fork".into(),
            ));
        };
        (
            method,
            json!({"sessionId":fork.external_session_id,"cwd":fork.cwd,"mcpServers":[]}),
        )
    } else {
        ("session/new", json!({ "cwd": cwd, "mcpServers": [] }))
    };
    let setup = match process
        .rpc
        .call(method, params.clone(), Some(SETUP_TIMEOUT))
        .await
    {
        Err(err) if configured_auth.is_none() && is_auth_required_error(&err) => {
            let auth_method = harness
                .auth_method
                .clone()
                .or_else(|| {
                    default_auth_method_for(
                        harness.preset.as_deref(),
                        &init.auth_methods,
                        &harness.env,
                    )
                })
                .ok_or(err)?;
            process
                .rpc
                .call(
                    "authenticate",
                    json!({ "methodId": auth_method }),
                    Some(SETUP_TIMEOUT),
                )
                .await?;
            process
                .rpc
                .call(method, params, Some(SETUP_TIMEOUT))
                .await?
        }
        result => result?,
    };
    let setup = parse_session_setup(&setup);
    let id = setup
        .session_id
        .or_else(|| fork.and_then(|f| f.external_session_id.clone()))
        .ok_or_else(|| {
            AcpError::Protocol("harness returned no sessionId for the text completion".into())
        })?;
    if fork.is_some_and(|f| f.external_session_id.as_ref() != Some(&id)) {
        return Err(AcpError::Protocol("audit fork session changed".into()));
    }
    let permission_write = resolve_permission_wire_write(
        harness.preset.as_deref(),
        PermissionMode::Ask,
        &setup.config_options,
        setup.modes.as_ref(),
    );
    let update = match permission_write {
        Some(PermissionWireWrite::ConfigOption { config_id, value }) => Some((
            "session/set_config_option",
            json!({ "sessionId": id, "configId": config_id, "value": value }),
        )),
        Some(PermissionWireWrite::Mode { mode_id }) => Some((
            "session/set_mode",
            json!({ "sessionId": id, "modeId": mode_id }),
        )),
        None => None,
    };
    if let Some((method, params)) = update {
        process
            .rpc
            .call(method, params, Some(CONTROL_TIMEOUT))
            .await?;
    }
    Ok((id, init.capabilities.close_session))
}

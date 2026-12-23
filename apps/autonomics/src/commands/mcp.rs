//! Implementation of `autonomics mcp connect` and `autonomics mcp stdio-bridge`.
//!
//! Dispatched before frontend logging so stdout remains 100% pure newline-
//! delimited JSON-RPC MCP traffic; diagnostics go strictly to stderr.

use std::collections::BTreeMap;
use std::process::Stdio;

use acp::mcp::antigravity::decode_stdio_target_env;
use acp::mcp::delivery::DIRECT_MCP_AGENT_ENV;
use acp::mcp::file_entry::MCP_STDIO_TARGET_ENV;
use acp::mcp::normalize::normalize_tools_list_result;
use acp::mcp::types::{
    McpHostList, McpProbeReport, McpSecretRow, McpServerDetails, McpServerInput, McpServerView,
    McpTransport,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::cli::{
    McpAction, McpAddArgs, McpArgs, McpConnectArgs, McpImportPasteArgs, McpListArgs,
    McpServerTargetArgs, McpStdioBridgeArgs,
};

#[derive(Debug, Deserialize)]
struct StdioTarget {
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum ConnectResponse {
    Off,
    Url {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
    Command {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
    },
}

/// Entrypoint called directly from `main()` before logging initialization.
pub fn run_mcp(args: McpArgs) -> color_eyre::Result<()> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let code = runtime.block_on(async move {
        match args.action {
            McpAction::List(list) => run_list(list).await,
            McpAction::Add(add) => run_add(add).await,
            McpAction::ImportPaste(paste) => run_import_paste(paste).await,
            McpAction::Probe(target) => run_probe(target).await,
            McpAction::Remove(target) => run_remove(target).await,
            McpAction::StdioBridge(bridge) => run_stdio_bridge(bridge).await,
            McpAction::Connect(connect) => run_connect(connect).await,
        }
    });
    if code != 0 {
        std::process::exit(code);
    }
    Ok(())
}

/// Resolve the local Autonomics gateway base URL, preferring `AUTONOMICS_API_BASE_URL`
/// (auto-injected into ACP sessions), then `AUTONOMICS_HTTP_API_ADDR`, then
/// `<state_dir>/gateway.addr`, and finally `gateway::daemon::env_addr()`.
pub(crate) fn resolve_gateway_base_url() -> String {
    let normalize_origin = |raw: &str| -> String {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            trimmed.to_string()
        } else {
            let host_port = trimmed
                .strip_prefix("0.0.0.0:")
                .map(|port| format!("127.0.0.1:{port}"))
                .unwrap_or_else(|| trimmed.to_string());
            format!("http://{host_port}")
        }
    };
    if let Ok(base) = std::env::var("AUTONOMICS_API_BASE_URL")
        && !base.trim().is_empty()
    {
        return normalize_origin(&base);
    }
    if let Ok(addr) = std::env::var("AUTONOMICS_HTTP_API_ADDR")
        && !addr.trim().is_empty()
    {
        return normalize_origin(&addr);
    }
    let addr_file = autonomics_config::state_dir().join("gateway.addr");
    if let Ok(raw) = std::fs::read_to_string(&addr_file)
        && !raw.trim().is_empty()
    {
        return normalize_origin(&raw);
    }
    normalize_origin(&gateway::daemon::env_addr())
}

fn build_daemon_client() -> Result<(reqwest::Client, String, Option<String>), String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|err| format!("http client error: {err}"))?;
    let base = resolve_gateway_base_url();
    let token = gateway::manager::read_token();
    Ok((client, base, token))
}

fn with_auth(req: reqwest::RequestBuilder, token: Option<&str>) -> reqwest::RequestBuilder {
    match token {
        Some(tok) if !tok.is_empty() => req.bearer_auth(tok),
        _ => req,
    }
}

async fn fetch_host_list(
    client: &reqwest::Client,
    base: &str,
    token: Option<&str>,
) -> Result<McpHostList, String> {
    let url = format!("{base}/api/v1/acp/mcp/servers");
    let resp = with_auth(client.get(&url), token)
        .send()
        .await
        .map_err(|err| format!("Autonomics daemon unreachable at {base}: {err}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("daemon returned {status}: {}", body.trim()));
    }
    resp.json::<McpHostList>()
        .await
        .map_err(|err| format!("invalid daemon response: {err}"))
}

async fn resolve_server_target(
    client: &reqwest::Client,
    base: &str,
    token: Option<&str>,
    target: &str,
) -> Result<McpServerView, String> {
    let key = target.trim();
    let list = fetch_host_list(client, base, token).await?;
    list.servers
        .into_iter()
        .find(|server| server.id == key || server.name == key)
        .ok_or_else(|| format!("no host-managed MCP server matches `{key}`"))
}

fn parse_header_pair(raw: &str) -> Result<McpSecretRow, String> {
    let Some((key, value)) = raw.split_once(':') else {
        return Err(format!(
            "invalid --header `{raw}`: expected `Header-Name: value`"
        ));
    };
    let key = key.trim();
    let value = value.trim();
    if key.is_empty() || value.is_empty() {
        return Err(format!(
            "invalid --header `{raw}`: header name and value must not be empty"
        ));
    }
    Ok(McpSecretRow {
        key: key.to_string(),
        value: Some(value.to_string()),
        keep: None,
    })
}

fn parse_header_from_env(raw: &str) -> Result<McpSecretRow, String> {
    let Some((header_name, env_var)) = raw.split_once('=') else {
        return Err(format!(
            "invalid --header-from-env `{raw}`: expected `Header-Name=ENV_VAR`"
        ));
    };
    let header_name = header_name.trim();
    let env_var = env_var.trim();
    if header_name.is_empty() || env_var.is_empty() {
        return Err(format!(
            "invalid --header-from-env `{raw}`: header name and env var must not be empty"
        ));
    }
    let value = std::env::var(env_var).map_err(|_| {
        format!("environment variable `{env_var}` is not set for header `{header_name}`")
    })?;
    Ok(McpSecretRow {
        key: header_name.to_string(),
        value: Some(value),
        keep: None,
    })
}

fn parse_env_pair(raw: &str) -> Result<McpSecretRow, String> {
    let Some((key, value)) = raw.split_once('=') else {
        return Err(format!("invalid --env `{raw}`: expected `KEY=VALUE`"));
    };
    let key = key.trim();
    if key.is_empty() || value.is_empty() {
        return Err(format!(
            "invalid --env `{raw}`: key and value must not be empty"
        ));
    }
    Ok(McpSecretRow {
        key: key.to_string(),
        value: Some(value.to_string()),
        keep: None,
    })
}

fn parse_env_from_env(raw: &str) -> Result<McpSecretRow, String> {
    let (target_key, source_var) = match raw.split_once('=') {
        Some((k, src)) => (k.trim(), src.trim()),
        None => (raw.trim(), raw.trim()),
    };
    if target_key.is_empty() || source_var.is_empty() {
        return Err(format!(
            "invalid --env-from-env `{raw}`: expected `KEY` or `KEY=SOURCE_VAR`"
        ));
    }
    let value = std::env::var(source_var).map_err(|_| {
        format!("environment variable `{source_var}` is not set for `{target_key}`")
    })?;
    Ok(McpSecretRow {
        key: target_key.to_string(),
        value: Some(value),
        keep: None,
    })
}

fn build_add_server_input(args: &McpAddArgs) -> Result<McpServerInput, String> {
    let name = args.name.trim().to_string();
    if let Some(url) = &args.url {
        if !args.trailing_command.is_empty()
            || !args.args.is_empty()
            || !args.env.is_empty()
            || !args.env_from_env.is_empty()
        {
            return Err("command/args/env flags cannot be combined with --url".into());
        }
        let mut headers = Vec::new();
        for item in &args.headers {
            headers.push(parse_header_pair(item)?);
        }
        for item in &args.headers_from_env {
            headers.push(parse_header_from_env(item)?);
        }
        return Ok(McpServerInput::Http {
            name,
            url: url.trim().to_string(),
            headers,
        });
    }

    if !args.headers.is_empty() || !args.headers_from_env.is_empty() {
        return Err("--header/--header-from-env can only be used with --url".into());
    }

    let (command, cmd_args) = if let Some(cmd) = &args.command {
        let mut combined = args.args.clone();
        combined.extend(args.trailing_command.iter().cloned());
        (cmd.trim().to_string(), combined)
    } else if let Some((first, rest)) = args.trailing_command.split_first() {
        let mut combined = args.args.clone();
        combined.extend(rest.iter().cloned());
        (first.trim().to_string(), combined)
    } else {
        return Err("specify either --url <URL>, --command <CMD>, or `-- <CMD> [ARGS...]`".into());
    };

    let mut env = Vec::new();
    for item in &args.env {
        env.push(parse_env_pair(item)?);
    }
    for item in &args.env_from_env {
        env.push(parse_env_from_env(item)?);
    }

    Ok(McpServerInput::Command {
        name,
        command,
        args: cmd_args,
        env,
    })
}

async fn run_list(args: McpListArgs) -> i32 {
    let (client, base, token) = match build_daemon_client() {
        Ok(tuple) => tuple,
        Err(err) => {
            eprintln!("autonomics mcp list: {err}");
            return 1;
        }
    };
    let list = match fetch_host_list(&client, &base, token.as_deref()).await {
        Ok(list) => list,
        Err(err) => {
            eprintln!("autonomics mcp list: {err}");
            return 1;
        }
    };
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&list).unwrap_or_else(|_| "{}".into())
        );
        return 0;
    }
    if list.servers.is_empty() {
        println!("No host-managed MCP servers configured.");
        return 0;
    }
    for server in &list.servers {
        let state = if server.enabled {
            "enabled"
        } else {
            "disabled"
        };
        let shared = if server.shared_process {
            "shared"
        } else {
            "per-session"
        };
        let auth = server
            .sign_in
            .as_ref()
            .map(|s| format!("{:?}", s.state))
            .unwrap_or_else(|| "-".into());
        println!(
            "{}\t{}\t{}\t{}\t{}\t{}\t{}",
            server.id,
            server.name,
            server.transport.as_str(),
            state,
            shared,
            auth,
            server.detail
        );
    }
    0
}

async fn run_add(args: McpAddArgs) -> i32 {
    let input = match build_add_server_input(&args) {
        Ok(input) => input,
        Err(err) => {
            eprintln!("autonomics mcp add: {err}");
            return 2;
        }
    };
    let (client, base, token) = match build_daemon_client() {
        Ok(tuple) => tuple,
        Err(err) => {
            eprintln!("autonomics mcp add: {err}");
            return 1;
        }
    };

    let existing = if args.upsert {
        match fetch_host_list(&client, &base, token.as_deref()).await {
            Ok(list) => list
                .servers
                .into_iter()
                .find(|server| server.name == input.name()),
            Err(err) => {
                eprintln!("autonomics mcp add: {err}");
                return 1;
            }
        }
    } else {
        None
    };

    let (mut server, action) = if let Some(existing) = existing {
        let details_url = format!("{base}/api/v1/acp/mcp/servers/{}", existing.id);
        let details_resp = match with_auth(client.get(&details_url), token.as_deref())
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => match resp.json::<McpServerDetails>().await {
                Ok(d) => d,
                Err(err) => {
                    eprintln!("autonomics mcp add: invalid details response: {err}");
                    return 1;
                }
            },
            Ok(resp) => {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                eprintln!(
                    "autonomics mcp add: daemon returned {status}: {}",
                    body.trim()
                );
                return 1;
            }
            Err(err) => {
                eprintln!("autonomics mcp add: daemon unreachable: {err}");
                return 1;
            }
        };
        let put_resp = match with_auth(client.put(&details_url), token.as_deref())
            .json(&json!({ "version": details_resp.version, "input": input }))
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => match resp.json::<McpServerView>().await {
                Ok(view) => view,
                Err(err) => {
                    eprintln!("autonomics mcp add: invalid update response: {err}");
                    return 1;
                }
            },
            Ok(resp) => {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                eprintln!(
                    "autonomics mcp add: daemon returned {status}: {}",
                    body.trim()
                );
                return 1;
            }
            Err(err) => {
                eprintln!("autonomics mcp add: daemon unreachable: {err}");
                return 1;
            }
        };
        (put_resp, "updated")
    } else {
        let post_url = format!("{base}/api/v1/acp/mcp/servers");
        let resp = match with_auth(client.post(&post_url), token.as_deref())
            .json(&json!({ "servers": [input], "name_given": true }))
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => match resp.json::<Vec<McpServerView>>().await
            {
                Ok(mut views) => match views.pop() {
                    Some(view) => view,
                    None => {
                        eprintln!("autonomics mcp add: daemon created no server");
                        return 1;
                    }
                },
                Err(err) => {
                    eprintln!("autonomics mcp add: invalid add response: {err}");
                    return 1;
                }
            },
            Ok(resp) => {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                eprintln!(
                    "autonomics mcp add: daemon returned {status}: {}",
                    body.trim()
                );
                return 1;
            }
            Err(err) => {
                eprintln!("autonomics mcp add: daemon unreachable at {base}: {err}");
                return 1;
            }
        };
        (resp, "created")
    };

    if args.shared_process && server.transport == McpTransport::Stdio && !server.shared_process {
        let url = format!("{base}/api/v1/acp/mcp/servers/{}/shared-process", server.id);
        match with_auth(client.put(&url), token.as_deref())
            .json(&json!({ "enabled": true }))
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(updated) = resp.json::<McpServerView>().await {
                    server = updated;
                }
            }
            Ok(resp) => {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                eprintln!(
                    "autonomics mcp add: failed to enable shared-process ({status}): {}",
                    body.trim()
                );
                return 1;
            }
            Err(err) => {
                eprintln!("autonomics mcp add: failed to enable shared-process: {err}");
                return 1;
            }
        }
    }

    if args.disabled && server.enabled {
        let url = format!("{base}/api/v1/acp/mcp/servers/{}/enabled", server.id);
        match with_auth(client.put(&url), token.as_deref())
            .json(&json!({ "enabled": false }))
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(updated) = resp.json::<McpServerView>().await {
                    server = updated;
                }
            }
            Ok(resp) => {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                eprintln!(
                    "autonomics mcp add: failed to disable server ({status}): {}",
                    body.trim()
                );
                return 1;
            }
            Err(err) => {
                eprintln!("autonomics mcp add: failed to disable server: {err}");
                return 1;
            }
        }
    }

    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({ "action": action, "server": server }))
                .unwrap_or_else(|_| "{}".into())
        );
    } else {
        println!(
            "{action} MCP server `{}` (id: {}, transport: {}, detail: {})",
            server.name,
            server.id,
            server.transport.as_str(),
            server.detail
        );
        if let Some(sign_in) = &server.sign_in {
            println!("  sign-in status: {:?}", sign_in.state);
        }
    }
    0
}

async fn run_import_paste(args: McpImportPasteArgs) -> i32 {
    let text = if args.stdin {
        let mut buf = String::new();
        if let Err(err) = tokio::io::stdin().read_to_string(&mut buf).await {
            eprintln!("autonomics mcp import-paste: failed to read stdin: {err}");
            return 1;
        }
        buf
    } else {
        args.text.join(" ")
    };
    let text = text.trim();
    if text.is_empty() {
        eprintln!("autonomics mcp import-paste: provide configuration text or pass --stdin");
        return 2;
    }

    let (client, base, token) = match build_daemon_client() {
        Ok(tuple) => tuple,
        Err(err) => {
            eprintln!("autonomics mcp import-paste: {err}");
            return 1;
        }
    };
    let url = format!("{base}/api/v1/acp/mcp/servers/import-paste");
    let resp = match with_auth(client.post(&url), token.as_deref())
        .json(&json!({ "text": text, "name": args.name }))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.json::<Vec<McpServerView>>().await {
            Ok(views) => views,
            Err(err) => {
                eprintln!("autonomics mcp import-paste: invalid response: {err}");
                return 1;
            }
        },
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            eprintln!(
                "autonomics mcp import-paste: daemon returned {status}: {}",
                body.trim()
            );
            return 1;
        }
        Err(err) => {
            eprintln!("autonomics mcp import-paste: daemon unreachable at {base}: {err}");
            return 1;
        }
    };
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&resp).unwrap_or_else(|_| "[]".into())
        );
    } else {
        for server in &resp {
            println!(
                "imported MCP server `{}` (id: {}, transport: {}, detail: {})",
                server.name,
                server.id,
                server.transport.as_str(),
                server.detail
            );
        }
    }
    0
}

async fn run_probe(args: McpServerTargetArgs) -> i32 {
    let (client, base, token) = match build_daemon_client() {
        Ok(tuple) => tuple,
        Err(err) => {
            eprintln!("autonomics mcp probe: {err}");
            return 1;
        }
    };
    let target = match resolve_server_target(&client, &base, token.as_deref(), &args.server).await {
        Ok(server) => server,
        Err(err) => {
            eprintln!("autonomics mcp probe: {err}");
            return 1;
        }
    };
    let url = format!("{base}/api/v1/acp/mcp/servers/{}/probe", target.id);
    let report = match with_auth(client.post(&url), token.as_deref()).send().await {
        Ok(resp) if resp.status().is_success() => match resp.json::<McpProbeReport>().await {
            Ok(report) => report,
            Err(err) => {
                eprintln!("autonomics mcp probe: invalid response: {err}");
                return 1;
            }
        },
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            eprintln!(
                "autonomics mcp probe: daemon returned {status}: {}",
                body.trim()
            );
            return 1;
        }
        Err(err) => {
            eprintln!("autonomics mcp probe: daemon unreachable at {base}: {err}");
            return 1;
        }
    };
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "id": target.id,
                "name": target.name,
                "report": report,
            }))
            .unwrap_or_else(|_| "{}".into())
        );
    } else if report.ok {
        let count = report.tool_count.unwrap_or(report.tools.len() as u64);
        println!(
            "OK: `{}` ({} tools, {} ms)",
            target.name, count, report.latency_ms
        );
        if !report.tools.is_empty() {
            println!("  tools: {}", report.tools.join(", "));
        }
    } else {
        eprintln!(
            "FAILED: `{}` ({} ms): {}",
            target.name,
            report.latency_ms,
            report.error.as_deref().unwrap_or("unknown error")
        );
    }
    if report.ok { 0 } else { 1 }
}

async fn run_remove(args: McpServerTargetArgs) -> i32 {
    let (client, base, token) = match build_daemon_client() {
        Ok(tuple) => tuple,
        Err(err) => {
            eprintln!("autonomics mcp remove: {err}");
            return 1;
        }
    };
    let target = match resolve_server_target(&client, &base, token.as_deref(), &args.server).await {
        Ok(server) => server,
        Err(err) => {
            eprintln!("autonomics mcp remove: {err}");
            return 1;
        }
    };
    let url = format!("{base}/api/v1/acp/mcp/servers/{}", target.id);
    match with_auth(client.delete(&url), token.as_deref())
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "removed": true,
                        "id": target.id,
                        "name": target.name,
                    }))
                    .unwrap_or_else(|_| "{}".into())
                );
            } else {
                println!("removed MCP server `{}` (id: {})", target.name, target.id);
            }
            0
        }
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            eprintln!(
                "autonomics mcp remove: daemon returned {status}: {}",
                body.trim()
            );
            1
        }
        Err(err) => {
            eprintln!("autonomics mcp remove: daemon unreachable at {base}: {err}");
            1
        }
    }
}

async fn run_stdio_bridge(args: McpStdioBridgeArgs) -> i32 {
    let env_map: BTreeMap<String, String> = std::env::vars().collect();
    let target = if let Some(raw) = decode_stdio_target_env(&env_map) {
        match serde_json::from_str::<StdioTarget>(&raw) {
            Ok(t) if !t.command.is_empty() => t,
            _ => {
                eprintln!("autonomics mcp stdio-bridge: malformed {MCP_STDIO_TARGET_ENV} payload");
                return 1;
            }
        }
    } else {
        let mut iter = args.command.into_iter();
        let Some(command) = iter.next().filter(|s| !s.is_empty()) else {
            eprintln!("autonomics mcp stdio-bridge: missing target command");
            return 1;
        };
        StdioTarget {
            command,
            args: iter.collect(),
            env: BTreeMap::new(),
        }
    };
    run_command_bridge(&target.command, &target.args, &target.env, true).await
}

async fn run_connect(args: McpConnectArgs) -> i32 {
    // When running inside an Autonomics ACP session whose harness already
    // receives host MCP servers directly (Antigravity), this file-synced bridge
    // stands down as a quiet empty MCP server to avoid duplicating tools.
    if std::env::var(DIRECT_MCP_AGENT_ENV)
        .ok()
        .is_some_and(|direct| direct.eq_ignore_ascii_case(&args.agent))
    {
        return run_empty_mcp_server().await;
    }

    let base = resolve_gateway_base_url();
    let token = gateway::manager::read_token();
    let workspace_key = args.workspace.or_else(|| {
        std::env::current_dir()
            .ok()
            .map(|p| p.display().to_string())
    });

    let url = format!("{base}/api/v1/acp/mcp/servers/{}/connect", args.server_id);

    let client = match reqwest::Client::builder().no_proxy().build() {
        Ok(c) => c,
        Err(err) => {
            eprintln!("autonomics mcp connect: http client error: {err}");
            return 1;
        }
    };
    let mut req = client.post(&url).json(&json!({
        "agent": args.agent,
        "workspace_key": workspace_key,
    }));
    if let Some(tok) = token {
        req = req.bearer_auth(tok);
    }

    let connection = match req.send().await {
        Ok(resp) if resp.status().is_success() => match resp.json::<ConnectResponse>().await {
            Ok(c) => c,
            Err(err) => {
                eprintln!("autonomics mcp connect: invalid daemon response: {err}");
                return 1;
            }
        },
        Ok(resp) => {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            eprintln!("autonomics mcp connect: daemon returned {status}: {text}");
            return 1;
        }
        Err(err) => {
            eprintln!("autonomics mcp connect: Autonomics ARE daemon is not reachable: {err}");
            return 1;
        }
    };

    let normalize = args.agent.eq_ignore_ascii_case("antigravity");
    match connection {
        ConnectResponse::Off => run_empty_mcp_server().await,
        ConnectResponse::Command { command, args, env } => {
            run_command_bridge(&command, &args, &env, normalize).await
        }
        ConnectResponse::Url { url, headers } => run_http_bridge(&url, &headers, normalize).await,
    }
}

/// Serve a minimal compliant MCP stdio server advertising zero tools.
async fn run_empty_mcp_server() -> i32 {
    let mut reader = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    while let Ok(Some(line)) = reader.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(id) = msg.get("id").cloned() else {
            continue;
        };
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let reply = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": acp::mcp::oauth::PROTOCOL_VERSION,
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "autonomics-mcp-bridge", "version": env!("CARGO_PKG_VERSION") }
                }
            }),
            "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
            "tools/list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": [] } }),
            "resources/list" => {
                json!({ "jsonrpc": "2.0", "id": id, "result": { "resources": [] } })
            }
            "prompts/list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "prompts": [] } }),
            _ => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": "Server is inactive for this session." }
            }),
        };
        if write_json_line(&mut stdout, &reply).await.is_err() {
            break;
        }
    }
    0
}

/// Spawn a stdio MCP child process and relay newline-delimited JSON-RPC,
/// optionally normalizing `tools/list` responses for Antigravity.
async fn run_command_bridge(
    command: &str,
    args: &[String],
    extra_env: &BTreeMap<String, String>,
    normalize: bool,
) -> i32 {
    let mut cmd = Command::new(command);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    // Strip bridge target env vars so the child never sees them.
    for (k, _) in std::env::vars() {
        if k == MCP_STDIO_TARGET_ENV || k.starts_with(&format!("{MCP_STDIO_TARGET_ENV}_")) {
            cmd.env_remove(&k);
        }
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            eprintln!("autonomics mcp bridge: failed to spawn `{command}`: {err}");
            return 1;
        }
    };
    let mut child_stdin = child.stdin.take().expect("piped stdin");
    let child_stdout = child.stdout.take().expect("piped stdout");

    let stdin_task = tokio::spawn(async move {
        let mut reader = BufReader::new(tokio::io::stdin()).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            if child_stdin.write_all(line.as_bytes()).await.is_err()
                || child_stdin.write_all(b"\n").await.is_err()
                || child_stdin.flush().await.is_err()
            {
                break;
            }
        }
        drop(child_stdin);
    });

    let stdout_task = tokio::spawn(async move {
        let mut reader = BufReader::new(child_stdout).lines();
        let mut stdout = tokio::io::stdout();
        while let Ok(Some(line)) = reader.next_line().await {
            let out_line = if normalize {
                maybe_normalize_line(&line)
            } else {
                line
            };
            if stdout.write_all(out_line.as_bytes()).await.is_err()
                || stdout.write_all(b"\n").await.is_err()
                || stdout.flush().await.is_err()
            {
                break;
            }
        }
    });

    let status = tokio::select! {
        res = child.wait() => res.ok().and_then(|s| s.code()).unwrap_or(0),
        _ = stdin_task => {
            let _ = child.kill().await;
            0
        }
    };
    stdout_task.abort();
    status
}

/// Bridge newline-delimited stdio JSON-RPC to a Streamable HTTP MCP endpoint.
async fn run_http_bridge(url: &str, headers: &BTreeMap<String, String>, normalize: bool) -> i32 {
    let client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(c) => c,
        Err(err) => {
            eprintln!("autonomics mcp connect: http client error: {err}");
            return 1;
        }
    };
    let mut reader = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    let mut mcp_session_id: Option<String> = None;

    while let Ok(Some(line)) = reader.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let id = msg.get("id").cloned();

        let mut req = client
            .post(url)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .body(trimmed.to_string());
        for (k, v) in headers {
            req = req.header(k.as_str(), v.as_str());
        }
        if let Some(sid) = &mcp_session_id {
            req = req.header("mcp-session-id", sid.as_str());
        }

        let resp = match req.send().await {
            Ok(r) => r,
            Err(err) => {
                if let Some(req_id) = id {
                    let err_reply = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": { "code": -32000, "message": format!("MCP upstream unreachable: {err}") }
                    });
                    if write_json_line(&mut stdout, &err_reply).await.is_err() {
                        break;
                    }
                }
                continue;
            }
        };

        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
        {
            mcp_session_id = Some(sid.to_string());
        }

        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_lowercase();
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();

        if status.as_u16() == 202 || body.trim().is_empty() {
            continue;
        }

        if content_type.contains("text/event-stream") {
            for data_line in extract_sse_data_messages(&body) {
                let out_line = if normalize {
                    maybe_normalize_line(&data_line)
                } else {
                    data_line
                };
                if stdout.write_all(out_line.as_bytes()).await.is_err()
                    || stdout.write_all(b"\n").await.is_err()
                    || stdout.flush().await.is_err()
                {
                    return 0;
                }
            }
        } else if let Ok(mut parsed) = serde_json::from_str::<Value>(&body) {
            if normalize {
                normalize_jsonrpc_value(&mut parsed);
            }
            if write_json_line(&mut stdout, &parsed).await.is_err() {
                break;
            }
        } else if let Some(req_id) = id {
            let err_reply = json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32000, "message": format!("HTTP {}: {}", status.as_u16(), body.trim()) }
            });
            if write_json_line(&mut stdout, &err_reply).await.is_err() {
                break;
            }
        }
    }

    if let Some(sid) = mcp_session_id {
        let mut del = client.delete(url).header("mcp-session-id", sid);
        for (k, v) in headers {
            del = del.header(k.as_str(), v.as_str());
        }
        let _ = del.send().await;
    }
    0
}

fn normalize_jsonrpc_value(val: &mut Value) -> bool {
    let Some(result) = val.get("result") else {
        return false;
    };
    let Some(normalized) = normalize_tools_list_result(result) else {
        return false;
    };
    if let Some(obj) = val.as_object_mut() {
        obj.insert("result".to_string(), normalized);
        return true;
    }
    false
}

fn maybe_normalize_line(line: &str) -> String {
    let Ok(mut val) = serde_json::from_str::<Value>(line) else {
        return line.to_string();
    };
    if normalize_jsonrpc_value(&mut val) {
        serde_json::to_string(&val).unwrap_or_else(|_| line.to_string())
    } else {
        line.to_string()
    }
}

fn extract_sse_data_messages(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut buf = Vec::new();
    for raw in body.lines() {
        let line = raw.trim_end_matches('\r');
        if line.is_empty() {
            if !buf.is_empty() {
                out.push(buf.join("\n"));
                buf.clear();
            }
        } else if let Some(rest) = line.strip_prefix("data:") {
            buf.push(rest.trim_start().to_string());
        }
    }
    if !buf.is_empty() {
        out.push(buf.join("\n"));
    }
    out
}

async fn write_json_line(stdout: &mut tokio::io::Stdout, value: &Value) -> std::io::Result<()> {
    let encoded = serde_json::to_string(value)?;
    stdout.write_all(encoded.as_bytes()).await?;
    stdout.write_all(b"\n").await?;
    stdout.flush().await
}

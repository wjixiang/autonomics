//! System resource monitor collector and HTTP handlers (ported from Orca's
//! Resource Manager / `diagnostics.memory` pipeline).
//!
//! Samples host memory/CPU and OS process trees, attributing live CPU and
//! resident memory without double-counting to the gateway daemon, ACP agent
//! sessions (grouped by workspace), LSP language servers, and shared MCP
//! server processes.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::error::{GatewayError, GatewayResult};
use super::state::GatewayState;

const UNASSIGNED_WORKSPACE_ID: &str = "__unassigned__";
#[cfg(not(target_os = "linux"))]
const PROCESS_ENUM_TIMEOUT: Duration = Duration::from_secs(5);

/// Host-level physical memory and CPU capacity summary.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct HostResourceSummary {
    pub total_memory: u64,
    pub free_memory: u64,
    pub available_memory: u64,
    pub available_memory_source: String,
    pub used_memory: u64,
    pub memory_usage_percent: f64,
    pub cpu_core_count: usize,
    pub load_average_1m: f64,
}

/// CPU and memory sample for a single process or process subtree.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
pub struct ProcessUsage {
    pub pid: Option<u32>,
    pub cpu: f64,
    pub memory: u64,
    pub process_count: usize,
}

/// Live ACP agent session attributed with its OS process subtree usage.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AgentSessionResource {
    pub session_id: String,
    pub title: String,
    pub harness_id: String,
    pub harness_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness_preset: Option<String>,
    pub cwd: String,
    pub status: String,
    pub active_turn: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub process_count: usize,
    pub cpu: f64,
    pub memory: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_at: Option<i64>,
}

/// Live LSP language server attributed with its OS process subtree usage.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct LspServerResource {
    pub workspace_id: String,
    pub server_id: String,
    pub language: String,
    pub root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub busy: bool,
    pub process_count: usize,
    pub cpu: f64,
    pub memory: u64,
}

/// Live shared MCP command server attributed with its OS process subtree usage.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SharedMcpResource {
    pub server_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub session_count: usize,
    pub process_count: usize,
    pub cpu: f64,
    pub memory: u64,
}

/// Resource usage rolled up to a workspace (or `__unassigned__`).
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceResourceGroup {
    pub workspace_id: String,
    pub workspace_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_workspace_id: Option<String>,
    pub cpu: f64,
    pub memory: u64,
    pub sessions: Vec<AgentSessionResource>,
    pub lsp_servers: Vec<LspServerResource>,
}

/// Aggregated gateway-side totals by owner category.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
pub struct ResourceTotals {
    pub gateway_cpu: f64,
    pub gateway_memory: u64,
    pub agents_cpu: f64,
    pub agents_memory: u64,
    pub lsp_cpu: f64,
    pub lsp_memory: u64,
    pub mcp_cpu: f64,
    pub mcp_memory: u64,
    pub total_cpu: f64,
    pub total_memory: u64,
    pub live_session_count: usize,
    pub live_lsp_count: usize,
    pub live_mcp_count: usize,
    pub unmeasured_count: usize,
}

/// Complete gateway resource snapshot returned by `GET /api/v1/system/resources`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct GatewayResourceSnapshot {
    pub collected_at: i64,
    pub process_memory_metric: String,
    pub host: HostResourceSummary,
    pub gateway: ProcessUsage,
    pub workspaces: Vec<WorkspaceResourceGroup>,
    pub mcp_servers: Vec<SharedMcpResource>,
    pub totals: ResourceTotals,
}

/// Target kind for `POST /api/v1/system/resources/processes/stop`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ManagedProcessKind {
    AcpSession,
    Lsp,
    Mcp,
}

/// Request payload to stop a single managed process from the resource monitor.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct StopResourceProcessRequest {
    pub kind: ManagedProcessKind,
    pub id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub view: Option<String>,
}

/// Result of stopping a single managed process.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct StopResourceProcessResponse {
    pub stopped: bool,
}

/// Result of stopping a group of managed processes.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct StopBulkProcessesResponse {
    pub stopped_count: usize,
}

pub(crate) fn routes() -> Router<GatewayState> {
    Router::new()
        .route("/system/resources", get(get_resources))
        .route("/system/resources/processes/stop", post(stop_process))
        .route(
            "/system/resources/sessions/stop-all",
            post(stop_all_sessions),
        )
        .route("/system/resources/lsp/stop-all", post(stop_all_lsp))
}

#[utoipa::path(
    get,
    path = "/api/v1/system/resources",
    tag = "system",
    responses((status = 200, body = GatewayResourceSnapshot))
)]
pub(crate) async fn get_resources(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<GatewayResourceSnapshot>> {
    let (process_table, host, live_sessions, live_mcp, live_lsp, all_workspaces) = tokio::join!(
        collect_process_table(),
        collect_host_summary(),
        state.acp.live_session_processes(),
        state.acp.shared_mcp_processes(),
        async { state.lsp.live_processes() },
        async { state.acp.workspaces().list(true).await.unwrap_or_default() },
    );

    let workspaces_by_id: HashMap<String, acp::Workspace> = all_workspaces
        .into_iter()
        .map(|ws| (ws.id.clone(), ws))
        .collect();

    let mut visited = HashSet::<u32>::new();
    let mut totals = ResourceTotals::default();
    let mut workspace_groups: BTreeMap<String, WorkspaceResourceGroup> = BTreeMap::new();

    // 1. Attribute live ACP sessions and their descendant process trees.
    for sess in live_sessions {
        totals.live_session_count += 1;
        let (cpu, memory, process_count) = match sess.pid {
            Some(pid) => collect_tree_usage(&process_table, pid, &mut visited),
            None => (0.0, 0, 0),
        };
        if process_count == 0 {
            totals.unmeasured_count += 1;
        }
        totals.agents_cpu += cpu;
        totals.agents_memory = totals.agents_memory.saturating_add(memory);

        let group_id = sess
            .workspace_id
            .clone()
            .unwrap_or_else(|| UNASSIGNED_WORKSPACE_ID.to_string());
        let group = workspace_groups.entry(group_id.clone()).or_insert_with(|| {
            let ws = workspaces_by_id.get(&group_id);
            WorkspaceResourceGroup {
                workspace_id: group_id.clone(),
                workspace_name: sess
                    .workspace_name
                    .clone()
                    .or_else(|| ws.map(|w| w.name.clone()))
                    .unwrap_or_else(|| {
                        if group_id == UNASSIGNED_WORKSPACE_ID {
                            "Unassigned".to_string()
                        } else {
                            group_id.clone()
                        }
                    }),
                workspace_root: sess
                    .workspace_root
                    .clone()
                    .or_else(|| ws.map(|w| w.root_path.clone())),
                parent_workspace_id: sess
                    .parent_workspace_id
                    .clone()
                    .or_else(|| ws.and_then(|w| w.parent_workspace_id.clone())),
                cpu: 0.0,
                memory: 0,
                sessions: Vec::new(),
                lsp_servers: Vec::new(),
            }
        });
        group.cpu += cpu;
        group.memory = group.memory.saturating_add(memory);
        group.sessions.push(AgentSessionResource {
            session_id: sess.session_id,
            title: sess.title,
            harness_id: sess.harness_id,
            harness_name: sess.harness_name,
            harness_preset: sess.harness_preset,
            cwd: sess.cwd,
            status: serde_json::to_value(sess.status)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| format!("{:?}", sess.status).to_ascii_lowercase()),
            active_turn: sess.active_turn,
            pid: sess.pid,
            process_count,
            cpu,
            memory,
            last_activity_at: sess.last_activity_at,
        });
    }

    // 2. Attribute live LSP language servers to their workspaces.
    for lsp_proc in live_lsp {
        totals.live_lsp_count += 1;
        let (cpu, memory, process_count) = match lsp_proc.pid {
            Some(pid) => collect_tree_usage(&process_table, pid, &mut visited),
            None => (0.0, 0, 0),
        };
        if process_count == 0 {
            totals.unmeasured_count += 1;
        }
        totals.lsp_cpu += cpu;
        totals.lsp_memory = totals.lsp_memory.saturating_add(memory);

        let group_id = lsp_proc.workspace_id.clone();
        let group = workspace_groups.entry(group_id.clone()).or_insert_with(|| {
            let ws = workspaces_by_id.get(&group_id);
            WorkspaceResourceGroup {
                workspace_id: group_id.clone(),
                workspace_name: ws
                    .map(|w| w.name.clone())
                    .unwrap_or_else(|| group_id.clone()),
                workspace_root: ws.map(|w| w.root_path.clone()),
                parent_workspace_id: ws.and_then(|w| w.parent_workspace_id.clone()),
                cpu: 0.0,
                memory: 0,
                sessions: Vec::new(),
                lsp_servers: Vec::new(),
            }
        });
        group.cpu += cpu;
        group.memory = group.memory.saturating_add(memory);
        group.lsp_servers.push(LspServerResource {
            workspace_id: lsp_proc.workspace_id,
            server_id: lsp_proc.server_id,
            language: lsp_proc.language,
            root: lsp_proc.root,
            view: lsp_proc.view,
            pid: lsp_proc.pid,
            busy: lsp_proc.busy,
            process_count,
            cpu,
            memory,
        });
    }

    // 3. Attribute live shared MCP command servers.
    let mut mcp_servers = Vec::with_capacity(live_mcp.len());
    for mcp_proc in live_mcp {
        totals.live_mcp_count += 1;
        let (cpu, memory, process_count) = match mcp_proc.pid {
            Some(pid) => collect_tree_usage(&process_table, pid, &mut visited),
            None => (0.0, 0, 0),
        };
        if process_count == 0 {
            totals.unmeasured_count += 1;
        }
        totals.mcp_cpu += cpu;
        totals.mcp_memory = totals.mcp_memory.saturating_add(memory);
        mcp_servers.push(SharedMcpResource {
            server_id: mcp_proc.server_id,
            name: mcp_proc.name,
            pid: mcp_proc.pid,
            session_count: mcp_proc.session_count,
            process_count,
            cpu,
            memory,
        });
    }

    // 4. Attribute gateway daemon's own process (measured directly by PID so
    //    we never double-count managed ACP/LSP/MCP child trees).
    let gateway_pid = std::process::id();
    let gateway = match process_table.by_pid.get(&gateway_pid) {
        Some(row) => {
            visited.insert(gateway_pid);
            ProcessUsage {
                pid: Some(gateway_pid),
                cpu: row.cpu,
                memory: row.memory,
                process_count: 1,
            }
        }
        None => ProcessUsage {
            pid: Some(gateway_pid),
            cpu: 0.0,
            memory: 0,
            process_count: 0,
        },
    };
    totals.gateway_cpu = gateway.cpu;
    totals.gateway_memory = gateway.memory;
    totals.total_cpu = totals.gateway_cpu + totals.agents_cpu + totals.lsp_cpu + totals.mcp_cpu;
    totals.total_memory = totals
        .gateway_memory
        .saturating_add(totals.agents_memory)
        .saturating_add(totals.lsp_memory)
        .saturating_add(totals.mcp_memory);

    let workspaces: Vec<WorkspaceResourceGroup> = workspace_groups.into_values().collect();
    let collected_at = chrono::Utc::now().timestamp_millis();

    Ok(Json(GatewayResourceSnapshot {
        collected_at,
        process_memory_metric: process_memory_metric().to_string(),
        host,
        gateway,
        workspaces,
        mcp_servers,
        totals,
    }))
}

#[utoipa::path(
    post,
    path = "/api/v1/system/resources/processes/stop",
    tag = "system",
    request_body = StopResourceProcessRequest,
    responses((status = 200, body = StopResourceProcessResponse))
)]
pub(crate) async fn stop_process(
    State(state): State<GatewayState>,
    Json(req): Json<StopResourceProcessRequest>,
) -> GatewayResult<Json<StopResourceProcessResponse>> {
    let id = req.id.trim();
    if id.is_empty() {
        return Err(GatewayError::Status(
            StatusCode::BAD_REQUEST,
            "process id is required".to_string(),
        ));
    }
    let stopped = match req.kind {
        ManagedProcessKind::AcpSession => match state.acp.stop_session(id).await {
            Ok(_) => true,
            Err(acp::AcpError::NotFound(_)) => false,
            Err(err) => {
                return Err(GatewayError::Status(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    err.to_string(),
                ));
            }
        },
        ManagedProcessKind::Lsp => {
            let workspace_id = req.workspace_id.as_deref().unwrap_or("").trim();
            if workspace_id.is_empty() {
                return Err(GatewayError::Status(
                    StatusCode::BAD_REQUEST,
                    "workspace_id is required when stopping an LSP server".to_string(),
                ));
            }
            state.lsp.stop_server(workspace_id, id, req.view.as_deref())
        }
        ManagedProcessKind::Mcp => state.acp.stop_shared_mcp_process(id).await,
    };
    Ok(Json(StopResourceProcessResponse { stopped }))
}

#[utoipa::path(
    post,
    path = "/api/v1/system/resources/sessions/stop-all",
    tag = "system",
    responses((status = 200, body = StopBulkProcessesResponse))
)]
pub(crate) async fn stop_all_sessions(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<StopBulkProcessesResponse>> {
    let stopped_count = state.acp.stop_all_live_sessions().await;
    Ok(Json(StopBulkProcessesResponse { stopped_count }))
}

#[utoipa::path(
    post,
    path = "/api/v1/system/resources/lsp/stop-all",
    tag = "system",
    responses((status = 200, body = StopBulkProcessesResponse))
)]
pub(crate) async fn stop_all_lsp(
    State(state): State<GatewayState>,
) -> GatewayResult<Json<StopBulkProcessesResponse>> {
    let stopped_count = state.lsp.stop_all();
    Ok(Json(StopBulkProcessesResponse { stopped_count }))
}

// ── OS process table & host memory collection ────────────────────────

#[derive(Debug, Clone)]
struct OsProcessRow {
    pid: u32,
    ppid: u32,
    cpu: f64,
    memory: u64,
}

#[derive(Debug, Default)]
struct ProcessTable {
    by_pid: HashMap<u32, OsProcessRow>,
    children_by_ppid: HashMap<u32, Vec<u32>>,
}

impl ProcessTable {
    fn from_rows(rows: Vec<OsProcessRow>) -> Self {
        let mut by_pid = HashMap::with_capacity(rows.len());
        let mut children_by_ppid: HashMap<u32, Vec<u32>> = HashMap::new();
        for row in rows {
            if row.ppid > 0 && row.ppid != row.pid {
                children_by_ppid.entry(row.ppid).or_default().push(row.pid);
            }
            by_pid.insert(row.pid, row);
        }
        Self {
            by_pid,
            children_by_ppid,
        }
    }
}

fn process_memory_metric() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "working-set"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "rss"
    }
}

/// Walk the descendant process tree of `root_pid` using BFS, skipping any PID
/// already attributed in `visited`. Returns `(total_cpu, total_memory, count)`.
fn collect_tree_usage(
    table: &ProcessTable,
    root_pid: u32,
    visited: &mut HashSet<u32>,
) -> (f64, u64, usize) {
    if !table.by_pid.contains_key(&root_pid) || visited.contains(&root_pid) {
        return (0.0, 0, 0);
    }
    let mut queue = VecDeque::new();
    let mut cpu = 0.0f64;
    let mut memory = 0u64;
    let mut count = 0usize;
    queue.push_back(root_pid);
    while let Some(pid) = queue.pop_front() {
        if !visited.insert(pid) {
            continue;
        }
        if let Some(row) = table.by_pid.get(&pid) {
            cpu += row.cpu;
            memory = memory.saturating_add(row.memory);
            count += 1;
        }
        if let Some(children) = table.children_by_ppid.get(&pid) {
            for &child_pid in children {
                if !visited.contains(&child_pid) {
                    queue.push_back(child_pid);
                }
            }
        }
    }
    (cpu, memory, count)
}

#[cfg(any(test, all(unix, not(target_os = "linux"))))]
fn parse_ps_output(stdout: &str) -> Vec<OsProcessRow> {
    let mut rows = Vec::new();
    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        let (Some(pid_s), Some(ppid_s), Some(cpu_s), Some(rss_s)) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let Ok(pid) = pid_s.parse::<u32>() else {
            continue;
        };
        let Ok(ppid) = ppid_s.parse::<u32>() else {
            continue;
        };
        let cpu = cpu_s
            .replace(',', ".")
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0);
        let rss_kib = rss_s.parse::<u64>().unwrap_or(0);
        rows.push(OsProcessRow {
            pid,
            ppid,
            cpu,
            memory: rss_kib.saturating_mul(1024),
        });
    }
    rows
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::time::Instant;
    use tokio::sync::Mutex;

    struct Sample {
        at: Instant,
        // Include start time so a reused PID never inherits another process's CPU.
        ticks: HashMap<(u32, u64), u64>,
    }

    impl Sample {
        fn cpu_percent(&self, key: (u32, u64), ticks: u64, at: Instant, hz: f64) -> f64 {
            let Some(old) = self.ticks.get(&key) else {
                return 0.0;
            };
            let seconds = at.duration_since(self.at).as_secs_f64();
            ticks.saturating_sub(*old) as f64 * 100.0 / (hz * seconds)
        }
    }

    fn parse_stat(stat: &str, page_size: u64) -> Option<(OsProcessRow, u64, u64)> {
        // comm (field 2) can contain spaces and closing parentheses.
        let pid = stat.split_once(' ')?.0.parse().ok()?;
        let mut fields = stat.rsplit_once(')')?.1.split_whitespace();
        let ppid = fields.nth(1)?.parse().ok()?; // 4
        let user: u64 = fields.nth(9)?.parse().ok()?; // 14
        let system = fields.next()?.parse().ok()?; // 15
        let start = fields.nth(6)?.parse().ok()?; // 22
        let rss: u64 = fields.nth(1)?.parse().ok()?; // 24
        Some((
            OsProcessRow {
                pid,
                ppid,
                cpu: 0.0,
                memory: rss.saturating_mul(page_size),
            },
            start,
            user.saturating_add(system),
        ))
    }

    fn sample(previous: Option<&Sample>) -> std::io::Result<(Sample, ProcessTable)> {
        // SAFETY: sysconf takes only a constant selector and no pointers.
        let (hz, page_size) = unsafe {
            (
                libc::sysconf(libc::_SC_CLK_TCK),
                libc::sysconf(libc::_SC_PAGESIZE),
            )
        };
        if hz <= 0 || page_size <= 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut current = Sample {
            at: Instant::now(),
            ticks: HashMap::new(),
        };
        let mut rows = Vec::new();
        for entry in std::fs::read_dir("/proc")?.flatten() {
            if !entry
                .file_name()
                .as_encoded_bytes()
                .iter()
                .all(u8::is_ascii_digit)
            {
                continue;
            }
            let Ok(bytes) = std::fs::read(entry.path().join("stat")) else {
                continue;
            };
            let Some((mut row, start, ticks)) =
                parse_stat(&String::from_utf8_lossy(&bytes), page_size as u64)
            else {
                continue;
            };
            let key = (row.pid, start);
            current.ticks.insert(key, ticks);
            if let Some(prev) = previous {
                row.cpu = prev.cpu_percent(key, ticks, current.at, hz as f64);
            }
            rows.push(row);
        }
        Ok((current, ProcessTable::from_rows(rows)))
    }

    pub(super) async fn collect() -> ProcessTable {
        static LAST: Mutex<Option<Sample>> = Mutex::const_new(None);
        let mut last = LAST.lock().await;
        // Warm up on first open or after a long gap. Normal polls are 2s apart.
        let min_interval = Duration::from_millis(250);
        if last
            .as_ref()
            .is_none_or(|s| s.at.elapsed() > Duration::from_secs(5))
        {
            let Ok(Ok((initial, _))) = tokio::task::spawn_blocking(|| sample(None)).await else {
                return ProcessTable::default();
            };
            *last = Some(initial);
        }
        let previous = last.take().unwrap();
        tokio::time::sleep(min_interval.saturating_sub(previous.at.elapsed())).await;
        let Ok(Ok((next, table))) =
            tokio::task::spawn_blocking(move || sample(Some(&previous))).await
        else {
            return ProcessTable::default();
        };
        *last = Some(next);
        table
    }

    #[test]
    fn cpu_uses_interval_ticks_and_ignores_reused_pids() {
        let prev = Sample {
            at: Instant::now(),
            ticks: HashMap::from([((42, 1), 10_000)]),
        };
        let now = prev.at + Duration::from_secs(2);
        assert_eq!(prev.cpu_percent((42, 1), 10_000, now, 100.0), 0.0);
        assert_eq!(prev.cpu_percent((42, 1), 10_100, now, 100.0), 50.0);
        assert_eq!(prev.cpu_percent((42, 1), 10_400, now, 100.0), 200.0);
        assert_eq!(prev.cpu_percent((42, 2), 10_400, now, 100.0), 0.0);
    }

    #[test]
    fn parses_cpu_ticks_without_child_time_and_scales_rss() {
        let (row, start, ticks) = parse_stat(
            "42 (a ) test) S 8 5 6 7 8 9 10 11 12 13 20 30 16 17 18 19 20 21 99 23 12 25",
            4096,
        )
        .unwrap();
        assert_eq!(
            (row.pid, row.ppid, row.memory, start, ticks),
            (42, 8, 49152, 99, 50)
        );
    }
}

#[cfg(target_os = "linux")]
use linux::collect as collect_process_table;

#[cfg(all(unix, not(target_os = "linux")))]
async fn collect_process_table() -> ProcessTable {
    let mut cmd = tokio::process::Command::new("ps");
    cmd.args(["-eo", "pid=,ppid=,pcpu=,rss="])
        .env("LC_ALL", "C")
        .env("LANG", "C")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let output = match tokio::time::timeout(PROCESS_ENUM_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => out,
        _ => return ProcessTable::default(),
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    ProcessTable::from_rows(parse_ps_output(&stdout))
}

#[cfg(windows)]
async fn collect_process_table() -> ProcessTable {
    let mut cmd = tokio::process::Command::new("powershell.exe");
    cmd.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) 0 $($_.WorkingSetSize)\" }",
    ])
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::null())
    .kill_on_drop(true);
    let output = match tokio::time::timeout(PROCESS_ENUM_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => out,
        _ => return ProcessTable::default(),
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut rows = Vec::new();
    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        let (Some(pid_s), Some(ppid_s), Some(_cpu_s), Some(ws_s)) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if let (Ok(pid), Ok(ppid), Ok(ws)) = (
            pid_s.parse::<u32>(),
            ppid_s.parse::<u32>(),
            ws_s.parse::<u64>(),
        ) {
            rows.push(OsProcessRow {
                pid,
                ppid,
                cpu: 0.0,
                memory: ws,
            });
        }
    }
    ProcessTable::from_rows(rows)
}

#[cfg(not(any(unix, windows)))]
async fn collect_process_table() -> ProcessTable {
    ProcessTable::default()
}

fn parse_proc_meminfo(contents: &str) -> Option<(u64, u64, u64, &'static str)> {
    let mut total_kib = None;
    let mut free_kib = None;
    let mut avail_kib = None;
    for line in contents.lines() {
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let Some(val_s) = parts.next() else { continue };
        let Ok(val) = val_s.parse::<u64>() else {
            continue;
        };
        match key {
            "MemTotal:" => total_kib = Some(val),
            "MemFree:" => free_kib = Some(val),
            "MemAvailable:" => avail_kib = Some(val),
            _ => {}
        }
    }
    let total = total_kib?.saturating_mul(1024);
    let free = free_kib.unwrap_or(0).saturating_mul(1024).min(total);
    let (avail, source) = match avail_kib {
        Some(v) => (v.saturating_mul(1024).max(free).min(total), "proc-meminfo"),
        None => (free, "free-memory"),
    };
    Some((total, free, avail, source))
}

fn parse_proc_loadavg(contents: &str) -> f64 {
    contents
        .split_whitespace()
        .next()
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(0.0)
}

async fn collect_host_summary() -> HostResourceSummary {
    let cpu_core_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);

    #[cfg(target_os = "linux")]
    {
        let (meminfo, loadavg) = tokio::join!(
            tokio::fs::read_to_string("/proc/meminfo"),
            tokio::fs::read_to_string("/proc/loadavg"),
        );
        let load_average_1m = loadavg.ok().map(|s| parse_proc_loadavg(&s)).unwrap_or(0.0);
        if let Ok(text) = meminfo
            && let Some((total, free, avail, source)) = parse_proc_meminfo(&text)
        {
            let used = total.saturating_sub(avail);
            let pct = if total > 0 {
                (used as f64 / total as f64) * 100.0
            } else {
                0.0
            };
            return HostResourceSummary {
                total_memory: total,
                free_memory: free,
                available_memory: avail,
                available_memory_source: source.to_string(),
                used_memory: used,
                memory_usage_percent: pct,
                cpu_core_count,
                load_average_1m,
            };
        }
    }

    #[cfg(target_os = "macos")]
    {
        let (total_out, pressure_out, load_out) = tokio::join!(
            tokio::time::timeout(
                Duration::from_secs(1),
                tokio::process::Command::new("sysctl")
                    .args(["-n", "hw.memsize"])
                    .output()
            ),
            tokio::time::timeout(
                Duration::from_secs(1),
                tokio::process::Command::new("/usr/bin/memory_pressure")
                    .arg("-Q")
                    .env("LC_ALL", "C")
                    .output()
            ),
            tokio::time::timeout(
                Duration::from_secs(1),
                tokio::process::Command::new("sysctl")
                    .args(["-n", "vm.loadavg"])
                    .output()
            ),
        );
        let total = total_out
            .ok()
            .and_then(|r| r.ok())
            .and_then(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .trim()
                    .parse::<u64>()
                    .ok()
            })
            .unwrap_or(0);
        let free_pct = pressure_out
            .ok()
            .and_then(|r| r.ok())
            .and_then(|o| {
                let s = String::from_utf8_lossy(&o.stdout);
                s.lines().find_map(|line| {
                    let rest = line.split("System-wide memory free percentage:").nth(1)?;
                    rest.trim().trim_end_matches('%').parse::<f64>().ok()
                })
            })
            .filter(|v| v.is_finite() && (0.0..=100.0).contains(v));
        let load_average_1m = load_out
            .ok()
            .and_then(|r| r.ok())
            .and_then(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .trim()
                    .trim_start_matches('{')
                    .trim_end_matches('}')
                    .split_whitespace()
                    .next()
                    .and_then(|v| v.parse::<f64>().ok())
            })
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0);
        let (avail, source) = match free_pct {
            Some(pct) => (
                ((total as f64) * (pct / 100.0)).round() as u64,
                "memory-pressure",
            ),
            None => (0, "unavailable"),
        };
        let used = total.saturating_sub(avail);
        let pct = if total > 0 {
            (used as f64 / total as f64) * 100.0
        } else {
            0.0
        };
        return HostResourceSummary {
            total_memory: total,
            free_memory: avail,
            available_memory: avail,
            available_memory_source: source.to_string(),
            used_memory: used,
            memory_usage_percent: pct,
            cpu_core_count,
            load_average_1m,
        };
    }

    #[allow(unreachable_code)]
    HostResourceSummary {
        total_memory: 0,
        free_memory: 0,
        available_memory: 0,
        available_memory_source: "unavailable".to_string(),
        used_memory: 0,
        memory_usage_percent: 0.0,
        cpu_core_count,
        load_average_1m: 0.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proc_meminfo_with_available() {
        let sample = "\
MemTotal:       32768000 kB
MemFree:         4096000 kB
MemAvailable:   16384000 kB
Buffers:          512000 kB
";
        let (total, free, avail, source) = parse_proc_meminfo(sample).expect("parsed");
        assert_eq!(total, 32768000 * 1024);
        assert_eq!(free, 4096000 * 1024);
        assert_eq!(avail, 16384000 * 1024);
        assert_eq!(source, "proc-meminfo");
    }

    #[test]
    fn parses_proc_meminfo_falls_back_to_memfree() {
        let sample = "\
MemTotal:       8000000 kB
MemFree:        2000000 kB
";
        let (total, free, avail, source) = parse_proc_meminfo(sample).expect("parsed");
        assert_eq!(total, 8000000 * 1024);
        assert_eq!(free, 2000000 * 1024);
        assert_eq!(avail, 2000000 * 1024);
        assert_eq!(source, "free-memory");
    }

    #[test]
    fn parses_ps_output_and_walks_descendant_tree_without_double_counting() {
        let sample = "\
  100    1  1.5   20480
  200  100 12.3   51200
  201  200  4.2   10240
  202  201  0.5    4096
  300    1  0.0    8192
  bad line ignored
";
        let table = ProcessTable::from_rows(parse_ps_output(sample));
        assert_eq!(table.by_pid.len(), 5);

        let mut visited = HashSet::new();
        let (cpu, mem, count) = collect_tree_usage(&table, 200, &mut visited);
        assert!((cpu - 17.0).abs() < 1e-6);
        assert_eq!(mem, (51200 + 10240 + 4096) * 1024);
        assert_eq!(count, 3);

        // Walking parent 100 must NOT double-count subtree 200..202.
        let (parent_cpu, parent_mem, parent_count) = collect_tree_usage(&table, 100, &mut visited);
        assert!((parent_cpu - 1.5).abs() < 1e-6);
        assert_eq!(parent_mem, 20480 * 1024);
        assert_eq!(parent_count, 1);

        // Re-walking an already visited root returns zero.
        assert_eq!(collect_tree_usage(&table, 200, &mut visited), (0.0, 0, 0));
    }

    #[tokio::test]
    async fn collects_current_process_and_host_metrics() {
        let (table, host) = tokio::join!(collect_process_table(), collect_host_summary());
        assert!(host.cpu_core_count >= 1);
        #[cfg(target_os = "linux")]
        {
            assert!(host.total_memory > 0);
            assert!(table.by_pid.contains_key(&std::process::id()));
        }
        let _ = table;
    }
}

//! Daemon lifecycle management for frontends: probe, stop.
//!
//! Frontends never spawn the daemon — the operator starts it
//! (`autonomics serve`) after provisioning (`autonomics prepare`).

use std::path::Path;

use crate::client::GatewayClient;
use crate::daemon::{PID_FILE, TOKEN_FILE, env_token};
use crate::proto::GatewayStatus;

/// Outcome of [`stop_if_running`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopOutcome {
    /// The daemon received a shutdown request and released its state.
    Stopped,
    /// No running daemon was found.
    NotRunning,
}

/// Probe the daemon without spawning anything. `Ok(None)` = not running.
pub async fn probe() -> Result<Option<GatewayStatus>, String> {
    #[cfg(unix)]
    let addr = crate::daemon::env_addr();
    #[cfg(windows)]
    let Some(addr) = crate::daemon::published_addr() else {
        return Ok(None);
    };
    let token = read_token();
    let client = GatewayClient::new(&addr, token.as_deref()).map_err(|e| e.to_string())?;
    client.gateway_status_opt().await.map_err(|e| e.to_string())
}

/// Read the daemon token: explicit env override first, then the token
/// file written at daemon startup.
pub fn read_token() -> Option<String> {
    if let Some(token) = env_token() {
        return Some(token);
    }
    let path = autonomics_config::state_dir().join(TOKEN_FILE);
    std::fs::read_to_string(path)
        .ok()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
}

/// Stop the running daemon if one is active; returns [`StopOutcome::NotRunning`]
/// when no daemon is running instead of failing.
///
/// Request shutdown through the host platform and wait for the daemon to
/// release its instance lock before returning.
pub async fn stop_if_running() -> Result<StopOutcome, String> {
    let Some(pid) = resolve_daemon_pid().await? else {
        return Ok(StopOutcome::NotRunning);
    };
    #[cfg(unix)]
    {
        let pid = i32::try_from(pid).map_err(|_| format!("invalid gateway pid {pid}"))?;
        if !signal_daemon_if_alive(pid)? {
            return Ok(StopOutcome::NotRunning);
        }
        wait_for_exit(pid).await?;
    }
    #[cfg(windows)]
    if !stop_windows_daemon(pid).await? {
        return Ok(StopOutcome::NotRunning);
    }
    Ok(StopOutcome::Stopped)
}

/// Stop the running daemon and wait for graceful shutdown.
///
/// Fails with `"gateway not running"` if no daemon is active. See
/// [`stop_if_running`] for the lifecycle and identity-verification details.
pub async fn stop() -> Result<(), String> {
    match stop_if_running().await? {
        StopOutcome::Stopped => Ok(()),
        StopOutcome::NotRunning => Err("gateway not running".to_owned()),
    }
}

/// How long `stop` waits for the daemon to exit: the
/// daemon's own agent grace is 30s, this leaves margin for the server
/// drain and runtime teardown.
const STOP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(45);

fn pid_file_path() -> std::path::PathBuf {
    autonomics_config::state_dir().join(PID_FILE)
}

/// Decide which pid to signal, cross-checking the live status response
/// against the recorded pid file. Returns `Ok(None)` when no daemon is
/// running.
async fn resolve_daemon_pid() -> Result<Option<u32>, String> {
    let pid_file = pid_file_path();
    let recorded = std::fs::read_to_string(&pid_file)
        .ok()
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty());
    resolve_pid_decision(probe().await, recorded.as_deref(), &pid_file)
}

fn resolve_pid_decision(
    probe_result: Result<Option<GatewayStatus>, String>,
    recorded: Option<&str>,
    pid_file: &Path,
) -> Result<Option<u32>, String> {
    match probe_result {
        Ok(Some(status)) => {
            let live = status.pid;
            if let Some(recorded) = recorded.filter(|recorded| *recorded != live.to_string()) {
                return Err(format!(
                    "pid mismatch: status reports {live} but {} records {recorded} \
                     — refusing to signal; inspect `autonomics serve status`",
                    pid_file.display()
                ));
            }
            Ok(Some(live))
        }
        // No listener: nothing to stop.
        Ok(None) => Ok(None),
        // HTTP unreachable: fall back to the pid file so a daemon that
        // can't serve status (hung, half-started) is still stoppable.
        Err(probe_error) => recorded
            .and_then(|recorded| recorded.parse::<u32>().ok())
            .filter(|pid| *pid != 0)
            .map(Some)
            .ok_or_else(|| {
                format!(
                    "gateway status unreachable ({probe_error}) and no readable pid file at {}",
                    pid_file.display()
                )
            }),
    }
}

/// Send SIGTERM to `pid`. Returns `Ok(false)` if the process already exited
/// (`ESRCH`) between the probe and the signal.
#[cfg(unix)]
fn signal_daemon_if_alive(pid: i32) -> Result<bool, String> {
    let rc = unsafe { libc::kill(pid, libc::SIGTERM) };
    if rc != 0 {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ESRCH) {
            return Ok(false);
        }
        return Err(format!("failed to signal gateway pid {pid}: {error}"));
    }
    Ok(true)
}

/// Poll until the daemon process is gone. Process death — not pid-file
/// removal — is the criterion: the file is deleted slightly before the
/// instance lock releases, and returning on it could let an immediate
/// `serve` / `serve restart` lose the lock race.
#[cfg(unix)]
async fn wait_for_exit(pid: i32) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + STOP_TIMEOUT;
    loop {
        // `kill(pid, 0)` probes existence without delivering a signal.
        // The daemon is not our child (the launcher exited long ago), so
        // it cannot linger as our zombie; ESRCH means it is gone.
        let alive = unsafe { libc::kill(pid, 0) } == 0;
        if !alive {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!(
                "gateway pid {pid} did not exit within {}s — it may be stuck mid-shutdown; \
                 inspect logs and kill it manually if needed",
                STOP_TIMEOUT.as_secs()
            ));
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
}

#[cfg(windows)]
async fn stop_windows_daemon(pid: u32) -> Result<bool, String> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

    use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };

    // SAFETY: request only the right to wait, and do not inherit the handle.
    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    if handle.is_null() {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
            return Ok(false);
        }
        return Err(format!("open gateway process {pid}: {error}"));
    }
    // SAFETY: OpenProcess returned an owned, valid process handle.
    let process = unsafe { OwnedHandle::from_raw_handle(handle) };
    let request = crate::daemon::shutdown_request_path(&autonomics_config::state_dir(), pid);
    std::fs::File::create(request).map_err(|error| format!("request gateway shutdown: {error}"))?;

    let deadline = tokio::time::Instant::now() + STOP_TIMEOUT;
    loop {
        // SAFETY: the handle is live and the zero timeout does not block.
        match unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } {
            WAIT_OBJECT_0 => return Ok(true),
            WAIT_TIMEOUT => {}
            _ => {
                return Err(format!(
                    "wait for gateway pid {pid}: {}",
                    std::io::Error::last_os_error()
                ));
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!(
                "gateway pid {pid} did not shut down within {}s",
                STOP_TIMEOUT.as_secs()
            ));
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status_with_pid(pid: u32) -> GatewayStatus {
        GatewayStatus {
            pid,
            version: "0.1.0".to_owned(),
            addr: "127.0.0.1:8765".to_owned(),
            uptime_secs: 10,
            acp_session_count: 0,
            last_seq: 0,
        }
    }

    #[test]
    fn resolve_pid_matches_live_status() {
        let pid_file = Path::new("/tmp/gateway.pid");
        assert_eq!(
            resolve_pid_decision(Ok(Some(status_with_pid(4242))), Some("4242"), pid_file),
            Ok(Some(4242))
        );
        assert_eq!(
            resolve_pid_decision(Ok(Some(status_with_pid(4242))), None, pid_file),
            Ok(Some(4242))
        );
    }

    #[test]
    fn resolve_pid_rejects_mismatch() {
        let pid_file = Path::new("/tmp/gateway.pid");
        let err = resolve_pid_decision(Ok(Some(status_with_pid(4242))), Some("9999"), pid_file)
            .unwrap_err();
        assert!(err.contains("pid mismatch"), "{err}");
    }

    #[test]
    fn resolve_pid_returns_none_when_not_running() {
        let pid_file = Path::new("/tmp/gateway.pid");
        assert_eq!(resolve_pid_decision(Ok(None), None, pid_file), Ok(None));
        assert_eq!(
            resolve_pid_decision(Ok(None), Some("4242"), pid_file),
            Ok(None)
        );
    }

    #[test]
    fn resolve_pid_falls_back_to_pid_file_on_probe_error() {
        let pid_file = Path::new("/tmp/gateway.pid");
        assert_eq!(
            resolve_pid_decision(Err("boom".to_owned()), Some("4242"), pid_file),
            Ok(Some(4242))
        );
        let err = resolve_pid_decision(Err("boom".to_owned()), None, pid_file).unwrap_err();
        assert!(err.contains("gateway status unreachable"), "{err}");
    }
}

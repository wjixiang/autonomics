//! Loopback HTTP client for the desktop browser bridge.
//!
//! The bridge token is a bearer credential: the request never goes through a
//! proxy, never follows a redirect, and only ever targets `127.0.0.1`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use super::protocol::{
    BridgeDescriptor, BridgeError, BridgeFailure, CommandRequest, CommandResponse, DESCRIPTOR_FILE,
    PROTOCOL, code,
};

/// Client bound to one bridge descriptor and one agent identity.
#[derive(Debug, Clone)]
pub struct BrowserClient {
    descriptor: BridgeDescriptor,
    http: reqwest::Client,
    agent: String,
}

impl BrowserClient {
    /// Read the descriptor from `state_dir` and check that the process which
    /// wrote it is still alive.
    pub fn connect(state_dir: &Path, agent: String) -> Result<Self, BridgeFailure> {
        let descriptor = load_descriptor(state_dir)?;
        let timeout = Duration::from_secs(30);
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout)
            .connect_timeout(Duration::from_secs(3))
            .build()
            .map_err(|error| BridgeFailure::Transport(format!("HTTP client: {error}")))?;
        Ok(Self {
            descriptor,
            http,
            agent,
        })
    }

    /// The descriptor this client was built from.
    pub fn descriptor(&self) -> &BridgeDescriptor {
        &self.descriptor
    }

    /// The agent identity this client speaks as.
    pub fn agent(&self) -> &str {
        &self.agent
    }

    /// Send one command and return the `result` object on success.
    pub async fn execute(
        &self,
        command: &str,
        page: Option<&str>,
        args: Value,
        expect_url: Option<&str>,
        timeout_ms: u64,
    ) -> Result<CommandResponse, CommandFailure> {
        let request = CommandRequest {
            agent: &self.agent,
            command,
            page,
            args,
            expect_url,
            timeout_ms,
        };
        let url = format!("http://127.0.0.1:{}/v1/command", self.descriptor.port);
        let response = self
            .http
            .post(url)
            .timeout(Duration::from_millis(timeout_ms.saturating_add(5_000)))
            .bearer_auth(&self.descriptor.token)
            .json(&request)
            .send()
            .await
            .map_err(|error| {
                BridgeFailure::Unavailable(format!("desktop browser bridge: {error}"))
            })?;
        let status = response.status();
        let bytes = response.bytes().await.map_err(|error| {
            BridgeFailure::Unavailable(format!("desktop browser bridge: {error}"))
        })?;
        // 403 is the bridge rejecting the bearer token: a descriptor left
        // behind by an earlier bridge whose port another process now owns.
        if status.as_u16() == 403 {
            return Err(BridgeFailure::Unavailable(
                "the desktop browser bridge rejected the saved credential".into(),
            )
            .into());
        }
        let envelope: CommandResponse = serde_json::from_slice(&bytes).map_err(|error| {
            BridgeFailure::Transport(format!(
                "desktop browser bridge returned {} bytes with status {status}: {error}",
                bytes.len()
            ))
        })?;
        match (envelope.ok, &envelope.error) {
            (true, _) => Ok(envelope),
            (false, Some(error)) => Err(CommandFailure::Rejected(error.clone())),
            (false, None) => Err(BridgeFailure::Transport(
                "desktop browser bridge returned a failure without an error".into(),
            )
            .into()),
        }
    }
}

/// Anything that can make a command fail.
#[derive(Debug)]
pub enum CommandFailure {
    /// The bridge did not deliver an envelope.
    Bridge(BridgeFailure),
    /// The bridge answered with `ok: false`.
    Rejected(BridgeError),
}

impl From<BridgeFailure> for CommandFailure {
    fn from(failure: BridgeFailure) -> Self {
        Self::Bridge(failure)
    }
}

impl From<BridgeError> for CommandFailure {
    fn from(error: BridgeError) -> Self {
        Self::Rejected(error)
    }
}

impl std::fmt::Display for CommandFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Bridge(failure) => write!(f, "{}: {failure}", self.code()),
            Self::Rejected(error) => write!(f, "{error}"),
        }
    }
}

impl CommandFailure {
    /// The bridge's error code, or the client-side one.
    pub fn code(&self) -> &str {
        match self {
            Self::Bridge(BridgeFailure::Unavailable(_)) => code::BRIDGE_UNAVAILABLE,
            Self::Bridge(BridgeFailure::Transport(_)) => code::BRIDGE_TRANSPORT,
            Self::Rejected(error) => error.code.as_str(),
        }
    }

    /// Exit code for the CLI: 3 when the bridge cannot be reached, else 1.
    pub fn exit_code(&self) -> i32 {
        if self.code() == code::BRIDGE_UNAVAILABLE {
            3
        } else {
            1
        }
    }

    /// The typed error, when the bridge produced one.
    pub fn bridge_error(&self) -> Option<&BridgeError> {
        match self {
            Self::Bridge(_) => None,
            Self::Rejected(error) => Some(error),
        }
    }

    /// Lines to print after the message, telling the agent what to do next.
    pub fn next_steps(&self) -> Vec<String> {
        match self {
            Self::Bridge(BridgeFailure::Unavailable(_)) => {
                vec!["Open the Autonomics desktop app; the bridge starts with it.".into()]
            }
            Self::Bridge(_) => Vec::new(),
            Self::Rejected(error) => error.next_steps.clone(),
        }
    }
}

/// Read and validate `<state_dir>/electron-browser.json`.
pub fn load_descriptor(state_dir: &Path) -> Result<BridgeDescriptor, BridgeFailure> {
    let path: PathBuf = state_dir.join(DESCRIPTOR_FILE);
    let bytes = std::fs::read(&path).map_err(|_| {
        BridgeFailure::Unavailable(format!("no desktop browser bridge at {}", path.display()))
    })?;
    let descriptor: BridgeDescriptor = serde_json::from_slice(&bytes).map_err(|_| {
        BridgeFailure::Unavailable("the desktop browser bridge descriptor is invalid".into())
    })?;
    if descriptor.protocol != PROTOCOL {
        return Err(BridgeFailure::Unavailable(format!(
            "the desktop browser bridge speaks protocol {} but this CLI speaks {PROTOCOL}; update whichever is older",
            descriptor.protocol
        )));
    }
    if descriptor.token.is_empty() || descriptor.port == 0 {
        return Err(BridgeFailure::Unavailable(
            "the desktop browser bridge descriptor is invalid".into(),
        ));
    }
    if !process_alive(descriptor.pid) {
        return Err(BridgeFailure::Unavailable(format!(
            "the desktop app that wrote the bridge descriptor (pid {}) is no longer running",
            descriptor.pid
        )));
    }
    Ok(descriptor)
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };

    // SAFETY: request only the right to wait on a non-inheritable handle.
    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    if handle.is_null() {
        return std::io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED as i32);
    }
    // SAFETY: OpenProcess returned an owned handle, valid throughout the wait.
    let process = unsafe { OwnedHandle::from_raw_handle(handle) };
    unsafe { WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_TIMEOUT }
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    // `kill(pid, 0)` signals nothing: it only reports whether the process exists.
    // EPERM still means it exists, owned by someone else.
    let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
    result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_descriptor_is_unavailable() {
        let directory = tempfile::tempdir().unwrap();
        let error = load_descriptor(directory.path()).unwrap_err();
        assert!(matches!(error, BridgeFailure::Unavailable(_)));
    }

    #[test]
    fn dead_or_mismatched_descriptor_is_unavailable() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(DESCRIPTOR_FILE);

        std::fs::write(&path, b"not json").unwrap();
        assert!(matches!(
            load_descriptor(directory.path()),
            Err(BridgeFailure::Unavailable(_))
        ));

        std::fs::write(
            &path,
            serde_json::to_vec(&json!({
                "protocol": PROTOCOL + 1, "port": 1234, "token": "t", "pid": std::process::id()
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(matches!(
            load_descriptor(directory.path()),
            Err(BridgeFailure::Unavailable(_))
        ));

        // pid 1 is init on Linux and launchd on macOS; a spawned child that has
        // been reaped is the portable way to name a dead pid.
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        std::fs::write(
            &path,
            serde_json::to_vec(&json!({
                "protocol": PROTOCOL, "port": 1234, "token": "t", "pid": pid
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(matches!(
            load_descriptor(directory.path()),
            Err(BridgeFailure::Unavailable(_))
        ));
    }

    #[test]
    fn live_descriptor_loads() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join(DESCRIPTOR_FILE),
            serde_json::to_vec(&json!({
                "protocol": PROTOCOL, "port": 1234, "token": "abc", "pid": std::process::id()
            }))
            .unwrap(),
        )
        .unwrap();
        let descriptor = load_descriptor(directory.path()).unwrap();
        assert_eq!((descriptor.port, descriptor.token.as_str()), (1234, "abc"));
    }

    /// Minimal bridge: answers each queued `(status, body)` in order.
    fn serve(responses: Vec<(u16, String)>) -> (u16, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (requests, received) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for (status, body) in responses {
                let Ok((mut stream, _)) = listener.accept() else {
                    return;
                };
                let mut buffer = [0_u8; 8192];
                let size = stream.read(&mut buffer).unwrap_or(0);
                let _ = requests.send(String::from_utf8_lossy(&buffer[..size]).into_owned());
                let head = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(body.as_bytes());
            }
        });
        (port, received)
    }

    fn client(port: u16) -> BrowserClient {
        BrowserClient {
            descriptor: BridgeDescriptor {
                protocol: PROTOCOL,
                port,
                token: "secret".into(),
                pid: 1,
            },
            http: reqwest::Client::builder().no_proxy().build().unwrap(),
            agent: "acp:session-1".into(),
        }
    }

    #[tokio::test]
    async fn command_sends_envelope_and_returns_result() {
        let (port, requests) = serve(vec![(
            200,
            r#"{"ok":true,"result":{"tabs":[]},"effects":{}}"#.into(),
        )]);
        let response = client(port)
            .execute("tab list", None, Value::Null, None, 15000)
            .await
            .unwrap();
        assert_eq!(response.result["tabs"], json!([]));
        let request = requests.recv().unwrap();
        assert!(
            request.starts_with("POST /v1/command HTTP/1.1"),
            "{request}"
        );
        assert!(
            request.contains("authorization: Bearer secret"),
            "{request}"
        );
        assert!(
            request.contains(r#""agent":"acp:session-1","command":"tab list","timeoutMs":15000}"#),
            "{request}"
        );
    }

    #[tokio::test]
    async fn command_failure_maps_to_typed_error() {
        let (port, _) = serve(vec![(200, r#"{"ok":false,"error":{"code":"browser_not_shared","message":"Share the tab.","nextSteps":["Ask the user."]}}"#.into())]);
        let error = client(port)
            .execute("read", None, Value::Null, None, 15000)
            .await
            .unwrap_err();
        assert_eq!(error.exit_code(), 1);
        assert_eq!(error.bridge_error().unwrap().code, "browser_not_shared");
        assert_eq!(error.next_steps(), ["Ask the user."]);
    }

    #[tokio::test]
    async fn rejected_token_and_garbage_are_failures() {
        let (port, _) = serve(vec![(
            403,
            r#"{"ok":false,"error":{"code":"bridge_unavailable","message":"denied"}}"#.into(),
        )]);
        let error = client(port)
            .execute("read", None, Value::Null, None, 15000)
            .await
            .unwrap_err();
        assert_eq!(error.exit_code(), 3);

        let (port, _) = serve(vec![(500, "<html>boom</html>".into())]);
        let error = client(port)
            .execute("read", None, Value::Null, None, 15000)
            .await
            .unwrap_err();
        assert_eq!(error.exit_code(), 1);

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let error = client(port)
            .execute("read", None, Value::Null, None, 15000)
            .await
            .unwrap_err();
        assert_eq!(error.exit_code(), 3);
    }
}

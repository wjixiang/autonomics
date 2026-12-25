//! End-to-end CLI tests for `autonomics browser` using the compiled binary.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Output};

fn browser_command(args: &[&str], state_dir: &Path, session: Option<&str>) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_autonomics"));
    command
        .args(["browser"])
        .args(args)
        .env("AUTONOMICS_STATE_DIR", state_dir)
        .env_remove("AUTONOMICS_SESSION_ID");
    if let Some(session) = session {
        command.env("AUTONOMICS_SESSION_ID", session);
    }
    command.output().expect("run autonomics browser")
}

/// Serve queued `(status, body)` JSON responses on a local loopback port.
fn mock_bridge(responses: Vec<(u16, String)>) -> (u16, std::sync::mpsc::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for (status, body) in responses {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let mut buffer = [0_u8; 8192];
            let size = stream.read(&mut buffer).unwrap_or(0);
            let _ = tx.send(String::from_utf8_lossy(&buffer[..size]).into_owned());
            let head = format!(
                "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(body.as_bytes());
        }
    });
    (port, rx)
}

#[test]
fn browser_guide_needs_no_bridge() {
    let state = tempfile::tempdir().unwrap();
    for (topic, marker) in [
        ("commands", "browser_not_shared"),
        ("troubleshooting", "bridge_unavailable"),
    ] {
        let child = browser_command(&["guide", "--topic", topic], state.path(), None);
        assert!(
            child.status.success(),
            "{}",
            String::from_utf8_lossy(&child.stderr)
        );
        assert!(String::from_utf8_lossy(&child.stdout).contains(marker));
    }
    let both = browser_command(&["guide"], state.path(), None);
    assert!(both.status.success());
    let text = String::from_utf8_lossy(&both.stdout);
    assert!(
        text.contains("`autonomics browser <command>`") && text.contains("## The user is watching")
    );
}

#[test]
fn browser_exit_codes_without_bridge() {
    let state = tempfile::tempdir().unwrap();
    let stderr = |child: &Output| String::from_utf8_lossy(&child.stderr).into_owned();

    // No identity: a usage error, exit 2.
    let child = browser_command(&["status"], state.path(), None);
    assert_eq!(child.status.code(), Some(2), "{}", stderr(&child));

    // Identity but no descriptor: bridge_unavailable, exit 3.
    let session = "11111111-2222-3333-4444-555555555555";
    let child = browser_command(&["status"], state.path(), Some(session));
    assert_eq!(child.status.code(), Some(3), "{}", stderr(&child));
    assert!(stderr(&child).contains("bridge_unavailable"));
    assert!(stderr(&child).contains("next: Open the Autonomics desktop app"));
    assert!(child.stdout.is_empty(), "errors never go to stdout");

    // A descriptor from a process that has exited is also unavailable.
    let mut dead = Command::new("true").spawn().unwrap();
    let pid = dead.id();
    dead.wait().unwrap();
    std::fs::write(
        state.path().join("electron-browser.json"),
        format!(r#"{{"protocol":1,"port":1,"token":"stale","pid":{pid}}}"#),
    )
    .unwrap();
    let child = browser_command(&["tab", "list", "--agent", "/root/a"], state.path(), None);
    assert_eq!(child.status.code(), Some(3), "{}", stderr(&child));
}

#[test]
fn browser_commands_talk_to_bridge() {
    let state = tempfile::tempdir().unwrap();
    let (port, requests) = mock_bridge(vec![
        (
            200,
            r#"{"ok":true,"result":{"url":"https://example.com/","title":"Example","page":"tab-1","revision":3,"nodes":[{"role":"button","name":"Go","ref":"e1"}],"truncated":false,"framesIncluded":false},"effects":{}}"#.into(),
        ),
        (
            200,
            r#"{"ok":false,"error":{"code":"browser_not_shared","message":"No browser tab is shared.","nextSteps":["Share a tab."]}}"#.into(),
        ),
    ]);
    std::fs::write(
        state.path().join("electron-browser.json"),
        format!(
            r#"{{"protocol":1,"port":{port},"token":"tok","pid":{}}}"#,
            std::process::id()
        ),
    )
    .unwrap();

    let session = "11111111-2222-3333-4444-555555555555";
    let child = browser_command(&["snapshot", "-i"], state.path(), Some(session));
    assert!(
        child.status.success(),
        "{}",
        String::from_utf8_lossy(&child.stderr)
    );
    let stdout = String::from_utf8_lossy(&child.stdout);
    assert!(stdout.contains("https://example.com/"), "{stdout}");
    assert!(stdout.contains("- button \"Go\" [ref=e1]"), "{stdout}");
    let request = requests.recv().unwrap();
    assert!(request.contains("\"interactive\":true"), "{request}");

    let child = browser_command(&["read"], state.path(), Some(session));
    assert_eq!(child.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&child.stderr);
    assert!(stderr.contains("browser_not_shared"), "{stderr}");
    assert!(stderr.contains("next: Share a tab."), "{stderr}");
    assert!(child.stdout.is_empty());
}

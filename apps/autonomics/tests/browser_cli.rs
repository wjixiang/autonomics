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

#[test]
fn browser_m1_actions_and_stdin_fill() {
    use std::process::Stdio;

    let state = tempfile::tempdir().unwrap();
    let (port, requests) = mock_bridge(vec![
        (
            200,
            r#"{"ok":true,"result":{"page":"tab-1","clicked":"e3"},"effects":{"url":"https://example.com/next","page":"changed"}}"#.into(),
        ),
        (
            200,
            r#"{"ok":true,"result":{"page":"tab-1","filled":"e4"},"effects":{"page":"changed"}}"#.into(),
        ),
        (
            200,
            r#"{"ok":true,"result":{"page":"tab-1","scrolled":250},"effects":{"page":"unchanged"}}"#.into(),
        ),
        (
            200,
            r#"{"ok":true,"result":{"closed":"tab-9"},"effects":{}}"#.into(),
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

    let click = browser_command(&["click", "@e3"], state.path(), Some(session));
    assert!(
        click.status.success(),
        "{}",
        String::from_utf8_lossy(&click.stderr)
    );
    let click_out = String::from_utf8_lossy(&click.stdout);
    assert!(click_out.contains("Clicked @e3"), "{click_out}");
    assert!(
        click_out.contains("url: https://example.com/next"),
        "{click_out}"
    );
    assert!(click_out.contains("page: changed"), "{click_out}");
    let req1 = requests.recv().unwrap();
    assert!(req1.contains(r#""command":"click""#), "{req1}");

    // `fill --value-stdin` strips a single trailing newline and never exposes secrets in argv.
    let mut fill_proc = Command::new(env!("CARGO_BIN_EXE_autonomics"))
        .args(["browser", "fill", "@e4", "--value-stdin"])
        .env("AUTONOMICS_STATE_DIR", state.path())
        .env("AUTONOMICS_SESSION_ID", session)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    fill_proc
        .stdin
        .take()
        .unwrap()
        .write_all(b"top-secret\n")
        .unwrap();
    let fill = fill_proc.wait_with_output().unwrap();
    assert!(
        fill.status.success(),
        "{}",
        String::from_utf8_lossy(&fill.stderr)
    );
    let req2 = requests.recv().unwrap();
    assert!(req2.contains(r#""command":"fill""#), "{req2}");
    assert!(req2.contains(r#""value":"top-secret""#), "{req2}");

    let scroll = browser_command(
        &["scroll", "--direction", "down", "--amount", "250"],
        state.path(),
        Some(session),
    );
    assert!(scroll.status.success());
    let req3 = requests.recv().unwrap();
    assert!(req3.contains(r#""direction":"down""#), "{req3}");
    assert!(req3.contains(r#""amount":250"#), "{req3}");

    let close = browser_command(&["tab", "close", "tab-9"], state.path(), Some(session));
    assert!(close.status.success());
    assert!(String::from_utf8_lossy(&close.stdout).contains("Closed tab tab-9"));
    let req4 = requests.recv().unwrap();
    assert!(req4.contains(r#""command":"tab close""#), "{req4}");
    assert!(req4.contains(r#""page":"tab-9""#), "{req4}");
}

#[test]
fn browser_m2_screenshot_wait_dialog_and_console() {
    let state = tempfile::tempdir().unwrap();
    let out_file = state.path().join("shot.png");
    let (port, requests) = mock_bridge(vec![
        (
            200,
            // Base64 of "\x89PNG" is "iVBORw=="
            r#"{"ok":true,"result":{"page":"tab-1","url":"https://example.com/","title":"Ex","mimeType":"image/png","bytes":4,"dataBase64":"iVBORw=="},"effects":{}}"#.into(),
        ),
        (
            200,
            r#"{"ok":true,"result":{"page":"tab-1","url":"https://example.com/","title":"Ex","matched":true},"effects":{}}"#.into(),
        ),
        (
            200,
            r#"{"ok":true,"result":{"page":"tab-1","action":"accept","dialog":{"type":"prompt","message":"Name?"}},"effects":{"page":"changed"}}"#.into(),
        ),
        (
            200,
            r#"{"ok":true,"result":{"page":"tab-1","entries":[{"level":"error","text":"boom","timestamp":1}]},"effects":{}}"#.into(),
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

    let shot = browser_command(
        &["screenshot", "--out", out_file.to_str().unwrap()],
        state.path(),
        Some(session),
    );
    assert!(
        shot.status.success(),
        "{}",
        String::from_utf8_lossy(&shot.stderr)
    );
    let shot_out = String::from_utf8_lossy(&shot.stdout);
    assert!(shot_out.contains("Saved screenshot:"), "{shot_out}");
    assert_eq!(std::fs::read(&out_file).unwrap(), b"\x89PNG");
    assert!(
        requests
            .recv()
            .unwrap()
            .contains(r#""command":"screenshot""#)
    );

    let wait = browser_command(&["wait", "--text", "Done"], state.path(), Some(session));
    assert!(wait.status.success());
    assert!(String::from_utf8_lossy(&wait.stdout).contains("Condition met"));
    assert!(requests.recv().unwrap().contains(r#""text":"Done""#));

    let dialog = browser_command(
        &["dialog", "accept", "--text", "Alice"],
        state.path(),
        Some(session),
    );
    assert!(dialog.status.success());
    assert!(String::from_utf8_lossy(&dialog.stdout).contains("Accepted dialog"));
    let req3 = requests.recv().unwrap();
    assert!(req3.contains(r#""command":"dialog accept""#), "{req3}");
    assert!(req3.contains(r#""text":"Alice""#), "{req3}");

    let console = browser_command(&["console", "--limit", "5"], state.path(), Some(session));
    assert!(console.status.success());
    let console_out = String::from_utf8_lossy(&console.stdout);
    assert!(console_out.contains("[error] boom"), "{console_out}");
    assert!(requests.recv().unwrap().contains(r#""limit":5"#));
}

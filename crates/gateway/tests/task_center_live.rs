//! Opt-in task center acceptance with real ACP, isolated storage and a gateway restart.
//! Build the GUI first, then run cargo test -p gateway --locked --test task_center_live -- --ignored --nocapture.
use gateway::testing::{TestGateway, start_test_gateway};
use std::{path::Path, time::Duration};
use tokio::process::Command;

async fn browser(daemon: &TestGateway, phase: &str) -> bool {
    let mut command = Command::new("node");
    command
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/gui"))
        .arg("tests/task-center-live.mjs")
        .arg(phase)
        .env(
            "AUTONOMICS_TASK_LIVE_GATEWAY",
            format!("http://{}", daemon.addr),
        )
        .env("AUTONOMICS_TASK_LIVE_TOKEN", &daemon.token)
        .kill_on_drop(true);
    matches!(tokio::time::timeout(Duration::from_secs(450), command.status()).await, Ok(Ok(exit)) if exit.success())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires authenticated real ACP and Playwright Chromium, consumes model quota"]
async fn task_center_live() {
    let daemon = start_test_gateway().await;
    if !browser(&daemon, "execute").await {
        daemon.stop().await;
        panic!("live task execution failed");
    }
    // The task evidence must outlive even a deleted session.
    for session in daemon.acp.list_sessions().await.unwrap() {
        daemon.acp.delete_session(&session.id).await.unwrap();
    }
    let daemon = daemon.restart_after(Duration::ZERO).await;
    let passed = browser(&daemon, "review").await;
    daemon.stop().await;
    assert!(passed, "live task review failed");
}

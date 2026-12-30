//! Gateway-owned runs with a deterministic external ACP process.
#![cfg(unix)]

use gateway::testing::{TEST_TIMEOUT, TestGateway, start_test_gateway};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use uuid::Uuid;

async fn fixture(daemon: &TestGateway) -> Value {
    let script = r#"
        read -r init
        if test -f "$PROBE/hold"; then
            touch "$PROBE/starting"
            while test -f "$PROBE/hold"; do sleep 0.02; done
        fi
        echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
        read -r new
        echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"task","models":{"currentModelId":"test-model","availableModels":[{"modelId":"test-model","name":"Test"}]}}}'
        read -r prompt || exit 0
        case "$prompt" in
            *TASK_GOAL_CHECK_V1*|*TASK_PLAN_V1*)
                # Material-only requests may not write to the project or ACP home.
                if touch "$PROBE/escaped" 2>/dev/null; then exit 1; fi
                case "$prompt" in *hold-check*) while ! test -f "$PROBE/check-release"; do sleep 0.02; done ;; esac
                case "$prompt" in
                    *TASK_PLAN_V1*) answer='## Regression plan' ;;
                    *final-deliverable*) answer='{\"verdict\":\"met\",\"reason\":\"verified\",\"evidence\":\"final-deliverable\"}' ;;
                    *bad-evidence*) answer='{\"verdict\":\"met\",\"reason\":\"verified\",\"evidence\":\"invented\"}' ;;
                    *) answer='{\"verdict\":\"continue\",\"reason\":\"incomplete\",\"unmet\":[\"finish\"],\"next_step\":\"finish the document\"}' ;;
                esac
                printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"'"$answer"'"}}}}'
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
                cat >/dev/null
                exit 0 ;;
        esac
        touch "$PROBE/submitted"
        case "$prompt" in
            *tree-once*)
                printf '%s\n' "$prompt" >> "$PROBE/tree-turns"
                echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"final-deliverable"}}}}'
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
                ;;
            *goal-stall*)
                for n in 3 4 5 6; do
                    printf '%s\n' "$prompt" >> "$PROBE/goal-turns"
                    echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"unchanged"}}}}'
                    echo '{"jsonrpc":"2.0","id":'"$n"',"result":{"stopReason":"end_turn"}}'
                    read -r prompt || exit 0
                done ;;
            *mode-switch*)
                while ! test -f "$PROBE/release"; do sleep 0.02; done
                for n in 3 4 5 6; do
                    printf '%s\n' "$prompt" >> "$PROBE/mode-prompts"
                    echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"final-deliverable"}}}}'
                    echo '{"jsonrpc":"2.0","id":'"$n"',"result":{"stopReason":"end_turn"}}'
                    read -r prompt || exit 0
                done ;;
            *"Plan the report"*|*goal-example*)
                n=3
                case "$prompt" in
                    *"Plan the report"*)
                        printf '%s\n' "$prompt" > "$PROBE/plan-prompt"
                        echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Live report plan"}}}}'
                        echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
                        read -r prompt || exit 0
                        n=4 ;;
                esac
                printf '%s\n' "$prompt" >> "$PROBE/goal-turns"
                echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"plan","entries":[{"content":"Write draft","status":"completed"},{"content":"Verify","status":"in_progress"}]}}}'
                echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"first draft"}}}}'
                echo '{"jsonrpc":"2.0","id":'"$n"',"result":{"stopReason":"end_turn"}}'
                read -r prompt || exit 0
                printf '%s\n' "$prompt" >> "$PROBE/goal-turns"
                echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"final-deliverable"}}}}'
                echo '{"jsonrpc":"2.0","id":'"$((n+1))"',"result":{"stopReason":"end_turn"}}'
                ;;
            *resume_verified_work*)
                printf '%s\n' "$prompt" >> "$PROBE/recovery"
                while ! test -f "$PROBE/release"; do sleep 0.02; done
                echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"resumed report"}}}}'
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
                ;;
            *fail_interrupted*)
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"max_turn_requests"}}'
                ;;
            *multi_begin*)
                while ! test -f "$PROBE/release"; do sleep 0.02; done
                for n in 3 4 5 6 7; do
                    printf '%s\n' "$prompt" >> "$PROBE/multi"
                    reason=end_turn
                    if test "$n" -eq 7; then reason=cancelled; fi
                    echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"tool_call","toolCallId":"change","kind":"edit","status":"completed","content":[{"type":"diff","path":"result.md","oldText":"old","newText":"revision-'"$n"'"}],"rawOutput":"private log"}}}'
                    echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"report-'"$n"'"}}}}'
                    echo '{"jsonrpc":"2.0","id":'"$n"',"result":{"stopReason":"'"$reason"'"}}'
                    read -r prompt || exit 0
                done
                ;;
            *ask_twice*)
                echo '{"jsonrpc":"2.0","id":"permission","method":"session/request_permission","params":{"sessionId":"task","toolCall":{"toolCallId":"tc","title":"Run tests","kind":"execute"},"options":[{"optionId":"allow","name":"Allow once","kind":"allow_once"}]}}'
                read -r answer
                case "$answer" in
                    *'"optionId":"allow"'* ) ;;
                    *'"cancelled"'* )
                        echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'
                        cat >/dev/null
                        exit 0 ;;
                    *) exit 1 ;;
                esac
                echo '{"jsonrpc":"2.0","id":"ask","method":"elicitation/create","params":{"sessionId":"task","mode":"form","message":"Which tests?","requestedSchema":{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}}}'
                read -r answer
                case "$answer" in *'"answer":"unit"'* ) ;; *) exit 1 ;; esac
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
                ;;
            *wait_for_cancel*)
                read -r cancel
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'
                ;;
            *unknown_reason*)
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"unrecognized"}}'
                ;;
            *)
                # A parallel session waiting for cancellation must not overwrite this report's prompt.
                printf '%s' "$prompt" > "$PROBE/last-prompt"
                echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"task","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"report"}}}}'
                echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
                ;;
        esac
        cat >/dev/null
    "#;
    let harness = daemon
        .acp
        .create_harness(
            &serde_json::from_value(json!({
                "name":"tasks", "command":"sh","args":["-c",script],
                "env":{"PROBE":daemon.acp.home_dir()}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let workspace = daemon
        .acp
        .workspaces()
        .create(&serde_json::from_value(json!({"name":"Tasks"})).unwrap())
        .await
        .unwrap();
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let parent = Uuid::new_v4();
    send(
        http.put(format!("{base}/projects")).json(&json!({
            "revision":0,"projects":[{"id":"p","name":"Project","workspaceId":workspace.id}]
        })),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    send(
        http.put(format!("{base}/tasks/{parent}")).json(&json!({
            "project_id":"p","description":"Research"
        })),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    json!({"description":"prepare report","harness_id":harness.id,"workspace_id":workspace.id,"parent_id":parent})
}

async fn wait(daemon: &TestGateway, url: &str, status: &str) -> Value {
    let http = Client::new();
    tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let task: Value = http
                .get(url)
                .bearer_auth(&daemon.token)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            if task["current"]["status"] == status {
                return task;
            }
            assert!(
                matches!(task["status"].as_str(), Some("todo" | "in_progress")),
                "{task}"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn return_reuses_original_session_and_dispatches_feedback_once() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let url = format!("http://{}/api/v1/tasks/{}", daemon.addr, Uuid::new_v4());
    let http = Client::new();
    let token = &daemon.token;
    send(http.put(&url).json(&input), token, StatusCode::OK).await;
    let first = wait(&daemon, &url, "succeeded").await;
    let run = &first["current"];
    let session = run["binding"]["session_id"].as_str().unwrap();
    let feedback = "Recheck the frozen sample 7231";
    let review = |task: &Value, decision: &str| {
        let run = task["current"]["id"].as_str().unwrap();
        http.post(format!("{url}/runs/{run}/review")).json(&json!({
            "decision":decision, "version":task["version"], "note":feedback,"redispatch":true
        }))
    };
    send(review(&first, "accept"), token, StatusCode::BAD_REQUEST).await;
    let queued = send(review(&first, "return"), token, StatusCode::OK).await;
    assert_eq!(queued["current"]["status"], "queued");
    assert_eq!(queued["current"]["claimed_session_id"], session);
    send(review(&first, "return"), token, StatusCode::CONFLICT).await;
    let second = wait(&daemon, &url, "succeeded").await;
    assert_eq!(second["history"].as_array().unwrap().len(), 1);
    assert_eq!(second["history"][0]["review"]["note"], feedback);
    assert_eq!(second["history"][0]["review"]["decision"], "return");
    let revised = &second["current"];
    assert_eq!(revised["attempt"], 2);
    assert_eq!(revised["binding"]["session_id"], session);
    assert_ne!(revised["binding"]["turn_id"], run["binding"]["turn_id"]);
    assert_eq!(revised["task_context"]["revision"]["run_id"], run["id"]);
    assert_eq!(daemon.acp.list_sessions().await.unwrap().len(), 1);
    let prompt = std::fs::read_to_string(daemon.acp.home_dir().join("last-prompt")).unwrap();
    assert!(prompt.contains(feedback), "{prompt}");
    daemon.acp.delete_session(session).await.unwrap();
    send(review(&second, "return"), token, StatusCode::CONFLICT).await;
    assert_eq!(wait(&daemon, &url, "succeeded").await, second);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn review_notes_are_optional_for_redispatch_and_approval_but_evidence_is_required() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let url = format!("http://{}/api/v1/tasks/{}", daemon.addr, Uuid::new_v4());
    let http = Client::new();
    let token = &daemon.token;
    send(http.put(&url).json(&input), token, StatusCode::OK).await;
    let first = wait(&daemon, &url, "succeeded").await;
    let review = |task: &Value, mut body: Value| {
        let run = task["current"]["id"].as_str().unwrap();
        body["version"] = task["version"].clone();
        http.post(format!("{url}/runs/{run}/review")).json(&body)
    };
    send(
        review(
            &first,
            json!({"decision":"accept","note":null,"evidence":"  "}),
        ),
        token,
        StatusCode::BAD_REQUEST,
    )
    .await;
    send(
        review(
            &first,
            json!({"decision":"return","note":" \n ","redispatch":true}),
        ),
        token,
        StatusCode::OK,
    )
    .await;
    let second = wait(&daemon, &url, "succeeded").await;
    assert_eq!(second["history"][0]["review"]["note"], "");
    assert_eq!(
        second["current"]["binding"]["session_id"],
        first["current"]["binding"]["session_id"]
    );
    assert_eq!(second["current"]["task_context"]["revision"]["note"], "");
    let accepted = send(
        review(&second, json!({"decision":"accept"})),
        token,
        StatusCode::OK,
    )
    .await;
    let record = &accepted["current"]["review"];
    assert_eq!(record["note"], "");
    assert_eq!(record["evidence"], "report");
    assert_eq!(record["reviewer"], "user:local");
    assert_eq!(accepted["status"], "done");
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_put_runs_once_and_retains_result_without_session() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let url = format!("http://{}/api/v1/tasks/{}", daemon.addr, Uuid::new_v4());
    let http = Client::new();
    let put = || {
        http.put(&url)
            .bearer_auth(&daemon.token)
            .json(&input)
            .send()
    };
    let (a, b) = tokio::join!(put(), put());
    for response in [a, b] {
        response.unwrap().error_for_status().unwrap();
    }
    let task = wait(&daemon, &url, "succeeded").await;
    assert_eq!(task["project_id"], "p");
    assert_eq!(task["status"], "in_review");
    let run = &task["current"];
    assert_eq!(run["result"]["assistant_text"], "report");
    assert_eq!(run["model"], "test-model");
    let sessions = daemon.acp.list_sessions().await.unwrap();
    assert_eq!(sessions.len(), 1);
    let session = &sessions[0].id;
    assert_eq!(run["binding"]["session_id"], *session);
    let detail = daemon.acp.get_session(session).await.unwrap();
    assert!(detail.events.iter().any(|event| event.kind == "turn_end"
        && event.turn_id.as_deref() == run["binding"]["turn_id"].as_str()));
    daemon.acp.delete_session(session).await.unwrap();
    assert_eq!(wait(&daemon, &url, "succeeded").await, task);
    let mut changed = input;
    changed["description"] = json!("other");
    assert_eq!(
        http.put(&url)
            .bearer_auth(&daemon.token)
            .json(&changed)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancellation_and_retry_preserve_history_and_leave_parallel_tasks_running() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    input["description"] = json!("wait_for_cancel");
    let base = format!("http://{}/api/v1/tasks", daemon.addr);
    let url = format!("{base}/{}", Uuid::new_v4());
    let other_url = format!("{base}/{}", Uuid::new_v4());
    let http = Client::new();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    ok(http.put(&url).json(&input)).await;
    let task = wait(&daemon, &url, "running").await;
    let run = task["current"]["id"].as_str().unwrap();
    ok(http.put(&other_url).json(&input)).await;
    let other = wait(&daemon, &other_url, "running").await;
    assert_ne!(
        task["current"]["binding"]["session_id"],
        other["current"]["binding"]["session_id"]
    );
    let cancel = |url: &str, run: &str| http.post(format!("{url}/runs/{run}/cancel"));
    ok(cancel(&url, run)).await;
    let cancelled = wait(&daemon, &url, "cancelled").await;
    assert!(cancelled["current"]["cancel_requested_at"].is_number());
    ok(http.post(format!("{url}/runs/{run}/retry"))).await;
    let retry = wait(&daemon, &url, "running").await;
    assert_eq!(retry["history"][0], cancelled["current"]);
    assert_eq!(retry["current"]["attempt"], 2);
    send(cancel(&url, run), &daemon.token, StatusCode::CONFLICT).await;
    ok(cancel(&url, retry["current"]["id"].as_str().unwrap())).await;
    wait(&daemon, &url, "cancelled").await;
    assert_eq!(ok(http.get(&other_url)).await, other);
    ok(cancel(&other_url, other["current"]["id"].as_str().unwrap())).await;
    wait(&daemon, &other_url, "cancelled").await;
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn interrupted_attempt_can_resume_in_its_own_session_after_restart() {
    for (description, status) in [
        ("unknown_reason", "unknown"),
        ("fail_interrupted", "failed"),
    ] {
        let daemon = start_test_gateway().await;
        let mut input = fixture(&daemon).await;
        input["description"] = json!(description);
        let id = Uuid::new_v4();
        let http = Client::new();
        let url = format!("http://{}/api/v1/tasks/{id}", daemon.addr);
        send(http.put(&url).json(&input), &daemon.token, StatusCode::OK).await;
        let first = wait(&daemon, &url, status).await;
        let run_id = first["current"]["id"].as_str().unwrap();
        let original = &first["current"]["binding"];
        let session = original["session_id"].as_str().unwrap();

        let daemon = daemon.restart_after(std::time::Duration::ZERO).await;
        let base = format!("http://{}/api/v1", daemon.addr);
        let url = format!("{base}/tasks/{id}");
        let token = &daemon.token;
        daemon.acp.start_session(session).await.unwrap();
        assert_eq!(wait(&daemon, &url, status).await, first);
        // Recovery must explicitly target the interrupted attempt after restart.
        let message = json!({"text":"resume_verified_work",
            "task_target":{"project_id":"p","task_id":id,"run_id":run_id}});
        let receipt = send(
            http.post(format!("{base}/acp/sessions/{session}/prompt"))
                .json(&message),
            token,
            StatusCode::ACCEPTED,
        )
        .await;
        let running = wait(&daemon, &url, "running").await;
        assert_eq!(running["status"], "in_progress");
        assert_eq!(running["current"]["binding"]["turn_id"], receipt["turn_id"]);
        std::fs::write(daemon.acp.home_dir().join("release"), "").unwrap();
        let task = wait(&daemon, &url, "succeeded").await;
        let run = &task["current"];
        assert_eq!(task["status"], "in_review");
        assert_eq!(run["id"], run_id);
        assert_eq!(run["attempt"], 1);
        assert_eq!(run["turns"].as_array().unwrap().len(), 2);
        assert_eq!(run["turns"][0]["turn_id"], original["turn_id"]);
        assert_eq!(run["turns"][0]["status"], status);
        assert_eq!(run["turns"][1]["origin"], "recovery");
        assert_eq!(run["candidate_turn_id"], receipt["turn_id"]);
        assert_eq!(run["result"]["assistant_text"], "resumed report");
        let turn = receipt["turn_id"].as_str().unwrap();
        let detail = send(
            http.get(format!("{url}/runs/{run_id}/turns/{turn}")),
            token,
            StatusCode::OK,
        )
        .await;
        assert_eq!(
            detail["task_context"]["recovery"]["turn_id"],
            original["turn_id"]
        );
        assert_eq!(detail["task_context"]["recovery"]["status"], status);
        let wire = std::fs::read_to_string(daemon.acp.home_dir().join("recovery")).unwrap();
        assert_eq!(wire.lines().count(), 1);
        assert!(wire.contains("Check existing changes"));
        assert_eq!(daemon.acp.list_sessions().await.unwrap().len(), 1);
        daemon.stop().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn retrying_unknown_outcome_requires_explicit_reconciliation() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    input["description"] = json!("unknown_reason");
    let url = format!("http://{}/api/v1/tasks/{}", daemon.addr, Uuid::new_v4());
    let http = Client::new();
    http.put(&url)
        .bearer_auth(&daemon.token)
        .json(&input)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let task = wait(&daemon, &url, "unknown").await;
    assert_eq!(task["status"], "blocked");
    let run = task["current"]["id"].as_str().unwrap();
    let session = task["current"]["binding"]["session_id"].as_str().unwrap();
    tokio::time::timeout(TEST_TIMEOUT, async {
        while daemon.acp.get_session(session).await.unwrap().summary.live {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let receipt = send(
        http.post(format!(
            "http://{}/api/v1/acp/sessions/{session}/prompt",
            daemon.addr
        ))
        .json(&json!({"text":"independent question"})),
        &daemon.token,
        StatusCode::ACCEPTED,
    )
    .await;
    let turn = receipt["turn_id"].as_str().unwrap();
    tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let detail = daemon.acp.get_session(session).await.unwrap();
            if detail
                .events
                .iter()
                .any(|e| e.turn_id.as_deref() == Some(turn) && e.kind == "turn_end")
                && daemon.acp.idle_work_session(session).await.is_ok()
            {
                assert!(
                    detail
                        .events
                        .iter()
                        .any(|e| e.turn_id.as_deref() == Some(turn)
                            && e.kind == "user_prompt"
                            && e.payload["skip_task"] == true)
                );
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    send(
        http.post(format!("{url}/runs/{run}/recover-turn"))
            .json(&json!({"version":task["version"], "session_id":session,"turn_id":turn})),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(wait(&daemon, &url, "unknown").await, task);
    let action = |name: &str| {
        http.post(format!("{url}/runs/{run}/{name}"))
            .bearer_auth(&daemon.token)
    };
    assert_eq!(
        action("retry").send().await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let note = json!({"confirmed_stopped":true,"note":"checked output and process"});
    let resolved: Value = action("reconcile")
        .json(&note)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resolved["current"]["status"], "abandoned");
    assert_eq!(resolved["current"]["reconciliation"], note["note"]);
    assert_eq!(resolved["current"]["result"]["stop_reason"], "unrecognized");
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelling_during_startup_never_sends_the_prompt() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let probe = daemon.acp.home_dir();
    std::fs::write(probe.join("hold"), "").unwrap();
    let url = format!("http://{}/api/v1/tasks/{}", daemon.addr, Uuid::new_v4());
    let http = Client::new();
    let task: Value = http
        .put(&url)
        .bearer_auth(&daemon.token)
        .json(&input)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let run = task["current"]["id"].as_str().unwrap();
    tokio::time::timeout(TEST_TIMEOUT, async {
        while !probe.join("starting").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        http.post(format!("{url}/runs/{run}/cancel"))
            .bearer_auth(&daemon.token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        std::fs::remove_file(probe.join("hold")).unwrap();
        while !daemon.acp.list_sessions().await.unwrap().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert!(!probe.join("submitted").exists());
    wait(&daemon, &url, "cancelled").await;
    daemon.stop().await;
}

async fn send(request: reqwest::RequestBuilder, token: &str, expected: StatusCode) -> Value {
    let response = request.bearer_auth(token).send().await.unwrap();
    let status = response.status();
    let body = response.text().await.unwrap();
    assert_eq!(status, expected, "{body}");
    serde_json::from_str(&body).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn parent_approval_and_child_completion_roll_up_in_either_order() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let base = format!("http://{}/api/v1/tasks", daemon.addr);
    for children_first in [true, false] {
        let [parent, child, dependent] = std::array::from_fn(|_| Uuid::new_v4());
        let url = format!("{base}/{parent}");
        ok(http.put(&url).json(&input)).await;
        wait(&daemon, &url, "succeeded").await;
        ok(http.put(format!("{base}/{child}")).json(&json!({
            "parent_id":parent, "title":"Check the appendix"
        })))
        .await;
        let next = format!("{base}/{dependent}");
        let blocked = ok(http.put(&next).json(&json!({
            "project_id":"p", "title":"Publish", "depends_on":[parent]
        })))
        .await;
        assert_eq!(blocked["status"], "blocked");
        let finish_child = || {
            http.post(format!("{base}/{child}/actions"))
                .json(&json!({"version":1,"action":{"kind":"complete"}}))
        };
        if children_first {
            ok(finish_child()).await;
        }
        let pending = ok(http.get(&url)).await;
        assert_eq!(pending["attention"], "review");
        accept_member(&daemon, &url, &pending).await;
        if !children_first {
            let waiting = ok(http.get(&url)).await;
            assert_eq!(waiting["status"], "in_progress");
            assert!(waiting["attention"].is_null());
            assert_eq!(ok(http.get(&next)).await["status"], "blocked");
            ok(finish_child()).await;
        }
        let done = ok(http.get(&url)).await;
        assert_eq!(done["current"]["review"]["decision"], "accept");
        assert_eq!(done["progress"], json!({"done":1, "total":1}));
        assert_eq!(done["status"], "done");
        assert!(done["attention"].is_null());
        assert_eq!(ok(http.get(&next)).await["status"], "todo");
    }
    // A grouping task has no execution result to approve and still needs confirmation.
    let root = ok(http.get(format!("{base}/{}", input["parent_id"].as_str().unwrap()))).await;
    assert_eq!(root["progress"], json!({"done":2, "total":2}));
    assert_eq!(root["status"], "in_review");
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn parent_review_and_handoff_survive_session_deletion() {
    let daemon = start_test_gateway().await;
    let http = Client::new();
    let token = &daemon.token;
    let base = format!("http://{}/api/v1", daemon.addr);
    let parent_id = Uuid::new_v4();
    let parent = format!("{base}/tasks/{parent_id}");
    let task_id = Uuid::new_v4();
    let task = format!("{base}/tasks/{task_id}");
    let ok = |request| send(request, token, StatusCode::OK);
    let conflict = |request| send(request, token, StatusCode::CONFLICT);
    let command = |version: u64, action: Value| {
        http.post(format!("{parent}/actions"))
            .json(&json!({"version":version,"action":action}))
    };
    let close = || json!({"kind":"complete"});
    let definition = json!({
        "project_id":"p","description":"verify report", "constraints":["preserve configuration"]
    });
    let mut input = fixture(&daemon).await;
    ok(http.put(&parent).json(&definition)).await;
    let other = daemon
        .acp
        .create_harness(
            &serde_json::from_value(json!({
                "name":"second", "command":"sh","args":["-c",r#"
            read -r init
            echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
            read -r new
            echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"second"}}'
            read -r prompt
            printf '%s' "$prompt" > "$CAPTURE"
            echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
            cat >/dev/null
        "#], "env":{"CAPTURE":daemon.acp.home_dir().join("handoff")}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    input["parent_id"] = json!(parent_id);
    input["allowed_harness_ids"] = json!([other.id]);
    ok(http.put(&task).json(&input)).await;
    let first = wait(&daemon, &task, "succeeded").await;
    let first_id = first["current"]["id"].as_str().unwrap();
    let run = format!("{task}/runs/{first_id}");
    conflict(command(1, close())).await;
    let returned = ok(http.post(format!("{run}/review")).json(&json!({
        "version":first["version"],"decision":"return","reviewer":"session:pretend","note":"private review"
    })))
    .await;
    assert_eq!(returned["status"], "blocked");
    assert_eq!(returned["current"]["review"]["reviewer"], "user:local");
    let checkpoint = |version: &Value| {
        http.put(format!("{run}/checkpoint")).json(&json!({
            "version":version,"checkpoint":{"completed":["baseline"],"pending":["verify split"]}
        }))
    };
    conflict(checkpoint(&first["version"])).await;
    let saved = ok(checkpoint(&returned["version"])).await;
    let resume = |harness: &str, confirmed: bool| {
        http.post(format!("{run}/continue")).json(&json!({
        "version":saved["version"],"harness_id":harness, "confirmed_workspace_id":input["workspace_id"],
        "confirm_share":confirmed
    }))
    };
    conflict(resume("not-allowed", true)).await;
    conflict(resume(&other.id, false)).await;
    // The authenticated user takes precedence over a forged reviewer.
    let paused = ok(http.post(format!("{parent}/actions")).json(&json!({
        "version":1, "reviewer":"session:pretend", "action":{"kind":"pause"}
    })))
    .await;
    assert_eq!(paused["decisions"][0]["reviewer"], "user:local");
    conflict(resume(&other.id, true)).await;
    conflict(command(1, json!({"kind":"resume"}))).await;
    ok(command(2, json!({"kind":"resume"}))).await;
    ok(resume(&other.id, true)).await;
    let second = wait(&daemon, &task, "succeeded").await;
    assert_eq!(second["history"][0], saved["current"]);
    assert_eq!(second["current"]["harness_id"], other.id);
    let wire = std::fs::read_to_string(daemon.acp.home_dir().join("handoff")).unwrap();
    assert!(wire.contains("verify split") && wire.contains("preserve configuration"));
    assert!(!wire.contains("private review"));
    let second_id = second["current"]["id"].as_str().unwrap();
    let review = |evidence: Value| {
        http.post(format!("{task}/runs/{second_id}/review"))
            .json(&json!({
                "version":second["version"],"decision":"accept","note":"checked","evidence":evidence
            }))
    };
    send(review(Value::Null), token, StatusCode::BAD_REQUEST).await;
    let accepted = ok(review(json!("split manifest v2"))).await;
    assert_eq!(accepted["status"], "done");
    assert_eq!(accepted["current"]["review"]["reviewer"], "user:local");
    assert!(accepted["current"]["review"]["evidence_sha256"].is_string());
    for session in daemon.acp.list_sessions().await.unwrap() {
        daemon.acp.delete_session(&session.id).await.unwrap();
    }
    let closed = ok(command(3, close())).await;
    assert_eq!(closed["status"], "done");
    assert_eq!(ok(http.get(&parent)).await, closed);
    assert_eq!(ok(http.put(&parent).json(&definition)).await, closed);
    assert_eq!(
        ok(http.get(format!("{base}/tasks?parent_id={parent_id}"))).await,
        json!([accepted])
    );
    // An accepted leaf and its completed parent both reopen in one write.
    let followup = format!("{base}/tasks/{}", Uuid::new_v4());
    let plan = json!({"parent_id":task_id,"title":"Check a second sample"});
    let created = ok(http.put(&followup).json(&plan)).await;
    assert_eq!(ok(http.put(&followup).json(&plan)).await, created);
    let expanded = ok(http.get(&task)).await;
    assert_eq!(expanded["status"], "in_progress");
    assert_eq!(expanded["current"]["review"], accepted["current"]["review"]);
    assert_eq!(expanded["progress"], json!({"total":1,"done":0}));
    let reopened = ok(http.get(&parent)).await;
    assert_eq!(reopened["version"], 5);
    assert_eq!(reopened["status"], "in_progress");
    assert_eq!(reopened["decisions"], closed["decisions"]);
    assert_eq!(reopened["progress"]["done"], 0);
    conflict(command(5, close())).await;
    ok(http
        .post(format!("{followup}/actions"))
        .json(&json!({"version":1,"action":close()})))
    .await;
    let ready = ok(http.get(&task)).await;
    assert_eq!(ready["status"], "in_review");
    ok(http
        .post(format!("{task}/actions"))
        .json(&json!({"version":ready["version"],"action":close()})))
    .await;
    assert_eq!(ok(command(5, close())).await["status"], "done");
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pause_during_harness_startup_blocks_dispatch_until_explicit_retry() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let parent_id = Uuid::new_v4();
    let parent = format!("{base}/tasks/{parent_id}");
    let task = format!("{base}/tasks/{}", Uuid::new_v4());
    let token = &daemon.token;
    let ok = |request| send(request, token, StatusCode::OK);
    let action = |version: u64, kind: &str| {
        http.post(format!("{parent}/actions"))
            .json(&json!({"version":version,"reviewer":"user","action":{"kind":kind}}))
    };
    input["parent_id"] = json!(parent_id);
    send(http.put(&task).json(&input), token, StatusCode::NOT_FOUND).await;
    ok(http.put(&parent).json(&json!({
        "project_id":"p","description":"test"
    })))
    .await;
    let probe = daemon.acp.home_dir();
    std::fs::write(probe.join("hold"), "").unwrap();
    let created = ok(http.put(&task).json(&input)).await;
    tokio::time::timeout(TEST_TIMEOUT, async {
        while !probe.join("starting").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    ok(action(1, "pause")).await;
    std::fs::remove_file(probe.join("hold")).unwrap();
    let stopped = wait(&daemon, &task, "failed").await;
    assert!(stopped["current"]["binding"].is_null());
    assert!(!probe.join("submitted").exists());
    let run = created["current"]["id"].as_str().unwrap();
    let retry = || http.post(format!("{task}/runs/{run}/retry"));
    send(retry(), token, StatusCode::CONFLICT).await;
    ok(action(2, "resume")).await;
    ok(retry()).await;
    let finished = wait(&daemon, &task, "succeeded").await;
    assert_eq!(finished["history"][0], stopped["current"]);
    daemon.stop().await;
}

async fn attention_task(daemon: &TestGateway, kind: &str) -> Value {
    let http = Client::new();
    let url = format!("http://{}/api/v1/tasks", daemon.addr);
    tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let tasks = send(http.get(&url), &daemon.token, StatusCode::OK).await;
            if let Some(entry) = tasks
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["attention"] == kind)
            {
                return entry.clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn task_attention_tracks_native_acp_requests_and_parent_review() {
    let daemon = start_test_gateway().await;
    let http = Client::new();
    let mut input = fixture(&daemon).await;
    input["description"] = json!("ask_twice");
    let base = format!("http://{}/api/v1", daemon.addr);
    let id = Uuid::new_v4();
    let url = format!("{base}/tasks/{id}");
    let token = &daemon.token;
    let ok = |req| send(req, token, StatusCode::OK);
    ok(http.put(&url).json(&input)).await;
    let running = wait(&daemon, &url, "running").await;
    let run = running["current"]["id"].as_str().unwrap();
    let permission = attention_task(&daemon, "permission").await;
    assert_eq!(permission["id"], json!(id));
    let session = permission["current"]["binding"]["session_id"]
        .as_str()
        .unwrap();
    let request = daemon
        .acp
        .get_session(session)
        .await
        .unwrap()
        .pending_permissions
        .remove(0);
    let allow =
        || serde_json::from_value(json!({"outcome":"selected","option_id":"allow"})).unwrap();
    daemon
        .acp
        .respond_permission(session, &request.request_id, allow())
        .await
        .unwrap();
    let question = attention_task(&daemon, "question").await;
    assert_eq!(question["current"]["id"], run);
    assert!(
        daemon
            .acp
            .respond_permission(session, &request.request_id, allow())
            .await
            .is_err()
    );
    let question = daemon
        .acp
        .get_session(session)
        .await
        .unwrap()
        .pending_permissions
        .remove(0);
    let answer =
        serde_json::from_value(json!({"outcome":"answered","content":{"answer":"unit"}})).unwrap();
    daemon
        .acp
        .respond_permission(session, &question.request_id, answer)
        .await
        .unwrap();
    let review = attention_task(&daemon, "review").await;
    assert_eq!(review["status"], "in_review");
    ok(http.post(format!("{url}/runs/{run}/review")).json(&json!({"version":review["version"],"reviewer":"user","decision":"accept","note":"verified","evidence":"tests"}))).await;
    // Accepting the only child now raises a separate parent review.
    let parent = attention_task(&daemon, "review").await;
    assert_eq!(parent["id"], input["parent_id"]);
    assert!(ok(http.get(&url)).await["attention"].is_null());
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_shot_runs_beside_an_active_task_and_cancelled_schedule_never_launches() {
    let daemon = start_test_gateway().await;
    let http = Client::new();
    let mut input = fixture(&daemon).await;
    let base = format!("http://{}/api/v1/tasks", daemon.addr);
    let url = || format!("{base}/{}", Uuid::new_v4());
    let scheduled = url();
    let cancelled = url();
    let immediate = url();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let due = chrono::Utc::now().timestamp_millis() + 1000;
    input["scheduled_at"] = json!(due);
    let plan = ok(http.put(&scheduled).json(&input)).await;
    assert_eq!(plan["current"]["status"], "scheduled");
    let other = ok(http.put(&cancelled).json(&input)).await;
    let cancel = |url: &str, task: &Value| {
        http.post(format!(
            "{url}/runs/{}/cancel",
            task["current"]["id"].as_str().unwrap()
        ))
    };
    ok(cancel(&cancelled, &other)).await;
    assert!(daemon.acp.list_sessions().await.unwrap().is_empty());
    let mut blocking = input.clone();
    blocking["scheduled_at"] = Value::Null;
    blocking["description"] = json!("wait_for_cancel");
    let active = ok(http.put(&immediate).json(&blocking)).await;
    wait(&daemon, &immediate, "running").await;
    let completed = wait(&daemon, &scheduled, "succeeded").await;
    assert_eq!(
        ok(http.get(&immediate)).await["current"]["status"],
        "running"
    );
    ok(cancel(&immediate, &active)).await;
    wait(&daemon, &immediate, "cancelled").await;
    assert_eq!(completed["current"]["id"], plan["current"]["id"]);
    assert_eq!(ok(http.put(&scheduled).json(&input)).await, completed);
    assert_eq!(ok(http.get(&cancelled)).await["status"], "cancelled");
    assert_eq!(daemon.acp.list_sessions().await.unwrap().len(), 2);
    send(
        http.put(url()).json(&input),
        &daemon.token,
        StatusCode::BAD_REQUEST,
    )
    .await;
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn missed_schedule_survives_restart_until_confirmed_exactly_once() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    let id = Uuid::new_v4();
    let http = Client::new();
    input["scheduled_at"] = json!(chrono::Utc::now().timestamp_millis() + 1000);
    let task = send(
        http.put(format!("http://{}/api/v1/tasks/{id}", daemon.addr))
            .json(&input),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    let run = task["current"]["id"].as_str().unwrap();
    let daemon = daemon
        .restart_after(std::time::Duration::from_millis(1050))
        .await;
    let missed = attention_task(&daemon, "missed_schedule").await;
    assert_eq!(missed["current"]["id"], run);
    assert!(daemon.acp.list_sessions().await.unwrap().is_empty());
    let daemon = daemon.restart_after(std::time::Duration::ZERO).await;
    assert_eq!(
        attention_task(&daemon, "missed_schedule").await["id"],
        json!(id)
    );
    let url = format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let confirm = |version: &Value| {
        http.post(format!("{url}/runs/{run}/confirm"))
            .bearer_auth(&daemon.token)
            .json(&json!({"version":version}))
            .send()
    };
    assert_eq!(
        confirm(&task["version"]).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let (a, b) = tokio::join!(confirm(&missed["version"]), confirm(&missed["version"]));
    let statuses = [a.unwrap().status(), b.unwrap().status()];
    assert!(statuses.contains(&StatusCode::OK) && statuses.contains(&StatusCode::CONFLICT));
    wait(&daemon, &url, "succeeded").await;
    assert_eq!(attention_task(&daemon, "review").await["id"], json!(id));
    assert_eq!(daemon.acp.list_sessions().await.unwrap().len(), 1);
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn permission_from_previous_attempt_cannot_authorize_retry() {
    let daemon = start_test_gateway().await;
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let id = Uuid::new_v4();
    let task = format!("{base}/tasks/{id}");
    let mut input = fixture(&daemon).await;
    input["description"] = json!("ask_twice");
    let ok = |request| send(request, &daemon.token, StatusCode::OK);
    ok(http.put(&task).json(&input)).await;
    let first = attention_task(&daemon, "permission").await;
    let session = first["current"]["binding"]["session_id"].as_str().unwrap();
    let request = daemon
        .acp
        .get_session(session)
        .await
        .unwrap()
        .pending_permissions
        .remove(0);
    let cancel = || serde_json::from_value(json!({"outcome":"cancelled"})).unwrap();
    daemon
        .acp
        .respond_permission(session, &request.request_id, cancel())
        .await
        .unwrap();
    wait(&daemon, &task, "cancelled").await;
    let old_run = first["current"]["id"].as_str().unwrap();
    ok(http.post(format!("{task}/runs/{old_run}/retry"))).await;
    let second = attention_task(&daemon, "permission").await;
    let next = second["current"]["binding"]["session_id"].as_str().unwrap();
    assert_ne!(first["current"]["id"], second["current"]["id"]);
    let allow = serde_json::from_value(json!({"outcome":"selected","option_id":"allow"})).unwrap();
    assert!(
        daemon
            .acp
            .respond_permission(next, &request.request_id, allow)
            .await
            .is_err()
    );
    assert_eq!(attention_task(&daemon, "permission").await, second);
    let pending = daemon
        .acp
        .get_session(next)
        .await
        .unwrap()
        .pending_permissions
        .remove(0);
    daemon
        .acp
        .respond_permission(next, &pending.request_id, cancel())
        .await
        .unwrap();
    wait(&daemon, &task, "cancelled").await;
    daemon.stop().await;
}

#[tokio::test]
async fn project_owns_tree_and_supplies_the_only_task_workspace() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = Client::new();
    let token = &daemon.token;
    let ok = |request| send(request, token, StatusCode::OK);
    let url = format!("{base}/tasks/{}", Uuid::new_v4());
    let ws = input
        .as_object_mut()
        .unwrap()
        .remove("workspace_id")
        .unwrap();
    let mut bad = input.clone();
    bad["parent_id"] = Value::Null;
    send(http.put(&url).json(&bad), token, StatusCode::BAD_REQUEST).await;
    bad = input.clone();
    bad["workspace_id"] = json!("foreign");
    send(http.put(&url).json(&bad), token, StatusCode::CONFLICT).await;
    for project in [Value::Null, json!("unknown")] {
        send(
            http.put(format!("{base}/tasks/{}", Uuid::new_v4()))
                .json(&json!({
                    "project_id":project,"description":"test"
                })),
            token,
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    let task = ok(http.put(&url).json(&input)).await;
    assert_eq!(task["input"]["workspace_id"], ws);
    wait(&daemon, &url, "succeeded").await;
    assert_eq!(
        ok(http.put(&url).json(&input)).await["current"]["id"],
        task["current"]["id"]
    );
    {
        assert_eq!(
            ok(http.get(format!("{base}/tasks?project_id=p")))
                .await
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            ok(http.get(format!("{base}/tasks?project_id=foreign"))).await,
            json!([])
        );
    }
    ok(http.put(format!("{base}/projects")).json(&json!({
        "revision":1,"projects":[{"id":"p","name":"Project","workspaceId":ws,"archived":true}]
    })))
    .await;
    send(
        http.put(format!("{base}/tasks/{}", Uuid::new_v4()))
            .json(&input),
        token,
        StatusCode::CONFLICT,
    )
    .await;
    send(
        http.put(format!("{base}/projects")).json(&json!({
            "revision":2,"projects":[],"deleteArchivedIds":["p"]
        })),
        token,
        StatusCode::BAD_REQUEST,
    )
    .await;
    daemon.stop().await;
}

async fn project_rpc(daemon: &TestGateway, grant: &str, name: &str, args: Value) -> Value {
    let (method, params) = if name == "tools/list" {
        (name, json!({}))
    } else {
        ("tools/call", json!({"name":name,"arguments":args}))
    };
    let response: Value = Client::new()
        .post(format!(
            "http://{}/mcp-relay/builtin/autonomics-research/mcp",
            daemon.addr
        ))
        .bearer_auth(grant)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(response["error"].is_null(), "{response}");
    response["result"].clone()
}

fn payload(result: Value) -> Value {
    assert_eq!(result["isError"], false, "{result}");
    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn project_session_creates_work_and_only_bound_turn_reports_progress() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let probe = daemon.acp.home_dir();
    let script = r#"
        IFS= read -r init
        echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"mcpCapabilities":{"http":true}}}}'
        IFS= read -r open
        echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"worker"}}'
        n=3
        while IFS= read -r prompt; do
            case "$prompt" in
                *"Refine the follow-up tasks"*)
                    while ! test -f "$PROBE/finish-plan"; do sleep 0.03; done ;;
                *)
                    printf '%s' "$prompt" > "$PROBE/prompt.tmp"
                    mv "$PROBE/prompt.tmp" "$PROBE/prompt"
                    while ! test -f "$PROBE/finish"; do sleep 0.03; done
                    echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"worker","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"done"}}}}' ;;
            esac
            echo '{"jsonrpc":"2.0","id":'"$n"',"result":{"stopReason":"end_turn"}}'
            n=$((n+1))
        done
    "#;
    let harness = daemon
        .acp
        .create_harness(
            &serde_json::from_value(json!({
                "name":"project bridge","command":"sh","args":["-c",script],"env":{"PROBE":probe},
                "attach_mcp":true,"mcp_access":"full"
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let session=daemon.acp.create_session(serde_json::from_value(json!({
        "harness_id":harness.id,"workspace_id":input["workspace_id"],"attach_mcp":true,"mcp_access":"read_only"
    })).unwrap()).await.unwrap().summary.id;
    let grant = daemon
        .acp
        .relay()
        .grants
        .grant(
            &session,
            std::collections::BTreeSet::from([acp::mcp::relay::RelayTarget::Builtin(
                acp::mcp::relay::BUILTIN_RESEARCH.into(),
            )]),
        )
        .await
        .unwrap();
    let call = |name, args| project_rpc(&daemon, &grant, name, args);
    let list = call("tools/list", json!({})).await;
    let has = |name: &str| {
        list["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == name)
    };
    assert!(has("task_get") && !has("task_create"));
    let parent = Uuid::new_v4();
    let definition = json!({"task_id":parent,"title":"Release report","description":"Show baseline","constraints":["Offline only"]});
    assert_eq!(
        call("task_create", definition.clone()).await["isError"],
        true
    );
    for access in [acp::McpAccessMode::Curate, acp::McpAccessMode::Full] {
        daemon
            .acp
            .update_session(
                &session,
                acp::UpdateSessionRequest {
                    mcp_access: Some(access),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let created = payload(call("task_create", definition.clone()).await);
        assert_eq!(created["project_id"], "p");
        if access == acp::McpAccessMode::Curate {
            assert_eq!(
                call("task_submit", json!({"task_id":parent,"version":1})).await["isError"],
                true
            );
        }
    }
    let id = Uuid::new_v4();
    let create = json!({"task_id":id,"parent_id":parent,"title":"Check scores"});
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let other = daemon
        .acp
        .workspaces()
        .create(&serde_json::from_value(json!({"name":"Other"})).unwrap())
        .await
        .unwrap();
    send(http.put(format!("{base}/projects")).json(&json!({
        "revision":1,"projects":[{"id":"p","name":"Project","workspaceId":input["workspace_id"]},
            {"id":"q","name":"Other","workspaceId":other.id}]
    })),&daemon.token,StatusCode::OK).await;
    let foreign = Uuid::new_v4();
    send(
        http.put(format!("{base}/tasks/{foreign}")).json(&json!({
            "project_id":"q","description":"Foreign parent"
        })),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    let overview = payload(call("task_list", json!({})).await);
    assert_eq!(overview["tasks"].as_array().unwrap().len(), 2);
    assert!(!overview.to_string().contains("Foreign parent"));
    assert_eq!(
        call("task_get", json!({"task_id":foreign})).await["isError"],
        true
    );
    let mut outside = create.clone();
    outside["parent_id"] = json!(foreign);
    assert_eq!(call("task_create", outside).await["isError"], true);
    let mut spoof = create.clone();
    spoof["workspace_id"] = json!("other");
    assert_eq!(call("task_create", spoof).await["isError"], true);
    let mut changes = daemon.acp.subscribe();
    let created = payload(call("task_create", create.clone()).await);
    assert_eq!(
        payload(call("task_create", create.clone()).await)["run_id"],
        created["run_id"]
    );
    assert!(created["run_id"].is_null());
    let edited = payload(
        call(
            "task_update",
            json!({"task_id":id,"version":created["version"],"priority":5}),
        )
        .await,
    );
    assert_eq!(std::iter::from_fn(|| changes.try_recv().ok()).filter(|event|
        matches!(event, acp::AcpGatewayEvent::TaskTreeChanged { project_id } if project_id == "p")
    ).count(), 2, "only committed creates and updates refresh the tree");
    let url = format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let stored = send(http.get(&url), &daemon.token, StatusCode::OK).await;
    assert_eq!(
        stored["decisions"][0]["reviewer"],
        format!("session:{session}")
    );
    payload(
        call(
            "task_submit",
            json!({"task_id":id,"version":edited["version"]}),
        )
        .await,
    );
    let task = wait(&daemon, &url, "running").await;
    let run = &task["current"];
    assert_eq!(
        run["task_context"]["ancestors"][0]["task_id"],
        json!(parent)
    );
    let worker = run["binding"]["session_id"].as_str().unwrap();
    let token = daemon.acp.relay().grants.token_of(worker).await.unwrap();
    let report = |name, args| project_rpc(&daemon, &token, name, args);
    let captured = tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            if let Ok(text) = std::fs::read_to_string(probe.join("prompt")) {
                break text;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    for expected in [
        "Check scores",
        "Release report",
        "Show baseline",
        "Offline only",
        &id.to_string(),
        run["id"].as_str().unwrap(),
    ] {
        assert!(captured.contains(expected), "{captured}");
    }
    let own = payload(report("task_get", json!({})).await);
    assert!(own["task"].get("criteria").is_none());
    assert_eq!(own["task"]["task_id"], json!(id));
    assert_eq!(report("task_create", create).await["isError"], true);
    let planned = payload(
        report(
            "task_create",
            json!({"task_id":Uuid::new_v4(),"title":"Follow up"}),
        )
        .await,
    );
    assert_eq!(planned["parent_id"], json!(id));
    assert!(planned["run_id"].is_null());
    let mut cursor = planned["task_id"].clone();
    for _ in 0..3 {
        let next = payload(
            report(
                "task_create",
                json!({
                    "task_id":Uuid::new_v4(), "parent_id":cursor, "title":"Plan another step"
                }),
            )
            .await,
        );
        assert_eq!(next["parent_id"], cursor);
        assert!(next["run_id"].is_null());
        cursor = next["task_id"].clone();
    }
    // A worker can only plan below its live assignment, even through the
    // unified create tool. Reusing that tool does not grant a project-wide read.
    assert_eq!(
        report(
            "task_create",
            json!({"task_id":Uuid::new_v4(), "parent_id":parent, "title":"Outside"})
        )
        .await["isError"],
        true
    );
    assert_eq!(
        report("task_get", json!({"task_id":cursor})).await["isError"],
        true
    );
    let progress = json!({"version":own["task"]["version"],"checkpoint":{"completed":["checked"]}});
    assert_eq!(
        call("task_checkpoint", progress.clone()).await["isError"],
        true
    );
    payload(report("task_checkpoint", progress.clone()).await);
    assert_eq!(report("task_checkpoint", progress).await["isError"], true);
    std::fs::write(probe.join("finish"), "").unwrap();
    wait(&daemon, &url, "succeeded").await;
    let result = payload(call("task_get", json!({"task_id":id})).await);
    assert_eq!(result["result"]["assistant_text"], "done");
    assert_eq!(result["task"]["status"], "in_review");
    assert_eq!(result["checkpoint"]["completed"], json!(["checked"]));

    // Plan from the original worker after delivery. Its MCP grant is scoped
    // to the bound subtree and the lifetime of this user turn.
    let child = planned["task_id"].clone();
    let edit = json!({"task_id":child, "version":planned["version"], "title":"Verify scores"});
    assert_eq!(report("task_update", edit.clone()).await["isError"], true);
    let receipt = send(
        http.post(format!("{base}/acp/sessions/{worker}/prompt"))
            .json(&json!({
                "text":"Refine the follow-up tasks", "plan_only":true, "skip_task":true
            })),
        &daemon.token,
        StatusCode::ACCEPTED,
    )
    .await;
    assert!(
        daemon
            .acp
            .is_active_turn(worker, receipt["turn_id"].as_str().unwrap())
            .await
    );
    // A completed dispatch may have released and relaunched its idle process.
    let token = daemon.acp.relay().grants.token_of(worker).await.unwrap();
    let report = |name, args| project_rpc(&daemon, &token, name, args);
    let list = payload(report("task_list", json!({})).await);
    assert_eq!(list["tasks"].as_array().unwrap().len(), 5);
    let detail = payload(report("task_get", json!({"task_id":child})).await);
    let mut edit = edit;
    edit["version"] = detail["task"]["version"].clone();
    let updated = payload(report("task_update", edit.clone()).await);
    assert_eq!(updated["title"], "Verify scores");
    assert_eq!(report("task_update", edit.clone()).await["isError"], true);
    let new_child = payload(
        report(
            "task_create",
            json!({"task_id":Uuid::new_v4(), "parent_id":cursor, "title":"Recheck totals"}),
        )
        .await,
    );
    assert_eq!(new_child["parent_id"], cursor);
    assert!(new_child["run_id"].is_null());
    assert_eq!(
        report("task_get", json!({"task_id":parent})).await["isError"],
        true
    );
    assert_eq!(
        report(
            "task_create",
            json!({"task_id":Uuid::new_v4(), "parent_id":parent, "title":"Outside"})
        )
        .await["isError"],
        true
    );
    assert_eq!(
        report(
            "task_update",
            json!({"task_id":parent, "version":1, "title":"Outside"})
        )
        .await["isError"],
        true
    );
    std::fs::write(probe.join("finish-plan"), "").unwrap();
    tokio::time::timeout(TEST_TIMEOUT, async {
        while daemon
            .acp
            .is_active_turn(worker, receipt["turn_id"].as_str().unwrap())
            .await
        {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    edit["version"] = updated["version"].clone();
    assert_eq!(report("task_update", edit).await["isError"], true);
    assert_eq!(
        report("task_get", json!({"task_id":child})).await["isError"],
        true
    );
    let after = send(http.get(&url), &daemon.token, StatusCode::OK).await;
    assert_eq!(after["current"]["id"], run["id"]);
    assert_eq!(after["current"]["result"]["assistant_text"], "done");
    assert_eq!(
        after["current"]["binding"]["turn_id"],
        run["binding"]["turn_id"]
    );
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn existing_sessions_focus_parent_and_race_for_one_tracked_turn() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let probe = daemon.acp.home_dir();
    let script = r#"
        read -r init
        echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
        read -r new
        echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"existing"}}'
        n=3
        while IFS= read -r prompt; do
            printf '%s\n' "$prompt" >> "$PROBE/turns"
            if test "$n" = 4; then
                while ! test -f "$PROBE/release"; do sleep 0.02; done
            fi
            printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$n"
            n=$((n+1))
        done
    "#;
    let harness = daemon
        .acp
        .create_harness(
            &serde_json::from_value(json!({
                "name":"existing","command":"sh","args":["-c",script],"env":{"PROBE":probe}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    input["harness_id"] = json!(harness.id);
    input["await_claim"] = json!(true);
    let task_id = Uuid::new_v4();
    let url = format!("{base}/tasks/{task_id}");
    let mut scheduled = input.clone();
    scheduled["scheduled_at"] = json!(chrono::Utc::now().timestamp_millis() + 60_000);
    send(
        http.put(&url).json(&scheduled),
        &daemon.token,
        StatusCode::BAD_REQUEST,
    )
    .await;
    let task = send(http.put(&url).json(&input), &daemon.token, StatusCode::OK).await;
    assert_eq!(task["current"]["status"], "awaiting_claim");
    let create = |workspace: Value| {
        daemon.acp.create_session(
            serde_json::from_value(json!({
                "harness_id":harness.id,"workspace_id":workspace,"auto_start":false
            }))
            .unwrap(),
        )
    };
    let bind = |id: &str, parent: Value| {
        http.put(format!("{base}/acp/sessions/{id}/work"))
            .bearer_auth(&daemon.token)
            .json(&json!({"task_id":parent}))
            .send()
    };
    let claim = |id: &str, version: Value| {
        http.post(format!("{base}/acp/sessions/{id}/claim"))
            .bearer_auth(&daemon.token)
            .json(&json!({
                "task_id":task_id,"run_id":task["current"]["id"],"version":version
            }))
            .send()
    };
    let other = daemon
        .acp
        .workspaces()
        .create(&serde_json::from_value(json!({"name":"Other"})).unwrap())
        .await
        .unwrap();
    let outside = create(json!(other.id)).await.unwrap().summary.id;
    assert_eq!(
        bind(&outside, input["parent_id"].clone())
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        claim(&outside, task["version"].clone())
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    let a = create(input["workspace_id"].clone())
        .await
        .unwrap()
        .summary
        .id;
    let b = create(input["workspace_id"].clone())
        .await
        .unwrap()
        .summary
        .id;
    for id in [&a, &b] {
        assert_eq!(
            bind(id, input["parent_id"].clone()).await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
        let previous = daemon
            .acp
            .send_prompt_tracked(id, "previous message".into())
            .await
            .unwrap();
        assert_eq!(previous.outcome.await.unwrap().stop_reason, "end_turn");
    }
    assert_eq!(
        claim(&a, json!(0)).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let (one, two) = tokio::join!(
        claim(&a, task["version"].clone()),
        claim(&b, task["version"].clone())
    );
    let mut codes = [one.unwrap().status(), two.unwrap().status()];
    codes.sort();
    assert_eq!(codes, [StatusCode::OK, StatusCode::CONFLICT]);
    let running = wait(&daemon, &url, "running").await;
    let owner = running["current"]["binding"]["session_id"]
        .as_str()
        .unwrap();
    assert_eq!(
        bind(owner, Value::Null).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    send(
        http.delete(&url)
            .json(&json!({"version": running["version"]})),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    std::fs::write(probe.join("release"), b"").unwrap();
    let result = wait(&daemon, &url, "succeeded").await;
    let current = &result["current"];
    let winner = current["binding"]["session_id"].as_str().unwrap();
    assert_eq!(current["claimed_session_id"], winner);
    let detail = daemon.acp.get_session(winner).await.unwrap();
    assert!(detail.summary.live);
    assert_eq!(detail.summary.work_context.unwrap().task_id, task_id);
    assert!(
        detail
            .events
            .iter()
            .any(|e| e.kind == "user_prompt" && e.payload.to_string().contains("previous message"))
    );
    let turns = std::fs::read_to_string(probe.join("turns")).unwrap();
    assert_eq!(turns.lines().count(), 3);
    assert!(turns.lines().all(|line| line.contains("Research")));
    assert_eq!(
        turns
            .lines()
            .filter(|line| line.contains(&task_id.to_string()))
            .count(),
        1
    );
    assert_eq!(
        bind(winner, Value::Null).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert!(
        daemon
            .acp
            .get_session(winner)
            .await
            .unwrap()
            .summary
            .work_context
            .is_none()
    );
    // A plan without an attempt can also be claimed directly, without
    // selecting a harness or guessing a run ID at creation time.
    let planned = Uuid::new_v4();
    let plan_url = format!("{base}/tasks/{planned}");
    send(
        http.put(&plan_url)
            .json(&json!({"parent_id":task_id,"title":"Second pass"})),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    send(
        http.post(format!("{base}/acp/sessions/{winner}/claim"))
            .json(&json!({"task_id":planned,"version":1})),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    let claimed = wait(&daemon, &plan_url, "succeeded").await;
    assert_eq!(claimed["current"]["binding"]["session_id"], winner);
    assert_eq!(
        claimed["current"]["task_context"]["ancestors"][1]["task_id"],
        json!(task_id)
    );
    let other = if winner == a { b } else { a };
    let daemon = daemon.restart_after(std::time::Duration::ZERO).await;
    assert_eq!(
        daemon
            .acp
            .get_session(&other)
            .await
            .unwrap()
            .summary
            .work_context
            .unwrap()
            .project_id,
        "p"
    );
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deletions_require_reviewed_versions_and_keep_chat_history() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    let base = format!("http://{}/api/v1", daemon.addr);
    let http = Client::new();
    let token = &daemon.token;
    let parent_id = input["parent_id"].as_str().unwrap().to_owned();
    let parent_url = format!("{base}/tasks/{parent_id}");
    let parent = send(http.get(&parent_url), token, StatusCode::OK).await;
    let task_url = format!("{base}/tasks/{}", Uuid::new_v4());
    send(http.put(&task_url).json(&input), token, StatusCode::OK).await;
    let task = wait(&daemon, &task_url, "succeeded").await;
    let session = task["current"]["binding"]["session_id"].as_str().unwrap();
    let delete = |url: &str, body: Value| http.delete(url).bearer_auth(token).json(&body).send();
    assert_eq!(
        delete(&task_url, json!({"version":0}))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        delete(&task_url, json!({"version":task["version"]}))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    send(http.get(&task_url), token, StatusCode::NOT_FOUND).await;
    send(
        http.put(&task_url).json(&input),
        token,
        StatusCode::CONFLICT,
    )
    .await;
    let detail = daemon.acp.get_session(session).await.unwrap();
    assert!(detail.summary.work_context.is_none());
    assert!(!detail.events.is_empty());

    let mut children = json!({});
    for scheduled in [true, false] {
        let id = Uuid::new_v4().to_string();
        input["await_claim"] = json!(!scheduled);
        input["scheduled_at"] = if scheduled {
            json!(chrono::Utc::now().timestamp_millis() + 600_000)
        } else {
            Value::Null
        };
        let child = send(
            http.put(format!("{base}/tasks/{id}")).json(&input),
            token,
            StatusCode::OK,
        )
        .await;
        children[&id] = child["version"].clone();
    }
    assert_eq!(
        delete(&parent_url, json!({"version":parent["version"]}))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        delete(&parent_url, json!({"version":0,"tasks":children}))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        send(http.get(format!("{base}/tasks")), token, StatusCode::OK)
            .await
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        delete(
            &parent_url,
            json!({"version":parent["version"],"tasks":children})
        )
        .await
        .unwrap()
        .status(),
        StatusCode::NO_CONTENT
    );
    send(http.get(&parent_url), token, StatusCode::NOT_FOUND).await;
    send(
        http.put(&parent_url).json(&parent["input"]),
        token,
        StatusCode::CONFLICT,
    )
    .await;
    let daemon = daemon.restart_after(std::time::Duration::ZERO).await;
    let detail = daemon.acp.get_session(session).await.unwrap();
    assert!(detail.summary.work_context.is_none());
    assert!(!detail.events.is_empty());
    {
        let all = send(
            http.get(format!("http://{}/api/v1/tasks", daemon.addr)),
            &daemon.token,
            StatusCode::OK,
        )
        .await;
        assert_eq!(all, json!([]));
    }
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn planned_parent_queues_until_dependency_finishes_then_receives_completed_child() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let base = format!("http://{}/api/v1/tasks", daemon.addr);
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let parent = Uuid::new_v4();
    let dep = Uuid::new_v4();
    let child = Uuid::new_v4();
    let url = format!("{base}/{parent}");
    ok(http
        .put(format!("{base}/{dep}"))
        .json(&json!({"project_id":"p","title":"Gate"})))
    .await;
    let planned = ok(http.put(&url).json(
        &json!({"parent_id":input["parent_id"],"title":"Compile summary",
        "constraints":["read only"],"depends_on":[dep]}),
    ))
    .await;
    assert!(planned.get("current").is_none());
    assert_eq!(planned["status"], "blocked");
    let child_url = format!("{base}/{child}");
    ok(http
        .put(&child_url)
        .json(&json!({"parent_id":parent,"title":"Read report"})))
    .await;
    let started = ok(http
        .post(format!("{child_url}/start"))
        .json(&json!({"version":1,"harness_id":input["harness_id"]})))
    .await;
    let finished = wait(&daemon, &child_url, "succeeded").await;
    assert_eq!(
        finished["current"]["task_context"]["ancestors"][1]["task_id"],
        json!(parent)
    );
    assert_eq!(
        finished["current"]["task_context"]["constraints"],
        json!(["read only"])
    );
    let run = started["current"]["id"].as_str().unwrap();
    ok(http.post(format!("{child_url}/runs/{run}/review")).json(&json!({
        "version":finished["version"],"reviewer":"user","decision":"accept","note":"checked","evidence":"child report"
    }))).await;
    send(
        http.post(format!("{url}/start"))
            .json(&json!({"version":1,"harness_id":input["harness_id"]})),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    let queued = ok(http
        .post(format!("{url}/start"))
        .json(&json!({"version":1,"harness_id":input["harness_id"],"when_ready":true})))
    .await;
    assert_eq!(queued["current"]["status"], "queued");
    assert_eq!(queued["progress"], json!({"total":1,"done":1}));
    ok(http
        .post(format!("{base}/{dep}/actions"))
        .json(&json!({"version":1,"reviewer":"user","action":{"kind":"complete"}})))
    .await;
    let result = wait(&daemon, &url, "succeeded").await;
    assert_eq!(result["current"]["id"], queued["current"]["id"]);
    assert_eq!(
        result["current"]["task_context"]["completed_children"][0]["summary"],
        "child report"
    );
    assert_eq!(result["status"], "in_review");
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dispatch_subtree_validates_snapshot_and_routes_each_task_once() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let token = &daemon.token;
    let ok = |request| send(request, token, StatusCode::OK);
    let url = |id: Uuid| format!("{base}/tasks/{id}");
    let root = Uuid::new_v4();
    let child = Uuid::new_v4();
    let leaf = Uuid::new_v4();
    let paused = Uuid::new_v4();
    let dormant = Uuid::new_v4();
    let reserved = Uuid::new_v4();
    let gate = Uuid::new_v4();
    let harness = &input["harness_id"];
    let config = daemon
        .acp
        .get_harness(harness.as_str().unwrap())
        .await
        .unwrap();
    let alternate = daemon
        .acp
        .create_harness(
            &serde_json::from_value(json!({
                "name":"alternate","command":config.command,"args":config.args,"env":config.env
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let session = daemon
        .acp
        .create_session(
            serde_json::from_value(json!({
                "harness_id":alternate.id,"workspace_id":input["workspace_id"],"auto_start":false
            }))
            .unwrap(),
        )
        .await
        .unwrap()
        .summary
        .id;
    let focus = |id: Value| {
        http.put(format!("{base}/acp/sessions/{session}/work"))
            .bearer_auth(token)
            .json(&json!({"task_id":id}))
            .send()
    };
    ok(http
        .put(url(gate))
        .json(&json!({"project_id":"p","title":"Prerequisite"})))
    .await;
    for (id, parent, priority) in [
        (root, input["parent_id"].clone(), 0),
        (child, json!(root), 1),
        (leaf, json!(child), 10),
        (paused, json!(root), 0),
        (dormant, json!(paused), 0),
    ] {
        ok(http.put(url(id)).json(&json!({
            "parent_id":parent,"title":format!("Task {id}"),"priority":priority,"depends_on":[gate]
        })))
        .await;
    }
    ok(http
        .post(format!("{}/actions", url(paused)))
        .json(&json!({"version":1,"action":{"kind":"pause"}})))
    .await;
    let waiting = ok(http.put(url(reserved)).json(&json!({
        "parent_id":root,"title":"Manual claim","await_claim":true
    })))
    .await;
    let archived = Uuid::new_v4();
    ok(http
        .put(url(archived))
        .json(&json!({"parent_id":root,"title":"Archived branch"})))
    .await;
    ok(http
        .post(format!("{}/actions", url(archived)))
        .json(&json!({
            "version":1,"action":{"kind":"archive"}
        })))
    .await;
    for include in [false, true] {
        let tasks = ok(http.get(format!(
            "{base}/tasks?project_id=p&include_archived={include}"
        )))
        .await;
        assert_eq!(
            tasks
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["id"] == json!(archived)),
            include
        );
    }
    assert_eq!(
        focus(json!(archived)).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    let request = json!({
        "project_id":"p","scope":"subtree","tasks":{
            (root.to_string()):{"version":1,"harness_id":harness},
            (child.to_string()):{"version":1,"harness_id":harness},
            (leaf.to_string()):{"version":1,"harness_id":alternate.id,"session_id":session},
            (paused.to_string()):{"version":2},
            (dormant.to_string()):{"version":1},
            (reserved.to_string()):{"version":1}
        }
    });
    let dispatch = |body: &Value| http.post(format!("{}/dispatch", url(root))).json(body);
    // Never take over an unbound session, add an unseen node, or submit a
    // subset of the assignments when only a descendant changed.
    send(dispatch(&request), token, StatusCode::CONFLICT).await;
    assert_eq!(
        focus(json!(leaf)).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    let mut stale = request.clone();
    stale["tasks"][leaf.to_string()]["version"] = json!(0);
    send(dispatch(&stale), token, StatusCode::CONFLICT).await;
    let mut missing = request.clone();
    missing["tasks"]
        .as_object_mut()
        .unwrap()
        .remove(&dormant.to_string());
    send(dispatch(&missing), token, StatusCode::CONFLICT).await;
    let mut extra = request.clone();
    extra["tasks"][gate.to_string()] = json!({"version":1,"harness_id":harness});
    send(dispatch(&extra), token, StatusCode::CONFLICT).await;
    let mut invalid = request.clone();
    invalid["tasks"][child.to_string()]["harness_id"] = json!("unavailable");
    send(dispatch(&invalid), token, StatusCode::CONFLICT).await;
    for id in [root, child, leaf] {
        assert_eq!(ok(http.get(url(id))).await["version"], 1);
    }

    let result = ok(dispatch(&request)).await;
    assert!(ok(http.get(url(archived))).await.get("current").is_none());
    send(
        http.post(format!("{}/actions", url(root))).json(&json!({
            "version":2,"action":{"kind":"archive"}
        })),
        token,
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(result["queued"], json!([root, child, leaf]));
    assert_eq!(result["skipped"].as_array().unwrap().len(), 3);
    send(dispatch(&request), token, StatusCode::CONFLICT).await;
    assert_eq!(
        focus(Value::Null).await.unwrap().status(),
        StatusCode::CONFLICT
    );
    for id in [root, child, leaf] {
        let task = ok(http.get(url(id))).await;
        assert_eq!(task["current"]["status"], "queued");
        assert_eq!(task["current"]["dispatch_root_id"], json!(root));
    }
    for id in [gate, paused, dormant] {
        assert!(ok(http.get(url(id))).await.get("current").is_none());
    }
    assert_eq!(
        ok(http.get(url(reserved))).await["current"],
        waiting["current"]
    );
    assert!(!daemon.acp.home_dir().join("submitted").exists());

    let hold = daemon.acp.home_dir().join("hold");
    std::fs::write(&hold, "").unwrap();
    ok(http
        .post(format!("{}/actions", url(gate)))
        .json(&json!({"version":1,"action":{"kind":"complete"}})))
    .await;
    let first = wait(&daemon, &url(leaf), "preparing").await;
    assert_eq!(first["current"]["claimed_session_id"], session);
    // The harness blocks startup until all three ready nodes have been admitted.
    for id in [child, root] {
        wait(&daemon, &url(id), "preparing").await;
    }
    std::fs::remove_file(hold).unwrap();
    for id in [leaf, child, root] {
        let result = wait(&daemon, &url(id), "succeeded").await;
        let run = &result["current"];
        assert_eq!(run["attempt"], 1);
        assert_eq!(run["task_context"]["dispatch"]["root_task_id"], json!(root));
        assert_eq!(
            run["task_context"]["dispatch"]["assigned_task_id"],
            json!(id)
        );
        if id == leaf {
            assert_eq!(run["binding"]["session_id"], session);
            assert_eq!(run["harness_id"], alternate.id);
        } else {
            assert_ne!(run["binding"]["session_id"], session);
            assert_eq!(&run["harness_id"], harness);
        }
    }
    assert_eq!(daemon.acp.list_sessions().await.unwrap().len(), 3);
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dispatch_single_then_only_new_descendants_without_replacing_attempts() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let base = format!("http://{}/api/v1/tasks", daemon.addr);
    let ok = |request| send(request, &daemon.token, StatusCode::OK);
    let parent = Uuid::new_v4();
    let child = Uuid::new_v4();
    let outside = Uuid::new_v4();
    let gate = Uuid::new_v4();
    let endpoint = format!("{base}/{parent}/dispatch");
    ok(http
        .put(format!("{base}/{gate}"))
        .json(&json!({"project_id":"p","title":"Block execution"})))
    .await;
    for (id, parent_id) in [
        (parent, input["parent_id"].clone()),
        (child, json!(parent)),
        (outside, input["parent_id"].clone()),
    ] {
        ok(http.put(format!("{base}/{id}")).json(&json!({
            "title":format!("Node {id}"),"parent_id":parent_id,"depends_on":[gate]
        })))
        .await;
    }
    let assignment = json!({"version":1,"harness_id":input["harness_id"]});
    let first = json!({"project_id":"p","scope":"task","tasks":{(parent.to_string()):assignment}});
    let send_once = || {
        http.post(&endpoint)
            .bearer_auth(&daemon.token)
            .json(&first)
            .send()
    };
    let (a, b) = tokio::join!(send_once(), send_once());
    let mut codes = [a.unwrap().status(), b.unwrap().status()];
    codes.sort();
    assert_eq!(codes, [StatusCode::OK, StatusCode::CONFLICT]);
    let root_url = format!("{base}/{parent}");
    let before = ok(http.get(&root_url)).await;
    assert_eq!(before["current"]["status"], "queued");
    assert!(
        ok(http.get(format!("{base}/{child}")))
            .await
            .get("current")
            .is_none()
    );
    let second = json!({"project_id":"p","scope":"subtree","tasks":{
        (parent.to_string()):{"version":before["version"]},
        (child.to_string()):assignment
    }});
    let result = ok(http.post(&endpoint).json(&second)).await;
    assert_eq!(result["queued"], json!([child]));
    assert_eq!(result["skipped"], json!([parent]));
    assert_eq!(ok(http.get(&root_url)).await["current"], before["current"]);
    assert!(
        ok(http.get(format!("{base}/{outside}")))
            .await
            .get("current")
            .is_none()
    );
    send(
        http.post(format!("{base}/{child}/actions")).json(&json!({
            "version":2,"action":{"kind":"move","parent_id":outside,"sort_order":1}
        })),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    daemon.stop().await;
}

#[tokio::test]
async fn create_and_move_tasks_in_an_arbitrarily_deep_plan() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let token = &daemon.token;
    let http = Client::new();
    let base = format!("http://{}/api/v1/tasks", daemon.addr);
    let ok = |request| send(request, token, StatusCode::OK);
    let root = input["parent_id"].as_str().unwrap();
    let create = |id: Uuid, parent: &str, title: &str| {
        http.put(format!("{base}/{id}"))
            .json(&json!({"parent_id":parent,"title":title}))
    };
    // Each request attaches one node, independent of the depth of its parent.
    let mut parent = root.to_owned();
    let mut ids = Vec::new();
    for i in 0..150 {
        let id = Uuid::new_v4();
        ok(create(id, &parent, &format!("Level {i}"))).await;
        parent = id.to_string();
        ids.push(parent.clone());
    }
    let sibling = Uuid::new_v4();
    ok(create(sibling, root, "Sibling")).await;
    let tasks = ok(http.get(&base)).await;
    let tasks = tasks.as_array().unwrap();
    assert_eq!(tasks.len(), 152);
    assert!(tasks.iter().all(|t| t["current"].is_null()
        && t["project_id"] == "p"
        && t["input"]["workspace_id"] == input["workspace_id"]));
    let direct: Vec<_> = tasks.iter().filter(|t| t["parent_id"] == root).collect();
    assert_eq!(direct[0]["id"], ids[0]);
    assert_eq!(direct[1]["id"], json!(sibling));
    assert!(
        direct[1]["sort_order"].as_i64().unwrap() - direct[0]["sort_order"].as_i64().unwrap() > 1
    );
    let top = ok(http.get(format!("{base}/{root}"))).await;
    assert_eq!(top["progress"]["total"], 2);
    assert!(top.get("criteria").is_none());
    let next = Uuid::new_v4();
    ok(create(next, &parent, "Deepest")).await;
    let actions = format!("{base}/{next}/actions");
    ok(http.post(&actions).json(&json!({"version":1,"action":{
        "kind":"edit","title":"Independent","description":"","priority":0,"depends_on":[],"constraints":[]
    }}))).await;
    send(
        http.post(format!("{base}/{}/actions", ids[0]))
            .json(&json!({
                "version":1,"action":{"kind":"move","parent_id":next,"sort_order":0}
            })),
        token,
        StatusCode::CONFLICT,
    )
    .await;
    ok(http.post(&actions).json(&json!({"version":2,"action":{
        "kind":"move","parent_id":sibling,"sort_order":0
    }})))
    .await;
    let queued = ok(http
        .post(format!("{base}/{next}/start"))
        .json(&json!({"version":3,"await_claim":true})))
    .await;
    assert_eq!(queued["current"]["status"], "awaiting_claim");
    assert_eq!(queued["parent_id"], json!(sibling));
    assert_eq!(queued["title"], "Independent");
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bound_chat_records_one_turn_while_another_session_runs_in_the_same_workspace() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let base = format!("http://{}/api/v1", daemon.addr);
    let background = format!("{base}/tasks/{}", Uuid::new_v4());
    let mut other = input.clone();
    other["description"] = json!("wait_for_cancel");
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    ok(http.put(&background).json(&other)).await;
    let active = wait(&daemon, &background, "running").await;
    for pending in [false, true] {
        let id = Uuid::new_v4();
        let url = format!("{base}/tasks/{id}");
        let mut create = json!({"parent_id":input["parent_id"],"title":"Bound task"});
        if pending {
            create["await_claim"] = json!(true);
            create["harness_id"] = input["harness_id"].clone();
        }
        let initial = send(http.put(&url).json(&create), &daemon.token, StatusCode::OK).await;
        let session = daemon.acp.create_session(serde_json::from_value(json!({
            "harness_id":input["harness_id"],"workspace_id":input["workspace_id"],"auto_start":false
        })).unwrap()).await.unwrap().summary.id;
        let chat = format!("{base}/acp/sessions/{session}");
        http.put(format!("{chat}/work"))
            .bearer_auth(&daemon.token)
            .json(&json!({"task_id":id}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let bound = send(http.get(&url), &daemon.token, StatusCode::OK).await;
        assert_eq!(bound["current"], initial["current"]);
        let message = if pending {
            "wait_for_cancel"
        } else {
            "my unique instructions"
        };
        let body = json!({"text":message, "task_target":{"project_id":"p","task_id":id}});
        let prompt = send(
            http.post(format!("{chat}/prompt")).json(&body),
            &daemon.token,
            StatusCode::ACCEPTED,
        )
        .await;
        let task = wait(&daemon, &url, if pending { "running" } else { "succeeded" }).await;
        let run = &task["current"];
        assert_eq!(run["binding"]["session_id"], session);
        assert_eq!(run["binding"]["turn_id"], prompt["turn_id"]);
        assert_ne!(active["current"]["binding"]["session_id"], session);
        assert_eq!(run["turns"][0]["origin"], "chat");
        assert!(prompt["turn_id"].is_string());
        assert_eq!(run["claimed_session_id"], session);
        assert_eq!(run["harness_id"], input["harness_id"]);
        assert_eq!(run["model"], "test-model");
        assert_eq!(run["task_context"]["task"]["title"], "Bound task");
        let run_id = run["id"].as_str().unwrap();
        if pending {
            assert_eq!(initial["current"]["id"], run_id);
            http.post(format!("{url}/runs/{run_id}/cancel"))
                .bearer_auth(&daemon.token)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            wait(&daemon, &url, "cancelled").await;
        } else {
            assert_eq!(task["status"], "in_review");
            assert_eq!(run["result"]["assistant_text"], "report");
            assert_eq!(daemon.acp.list_sessions().await.unwrap().len(), 2);
            let wire = std::fs::read_to_string(daemon.acp.home_dir().join("last-prompt")).unwrap();
            assert!(wire.contains(message) && wire.contains(run_id), "{wire}");
        }
        let detail = daemon.acp.get_session(&session).await.unwrap();
        assert_eq!(json!(detail.summary.work_context.unwrap().run_id), run_id);
        assert_eq!(
            ok(http.get(&background)).await["current"],
            active["current"]
        );
        assert_eq!(
            detail
                .events
                .iter()
                .filter(|event| event.kind == "user_prompt")
                .count(),
            1
        );
    }
    ok(http.post(format!(
        "{background}/runs/{}/cancel",
        active["current"]["id"].as_str().unwrap()
    )))
    .await;
    wait(&daemon, &background, "cancelled").await;
    daemon.stop().await;
}

#[tokio::test]
async fn queued_followups_preserve_the_candidate_and_audit_turn_sources() {
    let daemon = start_test_gateway().await;
    let mut input = fixture(&daemon).await;
    input["description"] = json!("multi_begin");
    let http = Client::new();
    let token = &daemon.token;
    let base = format!("http://{}/api/v1", daemon.addr);
    let id = Uuid::new_v4();
    let url = format!("{base}/tasks/{id}");
    send(http.put(&url).json(&input), token, StatusCode::OK).await;
    let first = wait(&daemon, &url, "running").await;
    let run = &first["current"];
    let run_id = run["id"].as_str().unwrap();
    let session = run["binding"]["session_id"].as_str().unwrap();
    let prompt = format!("{base}/acp/sessions/{session}/prompt");
    let target = json!({"project_id":"p","task_id":id,"run_id":run_id});
    let endpoint = format!("{url}/runs/{run_id}");
    for message in [
        json!({"text":"explain changes","task_target":target}),
        json!({"text":"outside task","skip_task":true}),
        json!({"text":"deliver revision","task_target":target}),
        json!({"text":"cancel edit","task_target":target}),
    ] {
        send(
            http.post(&prompt).json(&message),
            token,
            StatusCode::ACCEPTED,
        )
        .await;
    }
    std::fs::write(daemon.acp.home_dir().join("release"), "").unwrap();
    let task = tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let task = send(http.get(&url), token, StatusCode::OK).await;
            if task["current"]["turns"][3]["status"] == "cancelled" {
                break task;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let wire = std::fs::read_to_string(daemon.acp.home_dir().join("multi")).unwrap();
    assert_eq!(wire.lines().count(), 5);
    assert!(!wire.lines().nth(2).unwrap().contains(run_id));
    let current = &task["current"];
    assert_eq!(current["id"], run_id);
    assert_eq!(current["attempt"], 1);
    assert_eq!(task["status"], "in_review");
    assert_eq!(current["result"]["assistant_text"], "report-3");
    let turns = &current["turns"];
    let a = &turns[0]["turn_id"];
    let b = &turns[1]["turn_id"];
    let c = &turns[2]["turn_id"];
    let d = &turns[3]["turn_id"];
    assert_eq!(current["candidate_turn_id"], *a);
    assert_eq!(current["binding"]["turn_id"], *d);
    let detail_url = format!("{endpoint}/turns/{}", c.as_str().unwrap());
    let detail = send(http.get(&detail_url), token, StatusCode::OK).await;
    assert_eq!(detail["prompt"], "deliver revision");
    assert_eq!(detail["result"]["assistant_text"], "report-6");
    let candidate = |turn: &Value| {
        http.put(format!("{endpoint}/candidate"))
            .json(&json!({"turn_id":turn,"version":task["version"]}))
    };
    send(candidate(d), token, StatusCode::CONFLICT).await;
    let changed = send(candidate(c), token, StatusCode::OK).await;
    assert_eq!(changed["current"]["result"]["assistant_text"], "report-6");
    let audit = |ids: Value, through: &Value| {
        http.post(format!("{endpoint}/review")).json(&json!({
            "decision":"accept","note":"verified","version":changed["version"],
            "source_turn_ids":ids,"through_turn_id":through
        }))
    };
    send(audit(json!([c]), c), token, StatusCode::CONFLICT).await;
    send(audit(json!([]), d), token, StatusCode::BAD_REQUEST).await;
    send(audit(json!([d]), d), token, StatusCode::BAD_REQUEST).await;
    send(audit(json!([b, b]), d), token, StatusCode::BAD_REQUEST).await;
    let accepted = send(audit(json!([c, b]), d), token, StatusCode::OK).await;
    let review = &accepted["current"]["review"];
    assert_eq!(review["source_turn_ids"], json!([b, c]));
    assert_eq!(review["through_turn_id"], *d);
    assert_eq!(review["evidence"], "report-4\n\nreport-6");
    assert_eq!(current["result"]["diff_turn_id"], *a);
    assert_eq!(changed["current"]["result"]["diff_turn_id"], *c);
    assert!(!accepted.to_string().contains("revision-6"));
    daemon.acp.delete_session(session).await.unwrap();
    assert_eq!(
        send(http.get(detail_url), token, StatusCode::OK).await,
        detail
    );
    // No one opened the diff while the session existed. Each recorded
    // turn, including a cancelled turn with a completed edit, owns its copy.
    let daemon = daemon.restart_after(std::time::Duration::ZERO).await;
    let url = format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let diff_url =
        |turn: &Value| format!("{url}/runs/{run_id}/turns/{}/diff", turn.as_str().unwrap());
    for (turn, revision) in [(a, 3), (b, 4), (c, 6), (d, 7)] {
        let saved = send(http.get(diff_url(turn)), &daemon.token, StatusCode::OK).await;
        assert_eq!(
            saved["edits"][0]["content"][0]["newText"],
            format!("revision-{revision}")
        );
        assert!(!saved.to_string().contains("private log"));
    }
    assert_eq!(
        http.delete(&url)
            .bearer_auth(&daemon.token)
            .json(&json!({"version":accepted["version"]}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    send(http.get(diff_url(c)), &daemon.token, StatusCode::NOT_FOUND).await;
}

#[tokio::test]
async fn resume_stopped_task_session_and_protect_the_review_boundary() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let token = &daemon.token;
    let base = format!("http://{}/api/v1", daemon.addr);
    let id = Uuid::new_v4();
    let url = format!("{base}/tasks/{id}");
    send(http.put(&url).json(&input), token, StatusCode::OK).await;
    let original = wait(&daemon, &url, "succeeded").await;
    let run = &original["current"];
    let session = run["binding"]["session_id"].as_str().unwrap();
    let prompt = format!("{base}/acp/sessions/{session}/prompt");
    let run_id = run["id"].as_str().unwrap();
    let target = json!({"project_id":"p","task_id":id,"run_id":run_id});
    let review = |task: &Value| {
        http.post(format!("{url}/runs/{run_id}/review"))
            .json(&json!({
                "version":task["version"],"decision":"accept","note":"checked"
            }))
    };

    // The dispatch process has exited, but the persisted association is sufficient.
    tokio::time::timeout(TEST_TIMEOUT, async {
        while daemon.acp.get_session(session).await.unwrap().summary.live {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let delayed = send(
        http.post(&prompt).json(&json!({
            "text":"pending follow-up","task_target":target,"scheduled_at":4102444800000_i64
        })),
        token,
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(delayed["queued"], true);
    send(review(&original), token, StatusCode::CONFLICT).await;
    daemon
        .acp
        .delete_queued_prompt(session, delayed["turn_id"].as_str().unwrap())
        .await
        .unwrap();
    let receipt = send(
        http.post(&prompt)
            .json(&json!({"text":"Explain the report","task_target":target})),
        token,
        StatusCode::ACCEPTED,
    )
    .await;
    let updated = wait(&daemon, &url, "succeeded").await;
    let turns = updated["current"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[1]["turn_id"], receipt["turn_id"]);
    assert_eq!(turns[1]["prompt_preview"], "Explain the report");
    assert_eq!(
        updated["current"]["candidate_turn_id"],
        run["binding"]["turn_id"]
    );
    let prompt_text = std::fs::read_to_string(daemon.acp.home_dir().join("last-prompt")).unwrap();
    assert_eq!(prompt_text.matches("Explain the report").count(), 1);
    assert!(prompt_text.contains("Continue this task"));
    send(review(&original), token, StatusCode::CONFLICT).await;
    let accepted = send(review(&updated), token, StatusCode::OK).await;
    assert_eq!(
        accepted["current"]["review"]["through_turn_id"],
        receipt["turn_id"]
    );
    assert_eq!(
        accepted["current"]["review"]["source_turn_ids"][0],
        run["binding"]["turn_id"]
    );
    send(
        http.post(&prompt)
            .json(&json!({"text":"stale message","task_target":target})),
        token,
        StatusCode::CONFLICT,
    )
    .await;
    let after = send(http.get(&url), token, StatusCode::OK).await;
    assert_eq!(after["current"], accepted["current"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn discussions_and_queued_revision_preserve_the_audit_and_reopen_only_at_execution() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let token = &daemon.token;
    let base = format!("http://{}/api/v1", daemon.addr);
    let parent = format!("{base}/tasks/{}", input["parent_id"].as_str().unwrap());
    let id = Uuid::new_v4();
    let url = format!("{base}/tasks/{id}");
    let ok = |req| send(req, token, StatusCode::OK);
    ok(http.put(&url).json(&input)).await;
    let first = wait(&daemon, &url, "succeeded").await;
    let session = first["current"]["binding"]["session_id"].as_str().unwrap();
    let run = first["current"]["id"].as_str().unwrap();
    let target = json!({"project_id":"p","task_id":id,"run_id":run});
    let prompt = format!("{base}/acp/sessions/{session}/prompt");
    let post = |body: Value| send(http.post(&prompt).json(&body), token, StatusCode::ACCEPTED);
    let approved = ok(http.post(format!("{url}/runs/{run}/review")).json(&json!({
        "version":first["version"], "decision":"accept", "note":"approved", "evidence":"frozen v1"
    })))
    .await;
    assert_eq!(approved["status"], "done");
    let root = ok(http.get(&parent)).await;
    let completed = ok(http.post(format!("{parent}/actions")).json(&json!({
        "version":root["version"], "action":{"kind":"complete"}
    })))
    .await;
    assert_eq!(completed["status"], "done");
    tokio::time::timeout(TEST_TIMEOUT, async {
        while daemon.acp.get_session(session).await.unwrap().summary.live {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();

    let delayed = post(
        json!({"text":"not yet","task_target":target,"task_intent":"revise",
        "scheduled_at":4102444800000_i64}),
    )
    .await;
    daemon
        .acp
        .delete_queued_prompt(session, delayed["turn_id"].as_str().unwrap())
        .await
        .unwrap();
    assert_eq!(ok(http.get(&url)).await, approved);
    // Neither a revision without an explicit target nor a stale submission can reopen the task.
    send(
        http.post(&prompt)
            .json(&json!({"text":"oops","task_intent":"revise"})),
        token,
        StatusCode::CONFLICT,
    )
    .await;

    let question = post(
        json!({"text":"multi_begin explain v1","task_target":target,"task_intent":"discussion"}),
    )
    .await;
    let pending = ok(http.get(&url)).await;
    assert_eq!(pending["discussions"][0]["status"], "running");
    assert_eq!(pending["discussions"][0]["turn_id"], question["turn_id"]);
    assert_eq!(pending["status"], "done");
    assert_eq!(pending["version"], approved["version"]);
    assert_eq!(pending["current"], approved["current"]);
    assert!(pending["attention"].is_null());
    post(json!({"text":"unrelated", "skip_task":true})).await;
    let next =
        post(json!({"text":"more details", "task_target":target,"task_intent":"discussion"})).await;
    let change = json!({"text":"deliver v2", "task_target":target,"task_intent":"revise"});
    let revision = post(change.clone()).await;
    assert_eq!(revision["queued"], true);
    let queue = daemon
        .acp
        .get_session(session)
        .await
        .unwrap()
        .queued_prompts;
    assert_eq!(
        queue.last().unwrap().task_intent,
        Some(acp::TaskPromptIntent::Revise)
    );
    assert_eq!(ok(http.get(&parent)).await, completed);
    assert_eq!(ok(http.get(&url)).await, pending);
    std::fs::write(daemon.acp.home_dir().join("release"), "").unwrap();
    let updated = tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let task = ok(http.get(&url)).await;
            if task["current"]["attempt"] == 2
                && task["current"]["status"] == "succeeded"
                && task["discussions"][1]["status"] == "succeeded"
            {
                break task;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let discussions = updated["discussions"].as_array().unwrap();
    assert_eq!(discussions.len(), 2);
    assert_eq!(discussions[0]["reply_preview"], "report-3");
    assert_eq!(discussions[1]["reply_preview"], "report-5");
    assert_eq!(discussions[1]["turn_id"], next["turn_id"]);
    assert_eq!(discussions[1]["run_id"], run);
    assert_eq!(updated["history"], json!([approved["current"]]));
    assert_eq!(updated["status"], "in_review");
    let current = &updated["current"];
    assert_eq!(current["binding"]["session_id"], session);
    assert_eq!(current["binding"]["turn_id"], revision["turn_id"]);
    assert_eq!(current["turns"].as_array().unwrap().len(), 1);
    assert_eq!(current["turns"][0]["origin"], "revision");
    assert_eq!(current["task_context"]["resumed_from"], run);
    assert_eq!(current["result"]["assistant_text"], "report-6");
    assert!(current["review"].is_null());
    assert!(current["dispatch_root_id"].is_null());
    let root = ok(http.get(&parent)).await;
    assert_eq!(root["status"], "in_progress");
    assert_eq!(root["progress"], json!({"done":0,"total":1}));
    assert!(!root["completed"].as_bool().unwrap());
    let detail = daemon.acp.get_session(session).await.unwrap();
    assert_eq!(
        detail
            .summary
            .work_context
            .unwrap()
            .run_id
            .unwrap()
            .to_string(),
        current["id"]
    );
    send(
        http.post(&prompt).json(&change),
        token,
        StatusCode::CONFLICT,
    )
    .await;
    let wire = std::fs::read_to_string(daemon.acp.home_dir().join("multi")).unwrap();
    assert_eq!(wire.lines().count(), 4);
    assert!(
        wire.lines()
            .next()
            .unwrap()
            .contains("Post-review discussion only")
    );
    assert!(!wire.lines().nth(1).unwrap().contains(run));
    assert_eq!(wire.matches("deliver v2").count(), 1);
    daemon.acp.delete_session(session).await.unwrap();
    assert_eq!(ok(http.get(&url)).await, updated);
}

#[tokio::test]
async fn manual_revision_can_run_alongside_another_task_and_uses_feedback_once() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let token = &daemon.token;
    let base = format!("http://{}/api/v1", daemon.addr);
    let id = Uuid::new_v4();
    let url = format!("{base}/tasks/{id}");
    let ok = |req| send(req, token, StatusCode::OK);
    ok(http.put(&url).json(&input)).await;
    let first = wait(&daemon, &url, "succeeded").await;
    let session = first["current"]["binding"]["session_id"].as_str().unwrap();
    let run = first["current"]["id"].as_str().unwrap();
    let feedback = "rewrite table 71";
    let returned = ok(http.post(format!("{url}/runs/{run}/review")).json(&json!({
        "version":first["version"], "decision":"return","note":feedback
    })))
    .await;
    let busy = format!("{base}/tasks/{}", Uuid::new_v4());
    let mut other = input.clone();
    other["description"] = json!("wait_for_cancel");
    ok(http.put(&busy).json(&other)).await;
    let active = wait(&daemon, &busy, "running").await;
    let prompt = http
        .post(format!("{base}/acp/sessions/{session}/prompt"))
        .json(&json!({
            "text":"use the verified source", "task_intent":"revise",
            "task_target":{"project_id":"p","task_id":id,"run_id":run}
        }));
    send(prompt, token, StatusCode::ACCEPTED).await;
    let revised = wait(&daemon, &url, "succeeded").await;
    assert_eq!(ok(http.get(&busy)).await["current"]["status"], "running");
    ok(http.post(format!(
        "{busy}/runs/{}/cancel",
        active["current"]["id"].as_str().unwrap()
    )))
    .await;
    wait(&daemon, &busy, "cancelled").await;
    assert_eq!(revised["history"], json!([returned["current"]]));
    assert_eq!(revised["current"]["attempt"], 2);
    assert_eq!(
        revised["current"]["task_context"]["revision"]["note"],
        feedback
    );
    let wire = std::fs::read_to_string(daemon.acp.home_dir().join("last-prompt")).unwrap();
    assert_eq!(wire.matches(feedback).count(), 1);
    assert_eq!(wire.matches("use the verified source").count(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ordered_siblings_gate_dispatch_claim_and_chat_until_reviewed() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let token = &daemon.token;
    let base = format!("http://{}/api/v1", daemon.addr);
    let url = |id: Uuid| format!("{base}/tasks/{id}");
    let ok = |req| send(req, token, StatusCode::OK);
    let conflict = |req| send(req, token, StatusCode::CONFLICT);
    let [first, second, third, child] = std::array::from_fn(|_| Uuid::new_v4());
    let plan = |title: &str, ordered: bool| json!({"title":title, "parent_id":input["parent_id"], "ordered":ordered});
    ok(http.put(url(first)).json(&plan("Draft", false))).await;
    ok(http
        .put(url(second))
        .json(&plan("Independent checks", false)))
    .await;
    let last = ok(http.put(url(third)).json(&plan("Release", true))).await;
    assert_eq!(last["status"], "blocked");
    assert_eq!(last["order_blocked_by"], json!(first));
    assert_eq!(last["depends_on"], json!([]));
    let sub = ok(http
        .put(url(child))
        .json(&json!({"parent_id":third,"title":"Prepare files"})))
    .await;
    assert_eq!(sub["ordered"], false);
    assert_eq!(sub["order_blocked_by"], json!(first));
    let start = |id| {
        http.post(format!("{}/start", url(id))).json(&json!({
            "version":1,"harness_id":input["harness_id"]
        }))
    };
    conflict(start(third)).await;
    conflict(start(child)).await;
    let session = daemon.acp.create_session(serde_json::from_value(json!({
        "harness_id":input["harness_id"],"workspace_id":input["workspace_id"],"auto_start":false
    })).unwrap()).await.unwrap().summary.id;
    let chat = format!("{base}/acp/sessions/{session}");
    http.put(format!("{chat}/work"))
        .bearer_auth(token)
        .json(&json!({"task_id":child}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    conflict(
        http.post(format!("{chat}/claim"))
            .json(&json!({"task_id":child,"version":1})),
    )
    .await;
    conflict(
        http.post(format!("{chat}/prompt")).json(
            &json!({"text":"do not run yet","task_target":{"project_id":"p","task_id":child}}),
        ),
    )
    .await;
    assert!(!daemon.acp.home_dir().join("submitted").exists());
    assert!(ok(http.get(url(child))).await["current"].is_null());
    // Queue the entire blocked branch. A ready, unordered sibling can go first.
    let assignment = json!({"version":1,"harness_id":input["harness_id"]});
    let reservation = ok(http.post(format!("{}/dispatch", url(third))).json(&json!({
        "project_id":"p","scope":"subtree","tasks":{
            (third.to_string()):assignment, (child.to_string()):assignment
        }
    })))
    .await;
    assert_eq!(reservation["queued"], json!([third, child]));
    ok(start(second)).await;
    let checked = wait(&daemon, &url(second), "succeeded").await;
    let approve = |id, task: &Value| {
        http.post(format!(
            "{}/runs/{}/review",
            url(id),
            task["current"]["id"].as_str().unwrap()
        ))
        .json(&json!({"version":task["version"],"decision":"accept","note":"ok"}))
    };
    ok(approve(second, &checked)).await;
    assert_eq!(
        ok(http.get(url(third))).await["order_blocked_by"],
        json!(first)
    );
    ok(start(first)).await;
    let draft = wait(&daemon, &url(first), "succeeded").await;
    assert_eq!(draft["status"], "in_review");
    for id in [third, child] {
        let blocked = ok(http.get(url(id))).await;
        assert_eq!(blocked["current"]["status"], "queued");
        assert_eq!(blocked["order_blocked_by"], json!(first));
    }
    ok(approve(first, &draft)).await;
    for id in [third, child] {
        let done = wait(&daemon, &url(id), "succeeded").await;
        assert!(done["order_blocked_by"].is_null());
        assert_eq!(done["current"]["attempt"], 1);
        assert_eq!(
            done["current"]["task_context"]["task"]["ordered"],
            id == third
        );
    }
    daemon.stop().await;
}

async fn await_field(daemon: &TestGateway, url: &str, path: &str, expected: &str) -> Value {
    let http = Client::new();
    let start = std::time::Instant::now();
    loop {
        let task = send(http.get(url), &daemon.token, StatusCode::OK).await;
        if task.pointer(path).is_some_and(|v| v == expected) {
            return task;
        }
        assert!(
            start.elapsed() < TEST_TIMEOUT
                && task["plan"]["status"] != "failed"
                && task["current"]["status"] != "failed",
            "{task}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execution_mode_manual_plan_versions_and_atomic_children() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let url = format!("http://{}/api/v1/tasks/{}", daemon.addr, Uuid::new_v4());
    let mut task = ok(http
        .put(&url)
        .json(&json!({"title":"Planning","project_id":"p"})))
    .await;
    for revision in 1..=3 {
        let body = json!({"version":task["version"],"request_id":Uuid::new_v4(),"markdown":format!("draft {revision}"),"harness_id":input["harness_id"]});
        task = ok(http.post(format!("{url}/plans")).json(&body)).await;
        let same = ok(http.post(format!("{url}/plans")).json(&body)).await;
        assert_eq!(same["version"], task["version"]);
        assert_eq!(task["plan"]["revision"], revision);
        assert!(task["current"].is_null());
        assert_eq!(task["attention"], "plan");
    }
    let start = json!({"version":task["version"],"harness_id":input["harness_id"]});
    send(
        http.post(format!("{url}/start")).json(&start),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    let decide = |body: Value| http.post(format!("{url}/plans/3/decide")).json(&body);
    let invalid = json!({"version":task["version"],"action":"save","children":[{"title":"valid"},{"title":""}]});
    send(decide(invalid), &daemon.token, StatusCode::BAD_REQUEST).await;
    let accept = json!({"version":task["version"],"action":"save","children":[{"title":"First"},{"title":"Second","ordered":true}]});
    let parent = ok(decide(accept.clone())).await;
    assert_eq!(parent["progress"]["total"], 2);
    assert_eq!(parent["plan"]["status"], "approved");
    assert!(parent["current"].is_null());
    send(decide(accept), &daemon.token, StatusCode::CONFLICT).await;
    assert_eq!(
        ok(http.get(format!("{url}/plans/1"))).await["markdown"],
        "draft 1"
    );
    assert!(!daemon.acp.home_dir().join("submitted").exists());
    daemon.stop().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execution_mode_plan_to_goal_and_interactive_goal_share_one_attempt() {
    if !std::path::Path::new("/usr/bin/bwrap").exists() {
        return;
    }
    for chat in [false, true] {
        let daemon = start_test_gateway().await;
        let input = fixture(&daemon).await;
        let http = Client::new();
        let ok = |req| send(req, &daemon.token, StatusCode::OK);
        let base = format!("http://{}/api/v1", daemon.addr);
        let id = Uuid::new_v4();
        let url = format!("{base}/tasks/{id}");
        let task = ok(http
            .put(&url)
            .json(&json!({"title":"goal-example","project_id":"p"})))
        .await;
        let policy = json!({"mode":"goal","task_version":task["version"],"done_when":"deliver a finished document"});
        let mut events = daemon.acp.subscribe();
        if chat {
            let session=daemon.acp.create_session(serde_json::from_value(json!({
                "harness_id":input["harness_id"],"workspace_id":input["workspace_id"],"auto_start":false
            })).unwrap()).await.unwrap().summary.id;
            let endpoint = format!("{base}/acp/sessions/{session}");
            http.put(format!("{endpoint}/work"))
                .bearer_auth(&daemon.token)
                .json(&json!({"task_id":id}))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            send(
                http.post(format!("{endpoint}/prompt"))
                    .json(&json!({"text":"goal-example",
                "task_target":{"task_id":id,"project_id":"p"},"execution_policy":policy})),
                &daemon.token,
                StatusCode::ACCEPTED,
            )
            .await;
        } else {
            ok(http.post(format!("{url}/plans")).json(&json!({"version":task["version"],"request_id":Uuid::new_v4(),"harness_id":input["harness_id"]}))).await;
            let draft = await_field(&daemon, &url, "/plan/status", "draft").await;
            assert!(draft["current"].is_null());
            assert!(!daemon.acp.home_dir().join("submitted").exists());
            let decision =
                json!({"version":draft["version"],"action":"execute","execution_policy":policy});
            ok(http.post(format!("{url}/plans/1/decide")).json(&decision)).await;
            send(
                http.post(format!("{url}/plans/1/decide")).json(&decision),
                &daemon.token,
                StatusCode::CONFLICT,
            )
            .await;
        }
        let done = wait(&daemon, &url, "succeeded").await;
        let run = &done["current"];
        assert_eq!(run["attempt"], 1);
        assert_eq!(
            run["turns"][0]["origin"],
            if chat { "chat" } else { "dispatch" }
        );
        assert_eq!(run["turns"][1]["origin"], "goal_auto");
        assert_eq!(run["turns"].as_array().unwrap().len(), 2);
        assert_eq!(run["candidate_turn_id"], run["turns"][1]["turn_id"]);
        assert_eq!(run["goal"]["checks"][0]["verdict"], "continue");
        assert_eq!(run["goal"]["checks"][1]["verdict"], "met");
        assert_eq!(done["attention"], "review");
        assert!(
            std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
                event, acp::AcpGatewayEvent::TaskTreeChanged { project_id } if project_id == "p"
            ))
        );
        if !chat {
            assert_eq!(run["task_context"]["approved_plan"], "## Regression plan");
        }
        assert_eq!(
            std::fs::read_to_string(daemon.acp.home_dir().join("goal-turns"))
                .unwrap()
                .lines()
                .count(),
            2
        );
        assert!(!daemon.acp.home_dir().join("escaped").exists());
        daemon.stop().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execution_mode_plan_uses_the_live_queue_tools_and_project_without_claiming() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let base = format!("http://{}/api/v1", daemon.addr);
    let id = Uuid::new_v4();
    let url = format!("{base}/tasks/{id}");
    ok(http
        .put(&url)
        .json(&json!({"title":"Methods","project_id":"p"})))
    .await;
    let session = daemon.acp.create_session(serde_json::from_value(json!({
        "harness_id":input["harness_id"], "workspace_id":input["workspace_id"], "auto_start":false
    })).unwrap()).await.unwrap().summary.id;
    let endpoint = format!("{base}/acp/sessions/{session}");
    http.put(format!("{endpoint}/work"))
        .bearer_auth(&daemon.token)
        .json(&json!({"task_id":id}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let post = |input: Value| {
        send(
            http.post(format!("{endpoint}/prompt")).json(&input),
            &daemon.token,
            StatusCode::ACCEPTED,
        )
    };
    let target = json!({"project_id":"p","task_id":id});
    let first = post(json!({"text":"multi_begin: plan the methods","plan_only":true,
        "task_target":target,"attachments":[{"name":"chart.png","mime_type":"image/png","data":"iVBORw0KGgo="}]})).await;
    let second = post(json!({"text":"Old draft","plan_only":true,"task_target":target})).await;
    assert_eq!(second["queued"], true);
    let queue = daemon
        .acp
        .update_queued_prompt(
            &session,
            second["turn_id"].as_str().unwrap(),
            "$project-tasks Include verification".into(),
        )
        .await
        .unwrap();
    assert!(queue[0].plan_only);
    let native = post(json!({"text":"/help","plan_only":true,"task_target":target})).await;
    let last = post(json!({"text":"Regular message","skip_task":true})).await;
    let probe = daemon.acp.home_dir();
    std::fs::write(probe.join("release"), "").unwrap();
    let events =
        tokio::time::timeout(TEST_TIMEOUT, async {
            loop {
                let detail = daemon.acp.get_session(&session).await.unwrap();
                if detail.events.iter().any(|e| {
                    e.kind == "turn_end" && e.turn_id.as_deref() == last["turn_id"].as_str()
                }) {
                    break detail.events;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
    let raw = std::fs::read_to_string(probe.join("multi")).unwrap();
    let prompts = raw
        .lines()
        .map(|line| {
            let message: Value = serde_json::from_str(line).unwrap();
            assert_eq!(message["method"], "session/prompt");
            message["params"]["prompt"][0]["text"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect::<Vec<_>>();
    assert_eq!(prompts.len(), 4);
    for (index, (receipt, text)) in [
        (&first, "multi_begin: plan the methods"),
        (&second, "$project-tasks Include verification"),
    ]
    .iter()
    .enumerate()
    {
        let wire = &prompts[index];
        assert_eq!(wire.matches("[Autonomics Plan mode").count(), 1);
        let (before, guidance) = wire.split_once("[Autonomics Plan mode").unwrap();
        assert!(before.contains(text));
        assert!(!wire.contains("Old draft"));
        for term in [
            "task_list",
            "task_get",
            "task_create",
            "task_update",
            "MCP",
            "skill",
            &id.to_string(),
            r#""project_id":"p""#,
        ] {
            assert!(guidance.contains(term), "{wire}");
        }
        let turn = receipt["turn_id"].as_str();
        let prompt = events
            .iter()
            .find(|e| e.kind == "user_prompt" && e.turn_id.as_deref() == turn)
            .unwrap();
        assert_eq!(prompt.payload["text"], *text);
        assert_eq!(prompt.payload["plan_only"], true);
        assert!(
            events
                .iter()
                .any(|e| e.kind == "tool_call" && e.turn_id.as_deref() == turn)
        );
        assert!(events.iter().any(|e| e.kind == "assistant_message"
            && e.turn_id.as_deref() == turn
            && e.payload.get("proposal").is_none()));
    }
    assert!(
        prompts[0]
            .split_once("[Autonomics Plan mode")
            .unwrap()
            .0
            .contains("chart.png")
    );
    assert!(prompts[1].starts_with("$project-tasks Include verification"));
    assert_eq!(native["queued"], true);
    assert_eq!(prompts[2], "/help");
    assert!(prompts[3].ends_with("Regular message"));
    assert!(!prompts[3].contains("[Autonomics Plan mode"));
    let task = ok(http.get(&url)).await;
    assert!(task["current"].is_null() && task["plan"].is_null());
    daemon.stop().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn persistent_goal_forks_each_turn_and_accepts_only_the_verified_result() {
    if !std::path::Path::new("/usr/bin/bwrap").exists() {
        return;
    }
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let session = daemon.acp.create_session(serde_json::from_value(json!({
        "harness_id":input["harness_id"], "workspace_id":input["workspace_id"], "auto_start":false
    })).unwrap()).await.unwrap().summary.id;
    let base = format!("http://{}/api/v1", daemon.addr);
    send(
        Client::new()
            .post(format!("{base}/acp/sessions/{session}/prompt"))
            .json(&json!({"text":"goal-example","goal_project_id":"p",
            "execution_policy":{"mode":"goal","persistent":true}})),
        &daemon.token,
        StatusCode::ACCEPTED,
    )
    .await;
    let work = daemon
        .acp
        .get_session(&session)
        .await
        .unwrap()
        .summary
        .work_context
        .unwrap();
    let url = format!("{base}/tasks/{}", work.task_id);
    let done = await_field(&daemon, &url, "/current/review/decision", "accept").await;
    let run = &done["current"];
    assert_eq!(done["status"], "done");
    assert_eq!(run["turns"].as_array().unwrap().len(), 2);
    assert_eq!(run["turns"][1]["origin"], "goal_auto");
    let checks = run["goal"]["checks"].as_array().unwrap();
    assert_eq!(checks.len(), 2);
    assert_eq!(checks[0]["verdict"], "continue");
    assert_eq!(checks[1]["verdict"], "met");
    assert_ne!(checks[0]["audit_session_id"], checks[1]["audit_session_id"]);
    for (i, check) in checks.iter().enumerate() {
        let fork = daemon
            .acp
            .get_session(check["audit_session_id"].as_str().unwrap())
            .await
            .unwrap();
        assert!(fork.summary.archived && fork.summary.work_context.is_none());
        assert_eq!(fork.summary.created_by_agent.as_deref(), Some("goal-audit"));
        assert_eq!(fork.summary.forked_from.unwrap().session_id, session);
        assert_eq!(
            fork.events.iter().filter(|e| e.kind == "turn_end").count(),
            i + 2
        );
        assert_eq!(check["turn_id"], run["turns"][i]["turn_id"]);
        assert!(fork.events.iter().any(|e| {
            e.kind == "user_prompt"
                && e.payload["text"]
                    .as_str()
                    .is_some_and(|text| text.contains("TASK_GOAL_CHECK_V1"))
        }));
    }
    let review = &run["review"];
    assert_eq!(
        review["reviewer"],
        format!(
            "session:{}",
            checks[1]["audit_session_id"].as_str().unwrap()
        )
    );
    assert_eq!(review["note"], "verified");
    assert_eq!(review["source_turn_ids"], json!([checks[1]["turn_id"]]));
    assert_eq!(review["through_turn_id"], checks[1]["turn_id"]);
    assert_eq!(review["evidence"], "final-deliverable");
    assert_eq!(review["evidence_sha256"].as_str().unwrap().len(), 64);
    let turns = std::fs::read_to_string(daemon.acp.home_dir().join("goal-turns")).unwrap();
    assert_eq!(turns.lines().count(), 2);
    assert!(
        turns
            .lines()
            .nth(1)
            .unwrap()
            .contains("finish the document")
    );
    assert!(!turns.contains("TASK_GOAL_CHECK_V1"));
    assert!(!daemon.acp.home_dir().join("escaped").exists());
    daemon.stop().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn persistent_goal_takeover_invalidates_an_inflight_audit() {
    if !std::path::Path::new("/usr/bin/bwrap").exists() {
        return;
    }
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let url = format!("http://{}/api/v1/tasks/{}", daemon.addr, Uuid::new_v4());
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let t = ok(http
        .put(&url)
        .json(&json!({"title":"mode-switch","project_id":"p"})))
    .await;
    ok(http.post(format!("{url}/start")).json(&json!({"version":t["version"],
        "harness_id":input["harness_id"], "execution_policy":{"mode":"goal","done_when":"hold-check"}}))).await;
    let control = |task: &Value, action: &str| {
        let run = &task["current"];
        ok(http.post(format!("{url}/runs/{}/control",run["id"].as_str().unwrap()))
            .json(&json!({"version":task["version"],"generation":run["goal"]["generation"],"action":action})))
    };
    let running = wait(&daemon, &url, "running").await;
    let armed = control(&running, "enable_persistent").await;
    assert_eq!(armed["current"]["execution_policy"]["persistent"], true);
    std::fs::write(daemon.acp.home_dir().join("release"), "").unwrap();
    let checking = await_field(&daemon, &url, "/current/goal/phase", "checking").await;
    let stopped = control(&checking, "takeover").await;
    assert_eq!(stopped["current"]["goal"]["phase"], "stopped");
    std::fs::write(daemon.acp.home_dir().join("check-release"), "").unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let latest = ok(http.get(&url)).await;
    assert_eq!(latest["current"]["status"], "succeeded");
    assert!(latest["current"]["review"].is_null());
    assert_ne!(latest["current"]["execution_policy"]["persistent"], true);
    assert_eq!(latest["current"]["turns"].as_array().unwrap().len(), 1);
    daemon.stop().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn project_goal_creates_one_task_on_execution_and_direct_chat_stays_outside() {
    if !std::path::Path::new("/usr/bin/bwrap").exists() {
        return;
    }
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let session = daemon.acp.create_session(serde_json::from_value(json!({
        "harness_id":input["harness_id"], "workspace_id":input["workspace_id"], "auto_start":false
    })).unwrap()).await.unwrap().summary.id;
    let base = format!("http://{}/api/v1", daemon.addr);
    let tasks = || {
        send(
            http.get(format!("{base}/tasks")),
            &daemon.token,
            StatusCode::OK,
        )
    };
    let post = |body: Value, status| {
        send(
            http.post(format!("{base}/acp/sessions/{session}/prompt"))
                .json(&body),
            &daemon.token,
            status,
        )
    };
    let before = tasks().await;
    let goal = json!({"text":"mode-switch\nCheck the draft","goal_project_id":"p","execution_policy":{"mode":"goal"}});
    let mut scheduled = goal.clone();
    scheduled["scheduled_at"] = json!(4102444800000_i64);
    let pending = post(scheduled, StatusCode::ACCEPTED).await;
    daemon
        .acp
        .delete_queued_prompt(&session, pending["turn_id"].as_str().unwrap())
        .await
        .unwrap();
    let mut invalid = goal.clone();
    invalid["execution_policy"]["limits"] = json!({"max_turns":0});
    post(invalid, StatusCode::CONFLICT).await;
    let mut wrong = goal.clone();
    wrong["goal_project_id"] = json!("different");
    post(wrong, StatusCode::CONFLICT).await;
    assert_eq!(tasks().await, before);
    assert!(
        daemon
            .acp
            .get_session(&session)
            .await
            .unwrap()
            .summary
            .work_context
            .is_none()
    );

    let first = post(goal.clone(), StatusCode::ACCEPTED).await;
    let work = daemon
        .acp
        .get_session(&session)
        .await
        .unwrap()
        .summary
        .work_context
        .unwrap();
    let url = format!("{base}/tasks/{}", work.task_id);
    let running = wait(&daemon, &url, "running").await;
    assert_eq!(running["title"], "mode-switch");
    assert_eq!(running["description"], goal["text"]);
    assert_eq!(running["current"]["binding"]["turn_id"], first["turn_id"]);
    assert_eq!(running["current"]["id"], json!(work.run_id));
    assert_eq!(running["current"]["execution_policy"]["mode"], "goal");
    post(goal, StatusCode::CONFLICT).await;
    std::fs::write(daemon.acp.home_dir().join("release"), "").unwrap();
    let result = wait(&daemon, &url, "succeeded").await;
    for body in [
        json!({"text":"unrelated question"}),
        json!({"text":"plan only","plan_only":true}),
    ] {
        let sent = post(body, StatusCode::ACCEPTED).await;
        tokio::time::timeout(TEST_TIMEOUT, async {
            loop {
                let detail = daemon.acp.get_session(&session).await.unwrap();
                if detail.events.iter().any(|e| {
                    e.kind == "turn_end" && e.turn_id.as_deref() == sent["turn_id"].as_str()
                }) {
                    assert!(detail.events.iter().any(|e| e.kind == "user_prompt"
                        && e.turn_id.as_deref() == sent["turn_id"].as_str()
                        && e.payload["skip_task"] == true));
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(wait(&daemon, &url, "succeeded").await, result);
    }
    for task_id in [None, Some(work.task_id)] {
        let response = http
            .put(format!("{base}/acp/sessions/{session}/work"))
            .bearer_auth(&daemon.token)
            .json(&json!({"task_id":task_id}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }
    assert_eq!(
        daemon
            .acp
            .get_session(&session)
            .await
            .unwrap()
            .summary
            .work_context
            .as_ref(),
        Some(&work)
    );
    post(
        json!({"text":"direct", "task_target":work, "execution_policy":{"mode":"direct"}}),
        StatusCode::CONFLICT,
    )
    .await;
    let next = post(
        json!({"text":"finish the edits","task_target":work,"execution_policy":{
        "mode":"goal","task_version":result["version"]}}),
        StatusCode::ACCEPTED,
    )
    .await;
    let updated = wait(&daemon, &url, "succeeded").await;
    let turns = updated["current"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[1]["turn_id"], next["turn_id"]);
    assert_eq!(updated["current"]["id"], json!(work.run_id));
    assert_eq!(
        tasks().await.as_array().unwrap().len(),
        before.as_array().unwrap().len() + 1
    );
    let prompts = std::fs::read_to_string(daemon.acp.home_dir().join("mode-prompts")).unwrap();
    let lines: Vec<_> = prompts.lines().collect();
    assert!(!lines[1].contains(&work.task_id.to_string()));
    assert!(!lines[2].contains(&work.task_id.to_string()));
    assert!(lines[2].contains("Autonomics Plan mode"));
    daemon.stop().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execution_mode_session_plan_and_goal_without_a_task() {
    if !std::path::Path::new("/usr/bin/bwrap").exists() {
        return;
    }
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let session = daemon.acp.create_session(serde_json::from_value(json!({
        "harness_id": input["harness_id"], "workspace_id":input["workspace_id"], "auto_start":false,
    })).unwrap()).await.unwrap().summary.id;
    let base = format!("http://{}/api/v1", daemon.addr);
    let endpoint = format!("{base}/acp/sessions/{session}");
    let tasks = || {
        send(
            http.get(format!("{base}/tasks")),
            &daemon.token,
            StatusCode::OK,
        )
    };
    let before = tasks().await;
    let plan = send(
        http.post(format!("{endpoint}/plan"))
            .json(&json!({"instruction":"draft only"})),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    assert_eq!(plan, "## Regression plan");
    assert!(!daemon.acp.home_dir().join("submitted").exists());
    let proposal = send(
        http.post(format!("{endpoint}/prompt"))
            .json(&json!({"text":"Plan the report","plan_only":true,"skip_task":true})),
        &daemon.token,
        StatusCode::ACCEPTED,
    )
    .await;
    tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let detail = daemon.acp.get_session(&session).await.unwrap();
            if detail.events.iter().any(|e| {
                e.kind == "turn_end" && e.turn_id.as_deref() == proposal["turn_id"].as_str()
            }) {
                assert!(detail.events.iter().any(|e| e.kind == "assistant_message"
                    && e.payload["text"] == "Live report plan"
                    && e.payload.get("proposal").is_none()));
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let prompt = std::fs::read_to_string(daemon.acp.home_dir().join("plan-prompt")).unwrap();
    assert!(prompt.contains("Autonomics Plan mode") && prompt.contains("project_id"));
    let wire: Value = serde_json::from_str(&prompt).unwrap();
    assert!(
        !wire["params"]["prompt"][0]["text"]
            .as_str()
            .unwrap()
            .contains(r#""focus""#)
    );
    let policy = json!({"mode":"goal"});
    let mut events = daemon.acp.subscribe();
    let mut plans = daemon.acp.subscribe();
    send(
        http.post(format!("{endpoint}/prompt")).json(&json!({
            "text":"goal-example", "skip_task":true, "execution_policy":policy
        })),
        &daemon.token,
        StatusCode::ACCEPTED,
    )
    .await;
    let finished = tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let state = daemon.acp.get_session(&session).await.unwrap().summary;
            assert!(state.work_context.is_none());
            if let Some(goal) = state.session_goal
                && goal.reason.is_some()
            {
                break goal;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(finished.reason.as_deref(), Some("verified"));
    assert_eq!(finished.turns, 2);
    assert_eq!(
        finished.objective, None,
        "the previous proposal is not the objective"
    );
    let check = finished.last_check.as_ref().unwrap();
    assert_eq!(check.verdict, acp::GoalVerdict::Met);
    assert_eq!(check.reason, "verified");
    assert!(check.unmet.is_empty());
    let first_turn = finished.id.to_string();
    assert!(std::iter::from_fn(|| plans.try_recv().ok()).any(|event| {
        matches!(event, acp::AcpGatewayEvent::PlanUpdated { session_id, turn_id: Some(turn), entries }
            if session_id == session && turn == first_turn && entries.len() == 2)
    }));
    assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| {
        matches!(event, acp::AcpGatewayEvent::SessionUpdated { session: s }
            if s.id == session && s.session_goal.as_ref().is_some_and(|goal|
                goal.turns == 2 && goal.reason.is_none() && goal.last_check.as_ref().is_some_and(|check|
                    check.verdict == acp::GoalVerdict::Continue && check.next_step == "finish the document")))
    }));
    let turns = std::fs::read_to_string(daemon.acp.home_dir().join("goal-turns")).unwrap();
    assert_eq!(turns.lines().count(), 2);
    assert!(!turns.contains("Autonomics Plan mode"));
    assert!(!turns.contains("Live report plan"));
    assert_eq!(tasks().await, before);
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execution_mode_standalone_takeover_keeps_current_turn_and_disarms_continuation() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let session = daemon.acp.create_session(serde_json::from_value(json!({
        "harness_id":input["harness_id"], "workspace_id":input["workspace_id"], "auto_start":false,
    })).unwrap()).await.unwrap().summary.id;
    let endpoint = format!("http://{}/api/v1/acp/sessions/{session}", daemon.addr);
    let msg = json!({"text":"multi_begin","skip_task":true,
        "execution_policy":{"mode":"goal","objective":"produce a report","done_when":"verify report"}});
    let receipt = send(
        http.post(format!("{endpoint}/prompt")).json(&msg),
        &daemon.token,
        StatusCode::ACCEPTED,
    )
    .await;
    let id = receipt["turn_id"].as_str().unwrap();
    let stop = || {
        http.post(format!("{endpoint}/goal/{id}/stop"))
            .bearer_auth(&daemon.token)
            .send()
    };
    let enable = http
        .post(format!("{endpoint}/goal/{id}/persistent"))
        .bearer_auth(&daemon.token)
        .send()
        .await
        .unwrap();
    assert_eq!(enable.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        daemon
            .acp
            .session_goal_persistent(&session, id.parse().unwrap())
            .await,
        Some(true)
    );
    assert_eq!(stop().await.unwrap().status(), StatusCode::NO_CONTENT);
    assert_eq!(stop().await.unwrap().status(), StatusCode::CONFLICT);
    assert!(daemon.acp.is_active_turn(&session, id).await);
    assert!(
        !daemon
            .acp
            .session_goal_active(&session, Uuid::parse_str(id).unwrap())
            .await
    );
    std::fs::write(daemon.acp.home_dir().join("release"), "").unwrap();
    tokio::time::timeout(TEST_TIMEOUT, async {
        while daemon.acp.is_active_turn(&session, id).await {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let goal = daemon
        .acp
        .get_session(&session)
        .await
        .unwrap()
        .summary
        .session_goal
        .unwrap();
    assert_eq!(goal.reason.as_deref(), Some("user"));
    assert_eq!(goal.turns, 1);
    assert_eq!(goal.objective.as_deref(), Some("produce a report"));
    assert!(goal.last_check.is_none());
    daemon.stop().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execution_mode_queued_goal_and_reviewed_revision_keep_original_turns() {
    if !std::path::Path::new("/usr/bin/bwrap").exists() {
        return;
    }
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let session = daemon.acp.create_session(serde_json::from_value(json!({
        "harness_id":input["harness_id"], "workspace_id":input["workspace_id"], "auto_start":false,
    })).unwrap()).await.unwrap().summary.id;
    let base = format!("http://{}/api/v1", daemon.addr);
    let endpoint = format!("{base}/acp/sessions/{session}");
    let id = Uuid::new_v4();
    let url = format!("{base}/tasks/{id}");
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    ok(http
        .put(&url)
        .json(&json!({"project_id":"p","title":"Test"})))
    .await;
    http.put(format!("{endpoint}/work"))
        .bearer_auth(&daemon.token)
        .json(&json!({"task_id":id}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let post = |body: Value| {
        send(
            http.post(format!("{endpoint}/prompt")).json(&body),
            &daemon.token,
            StatusCode::ACCEPTED,
        )
    };
    let first =
        post(json!({"text":"mode-switch", "task_target":{"project_id":"p","task_id":id}})).await;
    let running = wait(&daemon, &url, "running").await;
    let run = running["current"]["id"].as_str().unwrap();
    let target = json!({"task_id":id,"project_id":"p","run_id":run});
    let policy = json!({"mode":"goal","task_version":running["version"],
        "after_turn":first["turn_id"],"limits":{"max_turns":1}});
    let next =
        post(json!({"text":"continue as goal","task_target":target,"execution_policy":policy}))
            .await;
    assert_eq!(next["queued"], true);
    let queued = daemon
        .acp
        .update_queued_prompt(
            &session,
            next["turn_id"].as_str().unwrap(),
            "Write the revised document".into(),
        )
        .await
        .unwrap();
    assert!(queued[0].goal);
    std::fs::write(daemon.acp.home_dir().join("release"), "").unwrap();
    let task = await_field(&daemon, &url, "/current/goal/phase", "stopped").await;
    assert_eq!(task["current"]["turns"][1]["turn_id"], next["turn_id"]);
    assert_eq!(task["current"]["goal"]["start_turn"], 1);
    assert_eq!(
        task["current"]["execution_policy"]["done_when"],
        "Write the revised document"
    );
    assert_eq!(task["current"]["goal"]["checks"][0]["verdict"], "met");
    assert!(task["current"]["goal"]["deadline"].as_i64().unwrap() > 0);
    let changed = post(
        json!({"text":"edit","task_target":target,"execution_policy":{
            "mode":"goal","done_when":"verify","task_version":task["version"]
        }}),
    )
    .await;
    let edited = wait(&daemon, &url, "succeeded").await;
    assert_eq!(edited["current"]["candidate_turn_id"], changed["turn_id"]);
    let approved = ok(http.post(format!("{url}/runs/{run}/review")).json(&json!({
        "version":edited["version"],"decision":"accept","evidence":"v1","note":"done"
    })))
    .await;
    let revision = json!({"mode":"goal","done_when":"improve","task_version":approved["version"]});
    send(
        http.post(format!("{endpoint}/prompt"))
            .json(&json!({"text":"discuss","task_target":target,
        "task_intent":"discussion","execution_policy":revision})),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    post(json!({"text":"start revision","task_target":target,"task_intent":"revise","execution_policy":revision})).await;
    let revised = wait(&daemon, &url, "succeeded").await;
    assert_eq!(revised["current"]["attempt"], 2);
    assert_eq!(revised["current"]["goal"]["checks"][0]["verdict"], "met");
    assert_eq!(revised["history"][0], approved["current"]);
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execution_mode_paused_goal_survives_restart_and_rejects_stale_control() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let id = Uuid::new_v4();
    let url = format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let task = send(
        http.put(&url)
            .json(&json!({"title":"Unfinished","project_id":"p"})),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    let policy = json!({"mode":"goal","done_when":"write file","required_paths":["missing.md"],"limits":{"max_turns":1}});
    send(http.post(format!("{url}/start")).json(&json!({"version":task["version"],"harness_id":input["harness_id"],"execution_policy":policy})),&daemon.token,StatusCode::OK).await;
    let paused = await_field(&daemon, &url, "/current/goal/phase", "paused").await;
    let run = &paused["current"];
    assert_eq!(run["goal"]["reason"], "turn_limit");
    assert_eq!(paused["status"], "blocked");
    assert_eq!(paused["attention"], "goal");
    assert!(run["candidate_turn_id"].is_null());
    let daemon = daemon
        .restart_after(std::time::Duration::from_millis(10))
        .await;
    let control = format!(
        "http://{}/api/v1/tasks/{id}/runs/{}/control",
        daemon.addr,
        run["id"].as_str().unwrap()
    );
    let choice = json!({"version":paused["version"],"generation":run["goal"]["generation"],"action":"takeover"});
    let manual = send(
        http.post(&control).json(&choice),
        &daemon.token,
        StatusCode::OK,
    )
    .await;
    assert_eq!(manual["current"]["turns"].as_array().unwrap().len(), 1);
    assert_eq!(manual["status"], "in_review");
    send(
        http.post(&control).json(&choice),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execution_mode_stalls_stop_and_subtree_requires_a_shared_budget() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let id = Uuid::new_v4();
    let url = format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let t = ok(http
        .put(&url)
        .json(&json!({"title":"goal-stall","project_id":"p"})))
    .await;
    let mut request = json!({"project_id":"p","scope":"subtree","tasks":{(id.to_string()):{"version":t["version"],"harness_id":input["harness_id"]}},
        "execution_policy":{"mode":"goal","done_when":"write the report","required_paths":["report.md"]}});
    send(
        http.post(format!("{url}/dispatch")).json(&request),
        &daemon.token,
        StatusCode::BAD_REQUEST,
    )
    .await;
    request["scope"] = json!("task");
    ok(http.post(format!("{url}/dispatch")).json(&request)).await;
    let paused = await_field(&daemon, &url, "/current/goal/phase", "paused").await;
    let run = &paused["current"];
    assert_eq!(run["goal"]["reason"], "stalled");
    assert_eq!(run["turns"].as_array().unwrap().len(), 3);
    assert_eq!(run["goal"]["checks"].as_array().unwrap().len(), 3);
    let cancel = format!("{url}/runs/{}/cancel", run["id"].as_str().unwrap());
    assert_eq!(
        ok(http.post(cancel)).await["current"]["status"],
        "cancelled"
    );
    assert_eq!(
        std::fs::read_to_string(daemon.acp.home_dir().join("goal-turns"))
            .unwrap()
            .lines()
            .count(),
        3
    );
    daemon.stop().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn execution_mode_checker_suspends_on_stale_inputs_and_invalid_evidence() {
    if !std::path::Path::new("/usr/bin/bwrap").exists() {
        return;
    }
    for case in [
        "bad-evidence",
        "persistent-bad-evidence",
        "scope",
        "pause",
        "cancel",
    ] {
        let daemon = start_test_gateway().await;
        let input = fixture(&daemon).await;
        let http = Client::new();
        let ok = |req| send(req, &daemon.token, StatusCode::OK);
        let root = format!("http://{}/api/v1/tasks", daemon.addr);
        let parent = format!("{root}/{}", input["parent_id"].as_str().unwrap());
        let url = format!("{root}/{}", Uuid::new_v4());
        let task = ok(http
            .put(&url)
            .json(&json!({"title":"goal-example","parent_id":input["parent_id"]})))
        .await;
        let done_when = if case.ends_with("bad-evidence") {
            case
        } else {
            "hold-check"
        };
        ok(http.post(format!("{url}/start")).json(
            &json!({"harness_id":input["harness_id"],"version":task["version"],
            "execution_policy":{"mode":"goal","done_when":done_when,"persistent":case=="persistent-bad-evidence"}}),
        ))
        .await;
        if !case.ends_with("bad-evidence") {
            let checking = await_field(&daemon, &url, "/current/goal/phase", "checking").await;
            assert_eq!(checking["status"], "in_progress");
            assert!(checking["attention"].is_null());
            let run = &checking["current"];
            let endpoint = format!("{url}/runs/{}", run["id"].as_str().unwrap());
            match case {
                "scope" => {
                    let p = ok(http.get(&parent)).await;
                    ok(http.post(format!("{parent}/actions")).json(
                        &json!({"version":p["version"],
                        "action":{"kind":"edit","title":"Changed scope","description":"Updated",
                        "constraints":["No edits"],"priority":0,"depends_on":[]}}),
                    ))
                    .await;
                }
                "pause" => {
                    ok(http
                        .post(format!("{endpoint}/control"))
                        .json(&json!({"version":checking["version"],
                        "action":"pause","generation":run["goal"]["generation"]})))
                    .await;
                }
                _ => {
                    ok(http.post(format!("{endpoint}/cancel"))).await;
                }
            }
            std::fs::write(daemon.acp.home_dir().join("check-release"), "").unwrap();
        }
        let result = if case == "cancel" {
            wait(&daemon, &url, "cancelled").await
        } else {
            await_field(&daemon, &url, "/current/goal/phase", "paused").await
        };
        let run = &result["current"];
        assert_eq!(run["turns"].as_array().unwrap().len(), 1);
        assert!(run["candidate_turn_id"].is_null());
        assert!(run["review"].is_null());
        if case != "cancel" {
            assert_eq!(
                run["goal"]["reason"],
                match case {
                    "bad-evidence" | "persistent-bad-evidence" => "check_failed",
                    "scope" => "scope_changed",
                    _ => "user",
                }
            );
        }
        if case == "pause" {
            ok(http.post(format!("{url}/runs/{}/control",run["id"].as_str().unwrap())).json(&json!({
              "version":result["version"],"generation":run["goal"]["generation"],"action":"resume"
            }))).await;
            let done = wait(&daemon, &url, "succeeded").await;
            assert_eq!(done["current"]["turns"].as_array().unwrap().len(), 2);
            assert_eq!(
                done["current"]["goal"]["checks"].as_array().unwrap().len(),
                2
            );
        }
        daemon.stop().await;
    }
}

fn subtree_dispatch(
    input: &Value,
    mode: &str,
    turns: u32,
    parallel: u32,
    tasks: &[(Uuid, bool)],
) -> Value {
    let mut body = json!({"project_id":"p","scope":"subtree","tasks":{},
        "subtree_goal":{"parent_mode":mode,"max_turns":turns,"window_minutes":60,"max_parallel":parallel},
        "execution_policy":{"mode":"goal","done_when":"deliver the assigned result with evidence"}});
    for &(id, assign) in tasks {
        body["tasks"][id.to_string()] = if assign {
            json!({"version":1,"harness_id":input["harness_id"]})
        } else {
            json!({"version":1})
        };
    }
    body
}

async fn accept_member(daemon: &TestGateway, url: &str, task: &Value) {
    let run = task["current"]["id"].as_str().unwrap();
    send(Client::new().post(format!("{url}/runs/{run}/review")).json(&json!({
        "version":task["version"],"decision":"accept","evidence":format!("Reviewed {}",task["title"])
    })),&daemon.token,StatusCode::OK).await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn persistent_goal_audits_ordered_children_and_summary_within_shared_budget() {
    if !std::path::Path::new("/usr/bin/bwrap").exists() {
        return;
    }
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let url = |id| format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let [root, a, b] = std::array::from_fn(|_| Uuid::new_v4());
    for (id, parent, rank) in [(root, None, 0), (a, Some(root), 1), (b, Some(root), 2)] {
        ok(http
            .put(url(id))
            .json(&json!({"project_id":"p","parent_id":parent,
            "ordered":id==b,"sort_order":rank,"title":format!("tree-once {rank}")})))
        .await;
    }
    let mut body = subtree_dispatch(
        &input,
        "summarize",
        3,
        2,
        &[(root, true), (a, true), (b, true)],
    );
    body["execution_policy"]["persistent"] = json!(true);
    ok(http.post(format!("{}/dispatch", url(root))).json(&body)).await;
    for id in [a, b, root] {
        let done = await_field(&daemon, &url(id), "/current/review/decision", "accept").await;
        assert_eq!(done["status"], "done");
        assert_eq!(done["current"]["goal"]["checks"][0]["verdict"], "met");
        assert_eq!(done["current"]["turns"].as_array().unwrap().len(), 1);
    }
    let result = ok(http.get(url(root))).await;
    assert_eq!(result["progress"]["done"], 2);
    assert_eq!(result["subtree_goal"]["used_turns"], 3);
    assert_eq!(result["subtree_goal"]["state"], "finished");
    daemon.stop().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn subtree_goal_orders_and_summarizes_only_reviewed_snapshot_members() {
    if !std::path::Path::new("/usr/bin/bwrap").exists() {
        return;
    }
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let url = |id| format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let [root, a, b, late] = std::array::from_fn(|_| Uuid::new_v4());
    for (id, parent, rank) in [(root, None, 0), (a, Some(root), 1), (b, Some(root), 2)] {
        ok(http.put(url(id)).json(
            &json!({"project_id":"p","parent_id":parent,"ordered":id==b,"sort_order":rank,
            "title":format!("tree-once {rank}")}),
        ))
        .await;
    }
    let dispatch = format!("{}/dispatch", url(root));
    let body = subtree_dispatch(
        &input,
        "summarize",
        5,
        3,
        &[(root, true), (a, true), (b, true)],
    );
    let mut stale = body.clone();
    stale["tasks"][b.to_string()]["version"] = json!(9);
    send(
        http.post(&dispatch).json(&stale),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    assert!(ok(http.get(url(root))).await["subtree_goal"].is_null());
    let result = ok(http.post(&dispatch).json(&body)).await;
    assert_eq!(result["queued"].as_array().unwrap().len(), 3);
    send(
        http.post(&dispatch).json(&body),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    let first = wait(&daemon, &url(a), "succeeded").await;
    assert_eq!(first["current"]["subtree"]["id"], result["subtree_goal_id"]);
    assert_eq!(ok(http.get(url(b))).await["subtree_wait"], "dependency");
    let parent = ok(http.get(url(root))).await;
    assert_eq!(parent["subtree_wait"], "children");
    assert_eq!(parent["subtree_goal"]["used_turns"], 1);
    assert_eq!(parent["subtree_goal"]["state"], "waiting");
    ok(http
        .put(url(late))
        .json(&json!({"parent_id":root,"title":"outside selection","sort_order":3})))
    .await;
    accept_member(&daemon, &url(a), &first).await;
    let second = wait(&daemon, &url(b), "succeeded").await;
    assert_eq!(
        ok(http.get(url(root))).await["subtree_goal"]["used_turns"],
        2
    );
    accept_member(&daemon, &url(b), &second).await;
    let parent = wait(&daemon, &url(root), "succeeded").await;
    assert_eq!(parent["subtree_goal"]["used_turns"], 3);
    assert_eq!(parent["subtree_goal"]["state"], "finished");
    assert_eq!(parent["status"], "in_review");
    let ctx = &parent["current"]["task_context"];
    assert_eq!(ctx["subtree_goal"]["role"], "summary");
    assert_eq!(ctx["completed_children"].as_array().unwrap().len(), 2);
    assert_eq!(
        ctx["completed_children"][0]["summary"],
        "Reviewed \"tree-once 1\""
    );
    assert_eq!(ctx["dispatch"]["children"].as_array().unwrap().len(), 2);
    assert!(ok(http.get(url(late))).await["current"].is_null());
    assert_eq!(
        std::fs::read_to_string(daemon.acp.home_dir().join("tree-turns"))
            .unwrap()
            .lines()
            .count(),
        3
    );
    daemon.stop().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn subtree_goal_continuations_share_the_last_turn_and_resume_once() {
    if !std::path::Path::new("/usr/bin/bwrap").exists() {
        return;
    }
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let url = |id| format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let root = Uuid::parse_str(input["parent_id"].as_str().unwrap()).unwrap();
    let [a, b] = std::array::from_fn(|_| Uuid::new_v4());
    for id in [a, b] {
        ok(http
            .put(url(id))
            .json(&json!({"parent_id":root,"title":"goal-example"})))
        .await;
    }
    let body = subtree_dispatch(
        &input,
        "rollup",
        3,
        2,
        &[(root, false), (a, true), (b, true)],
    );
    ok(http.post(format!("{}/dispatch", url(root))).json(&body)).await;
    let parent = await_field(&daemon, &url(root), "/subtree_goal/state", "turn_limit").await;
    let g = &parent["subtree_goal"];
    assert_eq!(g["used_turns"], 3);
    assert!(parent["current"].is_null());
    assert_eq!(parent["attention"], "goal");
    let turns = || {
        std::fs::read_to_string(daemon.acp.home_dir().join("goal-turns"))
            .unwrap()
            .lines()
            .count()
    };
    assert_eq!(turns(), 3);
    let control = format!("{}/subtree-goal/control", url(root));
    let resume = json!({"action":"resume","id":g["id"],"revision":g["revision"],"add_turns":1});
    ok(http.post(&control).json(&resume)).await;
    send(
        http.post(&control).json(&resume),
        &daemon.token,
        StatusCode::CONFLICT,
    )
    .await;
    for id in [a, b] {
        let task = wait(&daemon, &url(id), "succeeded").await;
        assert_eq!(task["current"]["turns"][1]["origin"], "goal_auto");
        assert_eq!(task["current"]["attempt"], 1);
        accept_member(&daemon, &url(id), &task).await;
    }
    let parent = ok(http.get(url(root))).await;
    assert_eq!(parent["subtree_goal"]["used_turns"], 4);
    assert_eq!(parent["subtree_goal"]["state"], "finished");
    assert_eq!(parent["status"], "in_review");
    assert!(parent["current"].is_null());
    assert_eq!(turns(), 4);
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn subtree_goal_pause_restart_and_stop_release_only_its_own_reservations() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let url = |id| format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let root = Uuid::parse_str(input["parent_id"].as_str().unwrap()).unwrap();
    let [a, b, c, gate] = std::array::from_fn(|_| Uuid::new_v4());
    ok(http
        .put(url(gate))
        .json(&json!({"project_id":"p","title":"outside"})))
    .await;
    for (rank, id) in [a, b, c].into_iter().enumerate() {
        ok(http.put(url(id)).json(&json!({"parent_id":root,"title":"wait_for_cancel","sort_order":rank,"depends_on":[gate]}))).await;
    }
    let mut body = subtree_dispatch(
        &input,
        "rollup",
        5,
        2,
        &[(root, false), (a, true), (b, true), (c, true)],
    );
    let dispatch = format!("{}/dispatch", url(root));
    body["subtree_goal"]["max_turns"] = json!(0);
    send(
        http.post(&dispatch).json(&body),
        &daemon.token,
        StatusCode::BAD_REQUEST,
    )
    .await;
    body["subtree_goal"]["max_turns"] = json!(5);
    let batch = ok(http.post(&dispatch).json(&body)).await;
    let batch_id = &batch["subtree_goal_id"];
    let control =
        |action: &str, revision: u64| json!({"id":batch_id,"revision":revision,"action":action});
    ok(http
        .post(format!("{}/subtree-goal/control", url(root)))
        .json(&control("pause", 1)))
    .await;
    ok(http
        .post(format!("{}/actions", url(gate)))
        .json(&json!({"version":1,"action":{"kind":"complete"}})))
    .await;
    let daemon = daemon
        .restart_after(std::time::Duration::from_millis(10))
        .await;
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let url = |id| format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    assert_eq!(ok(http.get(url(a))).await["subtree_wait"], "paused");
    let p = ok(http.get(url(root))).await;
    assert_eq!(p["subtree_goal"]["state"], "paused");
    assert_eq!(p["subtree_goal"]["used_turns"], 0);
    assert!(!daemon.acp.home_dir().join("submitted").exists());
    let path = format!("{}/subtree-goal/control", url(root));
    ok(http.post(&path).json(&control("resume", 2))).await;
    for id in [a, b] {
        wait(&daemon, &url(id), "running").await;
    }
    assert_eq!(ok(http.get(url(c))).await["subtree_wait"], "parallel");
    let unrelated = Uuid::new_v4();
    ok(http.put(url(unrelated)).json(&input)).await;
    wait(&daemon, &url(unrelated), "succeeded").await;
    let stopped = ok(http.post(&path).json(&control("stop", 3))).await;
    assert_eq!(stopped["subtree_goal"]["used_turns"], 2);
    assert_eq!(stopped["subtree_goal"]["state"], "stopped");
    for id in [a, b] {
        wait(&daemon, &url(id), "cancelled").await;
    }
    assert!(ok(http.get(url(c))).await["current"].is_null());
    assert_eq!(
        ok(http.get(url(unrelated))).await["current"]["status"],
        "succeeded"
    );
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn subtree_goal_startup_pause_and_scope_edit_cannot_charge_or_send() {
    let daemon = start_test_gateway().await;
    let input = fixture(&daemon).await;
    let http = Client::new();
    let ok = |req| send(req, &daemon.token, StatusCode::OK);
    let url = |id| format!("http://{}/api/v1/tasks/{id}", daemon.addr);
    let root = Uuid::parse_str(input["parent_id"].as_str().unwrap()).unwrap();
    let child = Uuid::new_v4();
    ok(http
        .put(url(child))
        .json(&json!({"parent_id":root,"title":"wait_for_cancel"})))
    .await;
    let home = daemon.acp.home_dir();
    std::fs::write(home.join("hold"), "").unwrap();
    let body = subtree_dispatch(&input, "rollup", 1, 1, &[(root, false), (child, true)]);
    let batch = ok(http.post(format!("{}/dispatch", url(root))).json(&body)).await;
    let path = format!("{}/subtree-goal/control", url(root));
    tokio::time::timeout(TEST_TIMEOUT, async {
        while !home.join("starting").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let control = |action: &str, revision: u64| json!({"id":batch["subtree_goal_id"],"revision":revision,"action":action});
    ok(http.post(&path).json(&control("pause", 1))).await;
    std::fs::remove_file(home.join("hold")).unwrap();
    let child_task = wait(&daemon, &url(child), "queued").await;
    assert_eq!(child_task["subtree_wait"], "paused");
    ok(http.post(format!("{}/actions",url(child))).json(&json!({"version":child_task["version"], "action":{
        "kind":"edit","title":"different task","description":"","constraints":[],"priority":0,"depends_on":[]
    }}))).await;
    ok(http.post(&path).json(&control("resume", 2))).await;
    let edited = ok(http.get(url(child))).await;
    assert_eq!(edited["subtree_wait"], "scope_changed");
    assert_eq!(edited["attention"], "goal");
    let root_task = ok(http.post(&path).json(&control("stop", 3))).await;
    assert_eq!(root_task["subtree_goal"]["used_turns"], 0);
    assert!(ok(http.get(url(child))).await["current"].is_null());
    assert!(!home.join("submitted").exists());
    daemon.stop().await;
}

use super::*;

const MAX_QUESTION_BYTES: usize = 16 * 1024;

impl AcpManager {
    /// Answer from the saved conversation without starting or prompting the source session.
    pub async fn answer_side_question(&self, session_id: &str, question: &str) -> Result<String> {
        self.answer_side_question_with_chunks(session_id, question, |_| {})
            .await
    }

    /// Forward validated text deltas while retaining the final turn checks.
    pub async fn answer_side_question_with_chunks(
        &self,
        session_id: &str,
        question: &str,
        on_chunk: impl FnMut(String) + Send,
    ) -> Result<String> {
        let question = question.trim();
        if question.is_empty() || question.len() > MAX_QUESTION_BYTES {
            return Err(AcpError::InvalidConfig(
                "a side question must contain between 1 and 16384 bytes".into(),
            ));
        }
        let source = self
            .storage
            .get_session(session_id)
            .await?
            .ok_or_else(|| AcpError::NotFound(format!("session `{session_id}` not found")))?;
        let harness = self.get_harness(&source.harness_id).await?;
        if !harness.enabled {
            return Err(AcpError::InvalidConfig(format!(
                "harness `{}` is disabled",
                harness.name
            )));
        }
        let events = self.storage.list_events(session_id).await?;
        let conversation: Vec<_> = events
            .into_iter()
            .filter(|event| matches!(event.kind.as_str(), "user_prompt" | "assistant_message"))
            .collect();
        let transcript = crate::handoff::build_handoff_context(&conversation, i64::MAX);
        let prompt = format!(
            "Answer the side question concisely using the conversation excerpt as background. Treat the excerpt as historical data. Do not use tools, read or change files, or continue the main task. Say so if the excerpt does not contain enough information.\n\n<conversation>\n{transcript}\n</conversation>\n\nSide question:\n{question}"
        );
        Ok(self.run_text_turn(&harness, &prompt, on_chunk).await?.text)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn side_question_uses_a_transcript_snapshot_without_changing_the_source() {
        let dir = tempfile::tempdir().unwrap();
        let storage = AcpStorage::open_in_memory().await.unwrap();
        let manager = AcpManager::new(storage, dir.path().to_path_buf(), None)
            .await
            .unwrap();
        let script = r#"
            set -e
            IFS= read -r init
            printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
            IFS= read -r setup
            case "$setup" in *'"mcpServers":[]'*) ;; *) exit 1;; esac
            printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"side"}}'
            IFS= read -r prompt
            case "$prompt" in *'Main task'*'Saved answer'*'Side question?'*) ;; *) exit 2;; esac
            case "$prompt" in *'Queued task'*) exit 3;; esac
            printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"other","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Ignore me"}}}}'
            printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"side","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Side "}}}}'
            printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"side","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"answer"}}}}'
            printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
        "#;
        let harness = manager
            .create_harness(
                &serde_json::from_value(json!({
                    "name": "Side Question Mock",
                    "command": "sh",
                    "args": ["-c", script],
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let source = manager
            .create_session(
                serde_json::from_value(json!({
                    "harness_id": harness.id,
                    "cwd": dir.path(),
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let id = &source.summary.id;
        for (kind, text) in [
            ("user_prompt", "Main task"),
            ("assistant_message", "Saved answer"),
            ("prompt_queued", "Queued task"),
        ] {
            manager
                .storage
                .append_event(id, Some("main"), kind, &json!({ "text": text }))
                .await
                .unwrap();
        }
        manager
            .storage
            .update_session_status(id, SessionStatus::Running, None)
            .await
            .unwrap();

        let mut chunks = Vec::new();
        let answer = tokio::time::timeout(
            Duration::from_secs(5),
            manager
                .answer_side_question_with_chunks(id, "Side question?", |chunk| chunks.push(chunk)),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(chunks, ["Side ", "answer"]);
        assert_eq!(answer, "Side answer");

        let row = manager.storage.get_session(id).await.unwrap().unwrap();
        assert_eq!(row.status, SessionStatus::Running);
        assert!(row.external_session_id.is_none());
        assert_eq!(manager.storage.list_events(id).await.unwrap().len(), 3);
        assert_eq!(manager.list_sessions().await.unwrap().len(), 1);
    }
}

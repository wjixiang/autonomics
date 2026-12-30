//! Submit a single prompt to an external ACP harness via the gateway.

use std::io::{IsTerminal, Read, Write};
use std::path::Path;
use std::time::Duration;

use headless::RunError;
use headless::acp_runner::{AcpRunConfig, run_acp};
use headless::processor::{HumanProcessor, JsonlProcessor, OutputProcessor};
use i18n::t;
use tokio_util::sync::CancellationToken;

use crate::cli::RunArgs;

const EXIT_COMPLETED: i32 = 0;
const EXIT_TURN_FAILED: i32 = 1;
const EXIT_CANCELLED: i32 = 2;
const EXIT_STARTUP: i32 = 3;

pub fn run_headless(args: RunArgs) -> color_eyre::Result<()> {
    let prompt = match resolve_prompt(args.prompt.clone()) {
        Ok(prompt) => prompt,
        Err(message) => {
            eprintln!("error: {message}");
            std::process::exit(EXIT_STARTUP);
        }
    };
    let prompt_hash = headless::manifest::prompt_hash(&prompt);
    let run_id = uuid::Uuid::new_v4();
    let runtime = tokio::runtime::Runtime::new()
        .map_err(|e| color_eyre::eyre::eyre!("failed to build tokio runtime: {e}"))?;
    let cancel = CancellationToken::new();
    let ctrl_cancel = cancel.clone();
    let _ctrl_task = runtime.spawn(async move {
        loop {
            if tokio::signal::ctrl_c().await.is_err() {
                break;
            }
            ctrl_cancel.cancel();
        }
    });
    runtime.block_on(async {
        let config = AcpRunConfig {
            run_id,
            prompt,
            harness: args.harness,
            workspace_id: args.workspace,
            title: args.name,
            model: args.model,
            timeout: args.timeout.map(Duration::from_secs),
            cancel,
        };
        let result = if args.json {
            let mut processor = JsonlProcessor::new(std::io::stdout());
            let result = run_acp(config, &mut processor).await;
            write_last_message(
                args.output_last_message.as_deref(),
                processor.last_message(),
            );
            result
        } else {
            let mut processor = HumanProcessor::new(std::io::stderr(), std::io::stdout());
            let result = run_acp(config, &mut processor).await;
            write_last_message(
                args.output_last_message.as_deref(),
                processor.last_message(),
            );
            result
        };

        match result {
            Ok((summary, model_used)) => {
                if let Some(path) = args.manifest.as_deref() {
                    let meta = headless::manifest::ManifestMeta {
                        run_id,
                        prompt_hash,
                        model: model_used.unwrap_or_default(),
                    };
                    let manifest = headless::manifest::RunManifest::new(meta, &summary);
                    if let Err(e) = manifest.write_to(path) {
                        eprintln!(
                            "{}",
                            t!(
                                "cli.run.manifestWriteFailed",
                                path = path.display(),
                                error = e
                            )
                        );
                    }
                }
                std::process::exit(match summary.outcome {
                    headless::processor::Outcome::Completed => EXIT_COMPLETED,
                    headless::processor::Outcome::Failed => EXIT_TURN_FAILED,
                    headless::processor::Outcome::Cancelled => EXIT_CANCELLED,
                    headless::processor::Outcome::Unknown => EXIT_TURN_FAILED,
                })
            }
            Err(error) => {
                eprintln!("error: {error}");
                if matches!(error, RunError::Cancelled) {
                    std::process::exit(EXIT_CANCELLED);
                }
                std::process::exit(EXIT_STARTUP);
            }
        }
    })
}

fn resolve_prompt(arg_prompt: Option<String>) -> Result<String, String> {
    let stdin_is_tty = std::io::stdin().is_terminal();
    match arg_prompt {
        Some(prompt) if prompt != "-" => {
            if stdin_is_tty {
                return Ok(prompt);
            }
            let mut piped = String::new();
            let _ = std::io::stdin().read_to_string(&mut piped);
            if piped.trim().is_empty() {
                return Ok(prompt);
            }
            let mut combined = format!("{prompt}\n\n<stdin>\n{piped}");
            if !piped.ends_with('\n') {
                combined.push('\n');
            }
            combined.push_str("</stdin>");
            Ok(combined)
        }
        from_stdin => {
            if from_stdin.is_none() && stdin_is_tty {
                return Err(t!("cli.run.noPrompt").into_owned());
            }
            let mut prompt = String::new();
            let _ = std::io::stdin().read_to_string(&mut prompt);
            if prompt.trim().is_empty() {
                return Err(t!("cli.run.emptyStdinPrompt").into_owned());
            }
            Ok(prompt)
        }
    }
}

/// Write the final agent message to the `-o` file. Codex behavior: the
/// file is written even when no message exists (empty content + stderr
/// warning), so scripts always have an artifact.
fn write_last_message(path: Option<&Path>, message: Option<&str>) {
    let Some(path) = path else { return };
    let content = message.unwrap_or("");
    if message.is_none() {
        eprintln!(
            "{}",
            t!("cli.run.lastMessageEmptyWarning", path = path.display())
        );
    }
    if let Err(e) = std::fs::write(path, content) {
        eprintln!(
            "{}",
            t!(
                "cli.run.lastMessageWriteFailed",
                path = path.display(),
                error = e
            )
        );
    }
    let _ = std::io::stdout().flush();
}

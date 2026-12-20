//! Arguments for the headless run subcommand.

use std::path::PathBuf;

use clap::Args;

#[derive(Debug, Args)]
pub struct RunArgs {
    /// Task prompt. If omitted (or `-`), read from stdin; piped stdin
    /// alongside a positional prompt is appended as a `<stdin>` block.
    #[arg(value_name = "PROMPT")]
    pub prompt: Option<String>,

    /// Print events to stdout as JSONL, one per line. Progress and
    /// warnings still go to stderr.
    #[arg(long)]
    pub json: bool,

    /// Write the agent's final message to FILE (empty content when the
    /// turn produced no message).
    #[arg(long, short = 'o', value_name = "FILE")]
    pub output_last_message: Option<PathBuf>,

    /// Enabled ACP harness name or ID, as configured in Autonomics ARE.
    #[arg(long, value_name = "HARNESS")]
    pub harness: String,

    /// Saved ACP workspace ID. Defaults to the current directory.
    #[arg(long, value_name = "WORKSPACE_ID")]
    pub workspace: Option<String>,

    /// Title of the new ACP session.
    #[arg(long, default_value = "CLI prompt", value_name = "TITLE")]
    pub name: String,

    /// Model ID advertised by the external harness. Uses its default if omitted.
    #[arg(long, value_name = "MODEL_ID")]
    pub model: Option<String>,

    /// Wall-clock budget in seconds for the whole run. On expiry the run
    /// is cancelled (exit code 2).
    #[arg(long, value_name = "SECS")]
    pub timeout: Option<u64>,

    /// Write a JSON run manifest (prompt hash, model, usage, status) to
    /// this file after the run, whatever the outcome.
    #[arg(long, value_name = "FILE")]
    pub manifest: Option<PathBuf>,
}

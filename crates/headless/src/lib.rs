//! Headless external ACP execution and its JSONL contract.

#![deny(clippy::print_stdout)]

pub mod acp_runner;
pub mod event;
pub mod manifest;
pub mod processor;

use event::{Telemetry, Usage};
use thiserror::Error;
use uuid::Uuid;

/// Terminal outcome of a completed headless run.
#[derive(Debug, Clone)]
pub struct RunSummary {
    pub run_id: Uuid,
    pub outcome: processor::Outcome,
    pub agent_path: String,
    pub last_message: Option<String>,
    pub wall_time_secs: f64,
    /// Cumulative usage across all turns, when any was reported.
    pub usage: Option<Usage>,
    pub turns: u64,
    /// Tool calls that completed during the run.
    pub tool_calls: u64,
    /// Aggregated telemetry for this invocation.
    pub telemetry: Telemetry,
}

/// Startup-phase failures — distinct from a failed *turn*, which is a
/// measured result of the run, not an infrastructure error. The CLI maps
/// these to a different exit code (3) than turn failure (1).
#[derive(Debug, Error)]
pub enum RunError {
    #[error("gateway error: {0}")]
    Gateway(String),
    #[error("agent spawn failed: {message}")]
    Spawn { message: String },
    #[error("prompt delivery failed: {message}")]
    Send { message: String },
    #[error("run cancelled")]
    Cancelled,
}

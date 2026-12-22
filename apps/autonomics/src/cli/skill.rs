//! CLI arguments for `autonomics skill` subcommands.

use std::path::PathBuf;

use clap::{Args, Subcommand};

#[derive(Debug, Args)]
pub struct SkillArgs {
    #[command(subcommand)]
    pub action: SkillAction,
}

#[derive(Debug, Subcommand)]
pub enum SkillAction {
    /// List bundled Autonomics system skills and their Daemon-API metadata.
    List(SkillListArgs),

    /// Export one or more bundled system skill packages to a directory.
    Export(SkillExportArgs),

    /// Install or update bundled system skills globally for one or more
    /// external agent providers using the shared Autonomics skill ledger.
    Install(SkillInstallArgs),
}

#[derive(Debug, Args)]
pub struct SkillListArgs {
    /// Emit machine-readable JSON.
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct SkillExportArgs {
    /// Destination directory where `<skill-id>/` folders will be written.
    #[arg(long)]
    pub dir: PathBuf,

    /// Skill IDs to export (defaults to all bundled system skills).
    #[arg(long = "skill")]
    pub skills: Vec<String>,
}

#[derive(Debug, Args)]
pub struct SkillInstallArgs {
    /// Skill IDs to install (defaults to all bundled system skills).
    #[arg(long = "skill")]
    pub skills: Vec<String>,

    /// Target skill provider IDs (e.g. `codex`, `claude-code`, `gemini`).
    /// Repeat `--provider` for multiple agents; omit to install only to the
    /// shared `~/.agents/skills/` root.
    #[arg(long = "provider")]
    pub providers: Vec<String>,
}

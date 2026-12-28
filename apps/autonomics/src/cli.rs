//! CLI argument definitions for `autonomics`.
//!
//! Kept separate from command implementations so subcommand behavior can be
//! changed without touching clap metadata.
//!
//! Layout mirrors `commands/`: each subcommand's clap types live in a sibling
//! module here (`cli/tui.rs`, `cli/bib.rs`, …), paired with its implementation
//! module (`commands/tui.rs`, `commands/bib.rs`, …). Adding a subcommand means
//! adding one module on each side.
//!
//! All argument types are re-exported at this module's root so importers can
//! keep using flat paths like `tui::cli::{Command, TuiArgs}`.

mod bib;
mod browser;
mod config;
mod mcp;
mod run;
mod serve;
mod skill;

use clap::{Parser, Subcommand};

pub use bib::{
    BibAction, BibArgs, ExportArgs, InfoArgs, ListArgs, ReextractArgs, RequestsArgs, UploadArgs,
};
pub use browser::{
    BrowserAction, BrowserArgs, ConsoleArgs, DialogAcceptArgs, DialogAction, DialogArgs, FillArgs,
    GotoArgs, GuideArgs, GuideTopic, PressArgs, ScreenshotArgs, ScrollArgs, ScrollDirection,
    SelectArgs, SnapshotArgs, TabAction, TabArgs, TabCreateArgs, TabTargetArgs, TargetArgs,
    TypeArgs, WaitArgs, WaitLoadState,
};
pub use config::{ConfigAction, ConfigArgs, Format};
pub use mcp::{
    McpAction, McpAddArgs, McpArgs, McpConnectArgs, McpImportPasteArgs, McpListArgs,
    McpServerTargetArgs, McpStdioBridgeArgs,
};
pub use run::RunArgs;
pub use serve::{ServeAction, ServeArgs};
pub use skill::{SkillAction, SkillArgs, SkillExportArgs, SkillInstallArgs, SkillListArgs};

#[derive(Debug, Parser)]
#[command(about = "Autonomics ARE — Agentic Research Environment")]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Manage the local Harrier CPU model through the gateway.
    #[command(subcommand)]
    Embedding(EmbeddingAction),

    /// Bibliography management — upload full-text PDFs, list pending requests.
    Bib(BibArgs),

    /// Drive the browser built into the Autonomics desktop app (snapshot,
    /// read, and later act on tabs the user shares with this agent).
    Browser(BrowserArgs),

    /// Execute one prompt with an external ACP harness
    Run(RunArgs),

    /// Run the resident backend gateway daemon (agents keep running
    /// after frontends disconnect). See `status` / `stop` / `restart`
    /// actions.
    Serve(ServeArgs),

    /// Read and change the unified configuration
    /// (`<state_dir>/config.db`): show, get, set, unset, export, import.
    Config(ConfigArgs),

    /// Manage host-managed MCP servers (`list`, `add`, `import-paste`, `probe`,
    /// `remove`) and run MCP stdio bridges (`connect`, `stdio-bridge`).
    Mcp(McpArgs),

    /// Manage bundled Autonomics Daemon-API system skills (`list`, `export`,
    /// `install`) without requiring MCP.
    Skill(SkillArgs),
}

#[cfg(test)]
#[path = "cli_tests.rs"]
mod cli_tests;

#[derive(Debug, Subcommand)]
pub enum EmbeddingAction {
    /// Manage the active Wiki's local index through the gateway.
    Index {
        #[arg(long,default_value="wiki",value_parser=["wiki"])]
        library: String,
        #[command(subcommand)]
        command: WikiIndexCommand,
    },
    /// Print local installation, job and worker status.
    Status,
    /// Verify and install from embeddings/inbox, the configured HTTPS mirror, or Hugging Face.
    Install,
    /// Stop the current installation by its job ID.
    Cancel { job_id: String },
    /// Run fixed input through the CPU worker.
    Probe,
    /// Release the resident worker without deleting weights.
    Unload,
    /// Remove installed model files only. Unload a running worker first.
    Uninstall,
}

#[derive(Debug, Subcommand)]
pub enum WikiIndexCommand {
    /// Preview indexing the current Wiki with the pinned default profile.
    Plan {
        #[arg(long)]
        no_md: bool,
        #[arg(long)]
        no_notes: bool,
    },
    /// Confirm the plan ID and revision returned by plan.
    Enable {
        #[arg(long)]
        plan_id: String,
        #[arg(long)]
        revision: i64,
    },
    /// Print binding, source revision, coverage and progress.
    Status,
    /// Apply an explicit maintenance action to a known revision.
    Maintain {
        #[arg(value_parser=["pause","resume","retry","rebuild","cancel_build","rollback","disable","purge"])]
        action: String,
        #[arg(long)]
        revision: i64,
    },
    /// Run a hybrid Wiki search, optionally allowing keyword fallback.
    Search {
        query: String,
        #[arg(long)]
        tag: Vec<String>,
        #[arg(long)]
        fallback: bool,
    },
}

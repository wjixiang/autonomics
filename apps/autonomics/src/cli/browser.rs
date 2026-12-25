//! CLI arguments for `autonomics browser` subcommands.
//!
//! The option set is global so `autonomics browser snapshot -i --json` and
//! `autonomics browser --json snapshot -i` both parse.

use clap::{Args, Subcommand, ValueEnum};

#[derive(Debug, Args)]
pub struct BrowserArgs {
    #[command(subcommand)]
    pub action: BrowserAction,

    /// Print the full response envelope as JSON instead of text.
    #[arg(long, global = true)]
    pub json: bool,

    /// Tab to operate on. Required when more than one tab is shared.
    #[arg(long, global = true)]
    pub page: Option<String>,

    /// Fail with `browser_url_mismatch` unless the page URL contains this text.
    #[arg(long, global = true)]
    pub expect_url: Option<String>,

    /// Give up after this many milliseconds.
    #[arg(long, global = true, default_value_t = 15_000)]
    pub timeout: u64,

    /// Agent identity. Defaults to `acp:$AUTONOMICS_SESSION_ID`.
    #[arg(long, global = true)]
    pub agent: Option<String>,
}

#[derive(Debug, Subcommand)]
pub enum BrowserAction {
    /// Show bridge state and the tabs shared with this agent.
    Status,

    /// Print the usage guide. Same text as the `autonomics-browser` skill.
    Guide(GuideArgs),

    /// List shared tabs.
    Tab(TabArgs),

    /// Accessibility tree of the page; `-i` keeps interactive nodes only.
    Snapshot(SnapshotArgs),

    /// Visible text of the page.
    Read,
}

#[derive(Debug, Args)]
pub struct GuideArgs {
    #[arg(long, value_enum, default_value_t = GuideTopic::All)]
    pub topic: GuideTopic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum GuideTopic {
    Commands,
    Troubleshooting,
    All,
}

#[derive(Debug, Args)]
pub struct TabArgs {
    #[command(subcommand)]
    pub action: TabAction,
}

#[derive(Debug, Subcommand)]
pub enum TabAction {
    /// List the tabs shared with this agent.
    List,

    /// The tab commands target without `--page`.
    Current,
}

#[derive(Debug, Args)]
pub struct SnapshotArgs {
    /// Keep only interactive nodes (those with a `ref`).
    #[arg(short = 'i', long)]
    pub interactive: bool,
}

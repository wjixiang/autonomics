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

    /// Manage shared or agent-created browser tabs.
    Tab(TabArgs),

    /// Navigate the tab to an HTTP or HTTPS URL.
    Goto(GotoArgs),

    /// Navigate back one entry in tab history.
    Back,

    /// Navigate forward one entry in tab history.
    Forward,

    /// Reload the current page.
    Reload,

    /// Accessibility tree of the page; `-i` keeps interactive nodes only.
    Snapshot(SnapshotArgs),

    /// Visible text of the page.
    Read,

    /// Click an element by `@eN` reference or `--selector`.
    Click(ClickArgs),

    /// Replace the value of a text input or textarea.
    Fill(FillArgs),

    /// Scroll the page vertically.
    Scroll(ScrollArgs),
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

    /// Open a new tab (requires tab-creation permission).
    Create(TabCreateArgs),

    /// Focus a shared tab in the workbench.
    Switch(TabTargetArgs),

    /// Close a tab that this agent created.
    Close(TabTargetArgs),
}

#[derive(Debug, Args)]
pub struct TabCreateArgs {
    /// HTTP or HTTPS URL to open in the new tab.
    #[arg(long)]
    pub url: String,
}

#[derive(Debug, Args)]
pub struct TabTargetArgs {
    /// Target tab id from `tab list`.
    pub id: String,
}

#[derive(Debug, Args)]
pub struct GotoArgs {
    /// HTTP or HTTPS URL to load.
    pub url: String,
}

#[derive(Debug, Args)]
pub struct SnapshotArgs {
    /// Keep only interactive nodes (those with a `ref`).
    #[arg(short = 'i', long)]
    pub interactive: bool,
}

#[derive(Debug, Args)]
pub struct ClickArgs {
    /// Element reference from `snapshot` (e.g. `@e3` or `e3`).
    #[arg(required_unless_present = "selector", conflicts_with = "selector")]
    pub reference: Option<String>,

    /// CSS selector for the element to click.
    #[arg(long, required_unless_present = "reference")]
    pub selector: Option<String>,
}

#[derive(Debug, Args)]
pub struct FillArgs {
    /// Element reference from `snapshot` (e.g. `@e4` or `e4`).
    #[arg(required_unless_present = "selector", conflicts_with = "selector")]
    pub reference: Option<String>,

    /// CSS selector for the input or textarea to fill.
    #[arg(long, required_unless_present = "reference")]
    pub selector: Option<String>,

    /// Replacement text. Do not pass secrets here; use `--value-stdin`.
    #[arg(
        long,
        required_unless_present = "value_stdin",
        conflicts_with = "value_stdin"
    )]
    pub value: Option<String>,

    /// Read replacement text from stdin (strips one trailing newline).
    #[arg(long, required_unless_present = "value")]
    pub value_stdin: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum ScrollDirection {
    Up,
    Down,
}

#[derive(Debug, Args)]
pub struct ScrollArgs {
    /// Scroll direction.
    #[arg(long, value_enum)]
    pub direction: ScrollDirection,

    /// Distance in pixels (1 to 4000, default 400).
    #[arg(long, default_value_t = 400)]
    pub amount: u32,
}

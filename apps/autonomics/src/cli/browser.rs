//! CLI arguments for `autonomics browser` subcommands.
//!
//! The option set is global so `autonomics browser snapshot -i --json` and
//! `autonomics browser --json snapshot -i` both parse.

use std::path::PathBuf;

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

    /// Capture a PNG screenshot of the tab.
    Screenshot(ScreenshotArgs),

    /// Click an element by `@eN` reference or `--selector`.
    Click(TargetArgs),

    /// Double-click an element by `@eN` reference or `--selector`.
    Dblclick(TargetArgs),

    /// Replace the value of a text input or textarea.
    Fill(FillArgs),

    /// Type text into the currently focused element via trusted key events.
    Type(TypeArgs),

    /// Send a single key or key combination (e.g. `Enter`, `Escape`, `Control+a`).
    Press(PressArgs),

    /// Choose an `<option>` by value in a `<select>` element.
    Select(SelectArgs),

    /// Check a checkbox, switch, or radio button.
    Check(TargetArgs),

    /// Uncheck a checkbox or switch.
    Uncheck(TargetArgs),

    /// Move the pointer over an element.
    Hover(TargetArgs),

    /// Focus an element.
    Focus(TargetArgs),

    /// Scroll the page vertically.
    Scroll(ScrollArgs),

    /// Scroll an element into view.
    Scrollintoview(TargetArgs),

    /// Wait for text, a URL fragment, a CSS selector, or load state.
    Wait(WaitArgs),

    /// Accept or dismiss an open JavaScript alert/confirm/prompt dialog.
    Dialog(DialogArgs),

    /// Show recent page console messages.
    Console(ConsoleArgs),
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

    /// Limit the snapshot to the subtree rooted at this CSS selector.
    #[arg(long)]
    pub selector: Option<String>,

    /// Maximum depth to include (1 to 32).
    #[arg(long)]
    pub depth: Option<u32>,

    /// Include `href` URLs on link nodes.
    #[arg(long)]
    pub urls: bool,
}

#[derive(Debug, Args)]
pub struct ScreenshotArgs {
    /// Output path for the PNG file. Defaults to `<state_dir>/screenshots/`.
    #[arg(long)]
    pub out: Option<PathBuf>,
}

#[derive(Debug, Args)]
pub struct TargetArgs {
    /// Element reference from `snapshot` (e.g. `@e3` or `e3`).
    #[arg(required_unless_present = "selector", conflicts_with = "selector")]
    pub reference: Option<String>,

    /// CSS selector for the target element.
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

#[derive(Debug, Args)]
pub struct TypeArgs {
    /// Text to type into the currently focused element.
    #[arg(long)]
    pub input: String,
}

#[derive(Debug, Args)]
pub struct PressArgs {
    /// Key name or modifier combo (e.g. `Enter`, `Escape`, `Control+a`).
    pub key: String,
}

#[derive(Debug, Args)]
pub struct SelectArgs {
    /// Element reference from `snapshot` (e.g. `@e5` or `e5`).
    #[arg(required_unless_present = "selector", conflicts_with = "selector")]
    pub reference: Option<String>,

    /// CSS selector for the `<select>` element.
    #[arg(long, required_unless_present = "reference")]
    pub selector: Option<String>,

    /// Option value to select.
    #[arg(long)]
    pub value: String,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum WaitLoadState {
    Load,
    Idle,
}

#[derive(Debug, Args)]
pub struct WaitArgs {
    /// Wait until the visible page text contains this substring.
    #[arg(long)]
    pub text: Option<String>,

    /// Wait until the page URL contains this substring.
    #[arg(long)]
    pub url: Option<String>,

    /// Wait until an element matching this CSS selector exists.
    #[arg(long)]
    pub selector: Option<String>,

    /// Wait for main-frame load or network/navigation idle.
    #[arg(long, value_enum)]
    pub load: Option<WaitLoadState>,
}

#[derive(Debug, Args)]
pub struct DialogArgs {
    #[command(subcommand)]
    pub action: DialogAction,
}

#[derive(Debug, Subcommand)]
pub enum DialogAction {
    /// Accept the dialog (optionally supplying prompt text).
    Accept(DialogAcceptArgs),

    /// Dismiss / cancel the dialog.
    Dismiss,
}

#[derive(Debug, Args)]
pub struct DialogAcceptArgs {
    /// Text to submit to a `prompt()` dialog.
    #[arg(long)]
    pub text: Option<String>,
}

#[derive(Debug, Args)]
pub struct ConsoleArgs {
    /// Maximum number of recent entries to print (1 to 100, default 20).
    #[arg(long, default_value_t = 20)]
    pub limit: u32,
}

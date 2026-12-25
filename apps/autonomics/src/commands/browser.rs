//! `autonomics browser` — drive the built-in desktop browser through the
//! Electron bridge. See `docs/design/autonomics-browser-cli_zh.md`.

use color_eyre::Result;
use serde_json::json;

use runtime::desktop_browser::client::{BrowserClient, CommandFailure};
use runtime::desktop_browser::protocol::{self, BridgeFailure, resolve_agent};
use runtime::desktop_browser::render;

use crate::cli::{BrowserAction, BrowserArgs, GuideTopic, TabAction};

const COMMANDS: &str =
    include_str!("../../../../crates/acp/managed-skills/autonomics-browser/references/commands.md");
const TROUBLESHOOTING: &str = include_str!(
    "../../../../crates/acp/managed-skills/autonomics-browser/references/troubleshooting.md"
);

const EXIT_COMMAND_FAILED: u8 = 1;
const EXIT_INVALID_ARGUMENTS: u8 = 2;
const EXIT_BRIDGE_UNAVAILABLE: u8 = 3;

/// Exit code for a failure: 2 for usage errors, 3 when the bridge cannot be
/// reached, otherwise 1.
fn exit_code(failure: &Failure) -> u8 {
    match failure {
        Failure::Usage(_) => EXIT_INVALID_ARGUMENTS,
        Failure::Command(error) if error.exit_code() == 3 => EXIT_BRIDGE_UNAVAILABLE,
        Failure::Command(_) => EXIT_COMMAND_FAILED,
    }
}

enum Failure {
    Usage(String),
    Command(CommandFailure),
}

impl From<BridgeFailure> for Failure {
    fn from(failure: BridgeFailure) -> Self {
        Self::Command(failure.into())
    }
}

impl From<CommandFailure> for Failure {
    fn from(error: CommandFailure) -> Self {
        Self::Command(error)
    }
}

pub async fn run_browser(args: BrowserArgs) -> Result<()> {
    match execute(args).await {
        Ok(()) => Ok(()),
        Err(failure) => {
            let code = exit_code(&failure);
            match &failure {
                Failure::Usage(message) => eprintln!("error: {message}"),
                Failure::Command(error) => eprintln!("{}", render::failure(error)),
            }
            std::process::exit(code.into());
        }
    }
}

async fn execute(args: BrowserArgs) -> Result<(), Failure> {
    if let BrowserAction::Guide(guide) = &args.action {
        print_guide(guide.topic);
        return Ok(());
    }
    let agent = resolve_agent(args.agent.as_deref()).ok_or_else(|| {
        Failure::Usage(format!(
            "no agent identity: set {} or pass --agent",
            protocol::SESSION_ID_ENV
        ))
    })?;
    let client = BrowserClient::connect(&autonomics_config::state_dir(), agent)?;
    let command = match &args.action {
        BrowserAction::Status => "status",
        BrowserAction::Tab(tab) => match tab.action {
            TabAction::List => "tab list",
            TabAction::Current => "tab current",
        },
        BrowserAction::Snapshot(_) => "snapshot",
        BrowserAction::Read => "read",
        BrowserAction::Guide(_) => unreachable!("handled above"),
    };
    let arguments = match &args.action {
        BrowserAction::Snapshot(snapshot) => json!({ "interactive": snapshot.interactive }),
        _ => json!({}),
    };
    let response = client
        .execute(
            command,
            args.page.as_deref(),
            arguments,
            args.expect_url.as_deref(),
            args.timeout,
        )
        .await?;
    if args.json {
        println!(
            "{}",
            render::json(&render::envelope(&response.result, &response.effects))
        );
        return Ok(());
    }
    let text = match &args.action {
        BrowserAction::Status => {
            render::status(&response.result, client.agent(), client.descriptor())
        }
        BrowserAction::Tab(_) => render::tabs(&response.result),
        BrowserAction::Snapshot(_) => render::snapshot(&response.result),
        BrowserAction::Read => render::read(&response.result),
        BrowserAction::Guide(_) => unreachable!("handled above"),
    };
    print!("{text}");
    Ok(())
}

fn print_guide(topic: GuideTopic) {
    match topic {
        GuideTopic::Commands => print!("{COMMANDS}"),
        GuideTopic::Troubleshooting => print!("{TROUBLESHOOTING}"),
        GuideTopic::All => print!("{COMMANDS}\n\n{TROUBLESHOOTING}"),
    }
}

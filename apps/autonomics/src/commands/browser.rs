//! `autonomics browser` — drive the built-in desktop browser through the
//! Electron bridge. See `docs/design/autonomics-browser-cli_zh.md`.

use std::io::Read as _;

use color_eyre::Result;
use serde_json::{Map, Value, json};

use runtime::desktop_browser::client::{BrowserClient, CommandFailure};
use runtime::desktop_browser::protocol::{self, BridgeFailure, resolve_agent};
use runtime::desktop_browser::render;

use crate::cli::{BrowserAction, BrowserArgs, GuideTopic, ScrollDirection, TabAction};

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

fn read_value_from_stdin() -> Result<String, Failure> {
    let mut buffer = String::new();
    std::io::stdin()
        .read_to_string(&mut buffer)
        .map_err(|err| Failure::Usage(format!("failed to read stdin: {err}")))?;
    if buffer.ends_with('\n') {
        buffer.pop();
        if buffer.ends_with('\r') {
            buffer.pop();
        }
    }
    Ok(buffer)
}

fn format_target(reference: Option<&str>, selector: Option<&str>) -> String {
    match (reference, selector) {
        (Some(reference), _) => format!("@{}", reference.trim_start_matches('@')),
        (None, Some(selector)) => selector.to_owned(),
        (None, None) => String::new(),
    }
}

fn target_args(reference: Option<&str>, selector: Option<&str>) -> Map<String, Value> {
    let mut map = Map::new();
    if let Some(reference) = reference {
        map.insert("ref".into(), Value::String(reference.to_owned()));
    }
    if let Some(selector) = selector {
        map.insert("selector".into(), Value::String(selector.to_owned()));
    }
    map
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

    let mut page_override: Option<&str> = args.page.as_deref();
    let (command, arguments) = match &args.action {
        BrowserAction::Status => ("status", json!({})),
        BrowserAction::Tab(tab) => match &tab.action {
            TabAction::List => ("tab list", json!({})),
            TabAction::Current => ("tab current", json!({})),
            TabAction::Create(create) => ("tab create", json!({ "url": create.url })),
            TabAction::Switch(target) => {
                page_override = Some(target.id.as_str());
                ("tab switch", json!({}))
            }
            TabAction::Close(target) => {
                page_override = Some(target.id.as_str());
                ("tab close", json!({}))
            }
        },
        BrowserAction::Goto(goto) => ("goto", json!({ "url": goto.url })),
        BrowserAction::Back => ("back", json!({})),
        BrowserAction::Forward => ("forward", json!({})),
        BrowserAction::Reload => ("reload", json!({})),
        BrowserAction::Snapshot(snapshot) => {
            ("snapshot", json!({ "interactive": snapshot.interactive }))
        }
        BrowserAction::Read => ("read", json!({})),
        BrowserAction::Click(click) => (
            "click",
            Value::Object(target_args(
                click.reference.as_deref(),
                click.selector.as_deref(),
            )),
        ),
        BrowserAction::Fill(fill) => {
            let value = if fill.value_stdin {
                read_value_from_stdin()?
            } else {
                fill.value.clone().unwrap_or_default()
            };
            let mut map = target_args(fill.reference.as_deref(), fill.selector.as_deref());
            map.insert("value".into(), Value::String(value));
            ("fill", Value::Object(map))
        }
        BrowserAction::Scroll(scroll) => {
            let direction = match scroll.direction {
                ScrollDirection::Up => "up",
                ScrollDirection::Down => "down",
            };
            (
                "scroll",
                json!({ "direction": direction, "amount": scroll.amount }),
            )
        }
        BrowserAction::Guide(_) => unreachable!("handled above"),
    };

    let response = client
        .execute(
            command,
            page_override,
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
        BrowserAction::Tab(tab) => match &tab.action {
            TabAction::List | TabAction::Current => render::tabs(&response.result),
            TabAction::Create(_) => render::tab_created(&response.result),
            TabAction::Switch(_) => render::tab_switched(&response.result),
            TabAction::Close(_) => render::tab_closed(&response.result),
        },
        BrowserAction::Goto(goto) => {
            render::action(&format!("Navigated to {}", goto.url), &response.effects)
        }
        BrowserAction::Back => {
            let headline = if response.result["navigated"].as_bool().unwrap_or(true) {
                "Navigated back"
            } else {
                "No previous history entry"
            };
            render::action(headline, &response.effects)
        }
        BrowserAction::Forward => {
            let headline = if response.result["navigated"].as_bool().unwrap_or(true) {
                "Navigated forward"
            } else {
                "No forward history entry"
            };
            render::action(headline, &response.effects)
        }
        BrowserAction::Reload => render::action("Reloaded page", &response.effects),
        BrowserAction::Snapshot(_) => render::snapshot(&response.result),
        BrowserAction::Read => render::read(&response.result),
        BrowserAction::Click(click) => render::action(
            &format!(
                "Clicked {}",
                format_target(click.reference.as_deref(), click.selector.as_deref())
            ),
            &response.effects,
        ),
        BrowserAction::Fill(fill) => render::action(
            &format!(
                "Filled {}",
                format_target(fill.reference.as_deref(), fill.selector.as_deref())
            ),
            &response.effects,
        ),
        BrowserAction::Scroll(scroll) => {
            let dir = match scroll.direction {
                ScrollDirection::Up => "up",
                ScrollDirection::Down => "down",
            };
            render::action(
                &format!("Scrolled {dir} {}px", scroll.amount),
                &response.effects,
            )
        }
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

//! `autonomics browser` — drive the built-in desktop browser through the
//! Electron bridge. See `docs/design/autonomics-browser-cli_zh.md`.

use std::io::Read as _;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use color_eyre::Result;
use serde_json::{Map, Value, json};

use runtime::desktop_browser::client::{BrowserClient, CommandFailure};
use runtime::desktop_browser::protocol::{self, BridgeFailure, decode_base64, resolve_agent};
use runtime::desktop_browser::render;

use crate::cli::{
    BrowserAction, BrowserArgs, DialogAction, GuideTopic, ScrollDirection, TabAction, WaitLoadState,
};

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

fn default_screenshot_path(state_dir: &std::path::Path, page: &str) -> PathBuf {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let safe_page: String = page
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let label = if safe_page.is_empty() {
        "tab"
    } else {
        safe_page.as_str()
    };
    state_dir
        .join("screenshots")
        .join(format!("{label}-{ts}.png"))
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
    let state_dir = autonomics_config::state_dir();
    let client = BrowserClient::connect(&state_dir, agent)?;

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
            let mut map = Map::new();
            map.insert("interactive".into(), Value::Bool(snapshot.interactive));
            if let Some(selector) = &snapshot.selector {
                map.insert("selector".into(), Value::String(selector.clone()));
            }
            if let Some(depth) = snapshot.depth {
                map.insert("depth".into(), json!(depth));
            }
            if snapshot.urls {
                map.insert("urls".into(), Value::Bool(true));
            }
            ("snapshot", Value::Object(map))
        }
        BrowserAction::Read => ("read", json!({})),
        BrowserAction::Screenshot(_) => ("screenshot", json!({})),
        BrowserAction::Click(target) => (
            "click",
            Value::Object(target_args(
                target.reference.as_deref(),
                target.selector.as_deref(),
            )),
        ),
        BrowserAction::Dblclick(target) => (
            "dblclick",
            Value::Object(target_args(
                target.reference.as_deref(),
                target.selector.as_deref(),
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
        BrowserAction::Type(typing) => ("type", json!({ "input": typing.input })),
        BrowserAction::Press(press) => ("press", json!({ "key": press.key })),
        BrowserAction::Select(select) => {
            let mut map = target_args(select.reference.as_deref(), select.selector.as_deref());
            map.insert("value".into(), Value::String(select.value.clone()));
            ("select", Value::Object(map))
        }
        BrowserAction::Check(target) => (
            "check",
            Value::Object(target_args(
                target.reference.as_deref(),
                target.selector.as_deref(),
            )),
        ),
        BrowserAction::Uncheck(target) => (
            "uncheck",
            Value::Object(target_args(
                target.reference.as_deref(),
                target.selector.as_deref(),
            )),
        ),
        BrowserAction::Hover(target) => (
            "hover",
            Value::Object(target_args(
                target.reference.as_deref(),
                target.selector.as_deref(),
            )),
        ),
        BrowserAction::Focus(target) => (
            "focus",
            Value::Object(target_args(
                target.reference.as_deref(),
                target.selector.as_deref(),
            )),
        ),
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
        BrowserAction::Scrollintoview(target) => (
            "scrollintoview",
            Value::Object(target_args(
                target.reference.as_deref(),
                target.selector.as_deref(),
            )),
        ),
        BrowserAction::Wait(wait) => {
            if wait.text.is_none()
                && wait.url.is_none()
                && wait.selector.is_none()
                && wait.load.is_none()
            {
                return Err(Failure::Usage(
                    "wait requires at least one of --text, --url, --selector, or --load".into(),
                ));
            }
            let mut map = Map::new();
            if let Some(text) = &wait.text {
                map.insert("text".into(), Value::String(text.clone()));
            }
            if let Some(url) = &wait.url {
                map.insert("url".into(), Value::String(url.clone()));
            }
            if let Some(selector) = &wait.selector {
                map.insert("selector".into(), Value::String(selector.clone()));
            }
            if let Some(load) = wait.load {
                let value = match load {
                    WaitLoadState::Load => "load",
                    WaitLoadState::Idle => "idle",
                };
                map.insert("load".into(), Value::String(value.into()));
            }
            ("wait", Value::Object(map))
        }
        BrowserAction::Dialog(dialog) => match &dialog.action {
            DialogAction::Accept(accept) => {
                let mut map = Map::new();
                if let Some(text) = &accept.text {
                    map.insert("text".into(), Value::String(text.clone()));
                }
                ("dialog accept", Value::Object(map))
            }
            DialogAction::Dismiss => ("dialog dismiss", json!({})),
        },
        BrowserAction::Console(console) => ("console", json!({ "limit": console.limit })),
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

    if let BrowserAction::Screenshot(screenshot) = &args.action {
        let b64 = response.result["dataBase64"].as_str().ok_or_else(|| {
            Failure::Usage("bridge screenshot response missing dataBase64".into())
        })?;
        let png = decode_base64(b64)
            .map_err(|err| Failure::Usage(format!("invalid screenshot payload: {err}")))?;
        let path = screenshot.out.clone().unwrap_or_else(|| {
            default_screenshot_path(
                &state_dir,
                response.result["page"].as_str().unwrap_or("tab"),
            )
        });
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .map_err(|err| Failure::Usage(format!("create screenshot directory: {err}")))?;
        }
        std::fs::write(&path, &png)
            .map_err(|err| Failure::Usage(format!("write screenshot {}: {err}", path.display())))?;
        if args.json {
            let mut result = response.result.clone();
            if let Some(obj) = result.as_object_mut() {
                obj.remove("dataBase64");
                obj.insert("path".into(), Value::String(path.display().to_string()));
            }
            println!(
                "{}",
                render::json(&render::envelope(&result, &response.effects))
            );
        } else {
            print!("{}", render::screenshot(&path, png.len(), &response.result));
        }
        return Ok(());
    }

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
        BrowserAction::Click(target) => render::action(
            &format!(
                "Clicked {}",
                format_target(target.reference.as_deref(), target.selector.as_deref())
            ),
            &response.effects,
        ),
        BrowserAction::Dblclick(target) => render::action(
            &format!(
                "Double-clicked {}",
                format_target(target.reference.as_deref(), target.selector.as_deref())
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
        BrowserAction::Type(typing) => render::action(
            &format!("Typed {} characters", typing.input.chars().count()),
            &response.effects,
        ),
        BrowserAction::Press(press) => {
            render::action(&format!("Pressed {}", press.key), &response.effects)
        }
        BrowserAction::Select(select) => render::action(
            &format!(
                "Selected {:?} on {}",
                select.value,
                format_target(select.reference.as_deref(), select.selector.as_deref())
            ),
            &response.effects,
        ),
        BrowserAction::Check(target) => render::action(
            &format!(
                "Checked {}",
                format_target(target.reference.as_deref(), target.selector.as_deref())
            ),
            &response.effects,
        ),
        BrowserAction::Uncheck(target) => render::action(
            &format!(
                "Unchecked {}",
                format_target(target.reference.as_deref(), target.selector.as_deref())
            ),
            &response.effects,
        ),
        BrowserAction::Hover(target) => render::action(
            &format!(
                "Hovered {}",
                format_target(target.reference.as_deref(), target.selector.as_deref())
            ),
            &response.effects,
        ),
        BrowserAction::Focus(target) => render::action(
            &format!(
                "Focused {}",
                format_target(target.reference.as_deref(), target.selector.as_deref())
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
        BrowserAction::Scrollintoview(target) => render::action(
            &format!(
                "Scrolled {} into view",
                format_target(target.reference.as_deref(), target.selector.as_deref())
            ),
            &response.effects,
        ),
        BrowserAction::Wait(_) => format!(
            "Condition met  page={} {}\n",
            response.result["page"].as_str().unwrap_or(""),
            response.result["url"].as_str().unwrap_or("")
        ),
        BrowserAction::Dialog(dialog) => {
            let verb = match dialog.action {
                DialogAction::Accept(_) => "Accepted dialog",
                DialogAction::Dismiss => "Dismissed dialog",
            };
            render::action(verb, &response.effects)
        }
        BrowserAction::Console(_) => render::console(&response.result),
        BrowserAction::Screenshot(_) | BrowserAction::Guide(_) => unreachable!("handled above"),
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

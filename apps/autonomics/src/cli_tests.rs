//! CLI parsing tests — wired into `cli.rs` via `#[path]` (the
//! `commands/run_tests.rs` convention). The app is binary-only, so the
//! tests construct the parser directly with `try_parse_from`.

use clap::Parser;

use crate::cli::{Cli, Command};

#[test]
fn bare_invocation_has_no_command() {
    let cli = parse(&[]).unwrap();
    assert!(cli.command.is_none(), "the guide path handles this");
}

#[test]
fn headless_requires_an_acp_harness() {
    let Command::Run(run) = parse(&["run", "--harness", "Codex", "--json", "Hello"])
        .unwrap()
        .command
        .unwrap()
    else {
        panic!("run subcommand");
    };
    assert_eq!(run.harness, "Codex");
    assert_eq!(run.prompt.as_deref(), Some("Hello"));
    assert!(run.json);
    assert!(parse(&["run", "Hello"]).is_err());
    assert!(parse(&["tui"]).is_err());
}

fn parse(argv: &[&str]) -> Result<Cli, clap::Error> {
    Cli::try_parse_from(std::iter::once("autonomics").chain(argv.iter().copied()))
}

#[test]
fn serve_parses_bare_and_actions() {
    let Command::Serve(args) = parse(&["serve"]).unwrap().command.unwrap() else {
        panic!("serve subcommand");
    };
    assert!(args.action.is_none());

    let Command::Serve(args) = parse(&["serve", "status"]).unwrap().command.unwrap() else {
        panic!("serve status subcommand");
    };
    assert!(matches!(args.action, Some(crate::cli::ServeAction::Status)));

    let Command::Serve(args) = parse(&["serve", "stop"]).unwrap().command.unwrap() else {
        panic!("serve stop subcommand");
    };
    assert!(matches!(args.action, Some(crate::cli::ServeAction::Stop)));

    let Command::Serve(args) = parse(&["serve", "restart"]).unwrap().command.unwrap() else {
        panic!("serve restart subcommand");
    };
    assert!(matches!(
        args.action,
        Some(crate::cli::ServeAction::Restart)
    ));
}

#[test]
fn serve_daemon_flag_is_gone() {
    // Daemon mode is the only mode now — the flag was removed.
    let error = parse(&["serve", "--daemon"]).unwrap_err();
    assert!(
        error.to_string().to_lowercase().contains("unexpected"),
        "{error}"
    );
}

#[test]
fn serve_start_is_not_a_subcommand() {
    // The dead `Start` variant was removed; `serve start` must be a
    // parse error, not a runtime panic.
    let error = parse(&["serve", "start"]).unwrap_err();
    assert!(
        error.to_string().to_lowercase().contains("unrecognized"),
        "{error}"
    );
}

#[test]
fn skill_subcommands_parse() {
    let Command::Skill(args) = parse(&["skill", "list", "--json"])
        .unwrap()
        .command
        .unwrap()
    else {
        panic!("skill list subcommand");
    };
    assert!(matches!(
        args.action,
        crate::cli::SkillAction::List(ref list) if list.json
    ));

    let Command::Skill(args) = parse(&[
        "skill",
        "export",
        "--dir",
        "/tmp/out",
        "--skill",
        "autonomics-bibliography",
    ])
    .unwrap()
    .command
    .unwrap() else {
        panic!("skill export subcommand");
    };
    assert!(matches!(
        args.action,
        crate::cli::SkillAction::Export(ref export)
            if export.dir == std::path::Path::new("/tmp/out")
                && export.skills == vec!["autonomics-bibliography"]
    ));

    let Command::Skill(args) = parse(&[
        "skill",
        "install",
        "--skill",
        "autonomics-wiki",
        "--provider",
        "codex",
        "--provider",
        "claude-code",
    ])
    .unwrap()
    .command
    .unwrap() else {
        panic!("skill install subcommand");
    };
    assert!(matches!(
        args.action,
        crate::cli::SkillAction::Install(ref install)
            if install.skills == vec!["autonomics-wiki"]
                && install.providers == vec!["codex", "claude-code"]
    ));
}

#[test]
fn mcp_management_subcommands_parse() {
    let Command::Mcp(args) = parse(&["mcp", "list", "--json"]).unwrap().command.unwrap() else {
        panic!("mcp list subcommand");
    };
    assert!(matches!(
        args.action,
        crate::cli::McpAction::List(ref list) if list.json
    ));

    let Command::Mcp(args) = parse(&[
        "mcp",
        "add",
        "tooluniverse",
        "--shared-process",
        "--upsert",
        "--json",
        "--",
        "uvx",
        "tooluniverse",
    ])
    .unwrap()
    .command
    .unwrap() else {
        panic!("mcp add command subcommand");
    };
    assert!(matches!(
        args.action,
        crate::cli::McpAction::Add(ref add)
            if add.name == "tooluniverse"
                && add.shared_process
                && add.upsert
                && add.json
                && add.trailing_command == vec!["uvx", "tooluniverse"]
    ));

    let Command::Mcp(args) = parse(&[
        "mcp",
        "add",
        "linear",
        "--url",
        "https://mcp.linear.app/mcp",
        "-H",
        "Authorization: Bearer test",
    ])
    .unwrap()
    .command
    .unwrap() else {
        panic!("mcp add url subcommand");
    };
    assert!(matches!(
        args.action,
        crate::cli::McpAction::Add(ref add)
            if add.name == "linear"
                && add.url.as_deref() == Some("https://mcp.linear.app/mcp")
                && add.headers == vec!["Authorization: Bearer test"]
    ));

    let Command::Mcp(args) = parse(&["mcp", "probe", "tooluniverse", "--json"])
        .unwrap()
        .command
        .unwrap()
    else {
        panic!("mcp probe subcommand");
    };
    assert!(matches!(
        args.action,
        crate::cli::McpAction::Probe(ref target) if target.server == "tooluniverse" && target.json
    ));

    let Command::Mcp(args) = parse(&["mcp", "remove", "tooluniverse"])
        .unwrap()
        .command
        .unwrap()
    else {
        panic!("mcp remove subcommand");
    };
    assert!(matches!(
        args.action,
        crate::cli::McpAction::Remove(ref target) if target.server == "tooluniverse" && !target.json
    ));
}

#[test]
fn clap_metadata_is_self_consistent() {
    // Panics on command-name collisions, missing helps, or invalid
    // argument syntax — the debug assertions clap builds for tests.
    use clap::CommandFactory;
    Cli::command().debug_assert();
}

#[test]
fn browser_parses_commands_and_global_options() {
    let Command::Browser(args) = parse(&["browser", "--json", "snapshot", "-i"])
        .unwrap()
        .command
        .unwrap()
    else {
        panic!("browser subcommand");
    };
    assert!(args.json);
    assert!(
        matches!(args.action, crate::cli::BrowserAction::Snapshot(snapshot) if snapshot.interactive)
    );
    assert_eq!(args.timeout, 15_000);

    let Command::Browser(args) = parse(&[
        "browser",
        "read",
        "--page",
        "tab-1",
        "--expect-url",
        "example.com",
        "--timeout",
        "2000",
        "--agent",
        "/root/a",
    ])
    .unwrap()
    .command
    .unwrap() else {
        panic!("browser subcommand");
    };
    assert!(!args.json);
    assert_eq!(args.page.as_deref(), Some("tab-1"));
    assert_eq!(args.expect_url.as_deref(), Some("example.com"));
    assert_eq!(args.timeout, 2000);
    assert_eq!(args.agent.as_deref(), Some("/root/a"));

    let Command::Browser(args) =
        parse(&["browser", "tab", "create", "--url", "https://example.com"])
            .unwrap()
            .command
            .unwrap()
    else {
        panic!("browser tab create");
    };
    assert!(matches!(
        args.action,
        crate::cli::BrowserAction::Tab(tab)
            if matches!(&tab.action, crate::cli::TabAction::Create(create) if create.url == "https://example.com")
    ));

    let Command::Browser(args) = parse(&["browser", "tab", "switch", "tab-2"])
        .unwrap()
        .command
        .unwrap()
    else {
        panic!("browser tab switch");
    };
    assert!(matches!(
        args.action,
        crate::cli::BrowserAction::Tab(tab)
            if matches!(&tab.action, crate::cli::TabAction::Switch(target) if target.id == "tab-2")
    ));

    let Command::Browser(args) = parse(&["browser", "tab", "close", "tab-2"])
        .unwrap()
        .command
        .unwrap()
    else {
        panic!("browser tab close");
    };
    assert!(matches!(
        args.action,
        crate::cli::BrowserAction::Tab(tab)
            if matches!(&tab.action, crate::cli::TabAction::Close(target) if target.id == "tab-2")
    ));

    let Command::Browser(args) = parse(&["browser", "goto", "https://example.com/a"])
        .unwrap()
        .command
        .unwrap()
    else {
        panic!("browser goto");
    };
    assert!(matches!(
        args.action,
        crate::cli::BrowserAction::Goto(goto) if goto.url == "https://example.com/a"
    ));

    for argv in [
        vec!["browser", "back"],
        vec!["browser", "forward"],
        vec!["browser", "reload"],
        vec![
            "browser",
            "snapshot",
            "-i",
            "--selector",
            "main",
            "--depth",
            "3",
            "--urls",
        ],
        vec!["browser", "screenshot"],
        vec!["browser", "screenshot", "--out", "/tmp/page.png"],
        vec!["browser", "click", "@e3"],
        vec!["browser", "click", "--selector", "#go"],
        vec!["browser", "dblclick", "@e3"],
        vec!["browser", "fill", "@e4", "--value", "hello"],
        vec!["browser", "fill", "--selector", "#q", "--value-stdin"],
        vec!["browser", "type", "--input", "abc"],
        vec!["browser", "press", "Control+a"],
        vec!["browser", "select", "@e5", "--value", "blue"],
        vec!["browser", "check", "@e6"],
        vec!["browser", "uncheck", "@e6"],
        vec!["browser", "hover", "@e3"],
        vec!["browser", "focus", "@e4"],
        vec!["browser", "scroll", "--direction", "down"],
        vec!["browser", "scroll", "--direction", "up", "--amount", "200"],
        vec!["browser", "scrollintoview", "@e3"],
        vec!["browser", "wait", "--text", "Done", "--load", "idle"],
        vec!["browser", "dialog", "accept"],
        vec!["browser", "dialog", "accept", "--text", "Alice"],
        vec!["browser", "dialog", "dismiss"],
        vec!["browser", "console", "--limit", "10"],
    ] {
        assert!(parse(&argv).is_ok(), "{argv:?}");
    }

    for argv in [
        vec!["browser"],
        vec!["browser", "tab"],
        vec!["browser", "dialog"],
        vec!["browser", "guide", "--topic", "nope"],
        vec!["browser", "click"],
        vec!["browser", "click", "@e3", "--selector", "#go"],
        vec!["browser", "fill", "@e4"],
        vec!["browser", "fill", "@e4", "--value", "a", "--value-stdin"],
        vec!["browser", "scroll"],
        vec!["browser", "scroll", "--direction", "left"],
        vec!["browser", "wait", "--load", "bogus"],
    ] {
        assert!(parse(&argv).is_err(), "{argv:?}");
    }
}

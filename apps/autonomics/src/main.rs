use clap::Parser;
use cli::{Cli, Command};
use time::macros::format_description;
use tracing::Level;
use tracing_appender::rolling::{RollingFileAppender, Rotation};
use tracing_subscriber::EnvFilter;
use tracing_subscriber::fmt::format::FmtSpan;
use tracing_subscriber::fmt::time::OffsetTime;
use tracing_subscriber::fmt::writer::MakeWriterExt;

mod cli;
mod commands;
mod diagnostics;

/// Logging for frontend / one-shot commands (everything except the
/// daemon `serve` path, which runs `init_gateway_logging` instead).
fn init_frontend_logging() -> color_eyre::Result<()> {
    color_eyre::install()?;

    // Absolute and CWD-independent: under the state dir (`~/.autonomics`
    // by default, `AUTONOMICS_STATE_DIR`-aware — the same resolution the
    // other commands use), so logs do not scatter into whatever checkout
    // the launcher happened to stand in.
    let log_dir = gateway::RuntimeConfig::builder()
        .build()
        .state_dir
        .join("logs");
    std::fs::create_dir_all(&log_dir)?;

    let file_appender = RollingFileAppender::new(Rotation::DAILY, &log_dir, "autonomics.log");
    let file_writer = file_appender.with_max_level(Level::DEBUG);

    let timer = OffsetTime::new(
        time::UtcOffset::current_local_offset().expect("timezone"),
        format_description!("[year]-[month]-[day] [hour]:[minute]:[second].[subsecond digits:3]"),
    );

    // The TUI's `set_panic_hook` (app::terminal) wraps this hook and handles
    // terminal restoration + readable stderr output. Here we only need
    // to log the full panic + backtrace to the log file. The readable
    // message to stderr is handled by `set_panic_hook`.
    std::panic::set_hook(Box::new(|info| {
        let bt = std::backtrace::Backtrace::force_capture();
        tracing::error!(
            target: "panic",
            payload = %info,
            backtrace = %bt,
            "thread panicked"
        );
        // Directly write to stderr + flush so the panic is visible even if
        // the tracing subscriber's buffer is not flushed before exit.
        eprintln!();
        eprintln!("=== PANIC (init_frontend_logging hook) ===");
        eprintln!("{info}");
        eprintln!("{bt}");
        let _ = std::io::Write::flush(&mut std::io::stderr());
    }));

    // Targets are `module_path!()` strings, so a hyphenated crate name appears
    // with an underscore (`autonomics_tui`) — match that spelling here,
    // exactly as research_tools is spelled below.
    let env_filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| {
        EnvFilter::new(
            "autonomics=debug,autonomics_tui=debug,research_tools=debug,\
             runtime=debug,wiki=info",
        )
    });

    let subscriber = tracing_subscriber::fmt()
        .with_env_filter(env_filter)
        .with_ansi(false)
        .with_target(false)
        .with_file(true)
        .with_line_number(true)
        .with_span_events(FmtSpan::NONE)
        .with_timer(timer);

    subscriber.with_writer(file_writer).init();

    tracing::info!(
        "logging initialized — logs directory: {}",
        log_dir.display()
    );
    Ok(())
}

fn main() -> color_eyre::Result<()> {
    i18n::init_locale();
    // Parse CLI before installing command-specific logging.
    let cli = Cli::parse();

    // Daemon process: `serve` (launcher or detached child) runs its own
    // logging (`init_gateway_logging`) and must be dispatched BEFORE the
    // frontend logging below — the global tracing subscriber and
    // color_eyre are singletons, and both sides install their own.
    if let Some(Command::Serve(args)) = cli.command {
        return commands::serve::run_serve(args);
    }

    // MCP stdio bridge subcommands must keep stdout 100% pure JSON-RPC —
    // dispatch before frontend logging initialization.
    if let Some(Command::Mcp(args)) = cli.command {
        return commands::mcp::run_mcp(args);
    }

    init_frontend_logging()?;

    match cli.command {
        Some(Command::Embedding(action)) => {
            tokio::runtime::Runtime::new()?.block_on(commands::embedding::run(action))
        }
        None => commands::guide::run_guide(),
        Some(Command::Bib(bib)) => {
            let runtime = tokio::runtime::Runtime::new()
                .map_err(|e| color_eyre::eyre::eyre!("failed to build tokio runtime: {e}"))?;
            runtime.block_on(commands::bib::run_bib(bib))
        }
        Some(Command::Browser(browser)) => {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| color_eyre::eyre::eyre!("failed to build tokio runtime: {e}"))?;
            runtime.block_on(commands::browser::run_browser(browser))
        }
        Some(Command::Run(args)) => commands::run::run_headless(args),
        Some(Command::Config(args)) => commands::config::run_config(args),
        Some(Command::Skill(args)) => commands::skill::run_skill(args),
        // Serve and Mcp were taken above before init_frontend_logging.
        Some(Command::Serve(_)) | Some(Command::Mcp(_)) => {
            unreachable!("dispatched before init_frontend_logging")
        }
    }
}

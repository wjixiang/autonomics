//! Only embedded npm locks are installable. No package names, URLs, or commands from clients.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use acp::AcpError;
use serde::Deserialize;
use serde_json::Value;
use tokio::process::Command;

use super::install::storage_error;

#[derive(Deserialize)]
struct Bundle {
    package: String,
    commands: Vec<String>,
    lock: Value,
}

pub(super) struct NpmRelease {
    pub server: String,
    pub version: String,
    entry: PathBuf,
    lock: std::sync::Arc<str>,
    manifest: String,
}

pub(super) fn releases() -> Vec<NpmRelease> {
    let mut releases = Vec::new();
    let bundles: Vec<Bundle> = serde_json::from_str(include_str!("../../../lsp-npm-locks.json"))
        .expect("built-in npm locks");
    for Bundle {
        package,
        commands,
        lock: data,
    } in bundles
    {
        let lock: std::sync::Arc<str> = data.to_string().into();
        let directory = format!("node_modules/{package}");
        let module = &data["packages"][&directory];
        for command in commands {
            releases.push(NpmRelease {
                server: command.to_owned(),
                version: module["version"]
                    .as_str()
                    .expect("package version")
                    .to_owned(),
                entry: Path::new(&directory)
                    .join(module["bin"][&command].as_str().expect("package entry")),
                lock: lock.clone(),
                manifest: data["packages"][""].to_string(),
            });
        }
    }
    releases
}

impl NpmRelease {
    pub async fn install(&self, root: &Path, node: &Path) -> acp::Result<PathBuf> {
        let bin = node
            .parent()
            .ok_or_else(|| AcpError::Process("Missing Node directory".into()))?;
        let npm = [
            "node_modules/npm/bin/npm-cli.js",
            "../lib/node_modules/npm/bin/npm-cli.js",
            "../share/nodejs/npm/bin/npm-cli.js",
        ]
        .iter()
        .map(|p| bin.join(p))
        .find(|p| p.is_file())
        .ok_or_else(|| AcpError::Process("Install npm alongside Gateway Node.js".into()))?;
        let parent = root.join("npm").join(&self.server);
        std::fs::create_dir_all(&parent).map_err(storage_error)?;
        let dest = parent.join(&self.version);
        if dest.join(&self.entry).is_file() {
            return Ok(dest.join(&self.entry));
        }
        let staging = tempfile::tempdir_in(&parent).map_err(storage_error)?;
        std::fs::write(staging.path().join("package.json"), &self.manifest)
            .map_err(storage_error)?;
        std::fs::write(
            staging.path().join("package-lock.json"),
            self.lock.as_bytes(),
        )
        .map_err(storage_error)?;
        let mut command = Command::new(node);
        command
            .arg(npm)
            .args([
                "ci",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "--no-bin-links",
                "--engine-strict",
            ])
            .current_dir(staging.path())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let status = tokio::time::timeout(Duration::from_secs(150), command.status())
            .await
            .map_err(|_| AcpError::Process("npm install timed out".into()))?
            .map_err(storage_error)?;
        if !status.success() || !staging.path().join(&self.entry).is_file() {
            return Err(AcpError::Process(format!(
                "npm ci failed for {} ({status}). Check Node compatibility and npm registry access.",
                self.server
            )));
        }
        std::fs::rename(staging.path(), &dest).map_err(storage_error)?;
        Ok(dest.join(&self.entry))
    }
}

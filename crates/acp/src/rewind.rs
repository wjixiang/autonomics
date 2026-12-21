//! Git workspace checkpoint capture and safe restore for ACP message rewind.
//!
//! Ported from Orca's `rewindCheckpoints` architecture:
//! - Before an ordinary user turn runs, capture a snapshot of the session's
//!   working directory into a hidden Git ref (`refs/autonomics/rewind/<hash>/turn-<seq>`)
//!   using a scratch `GIT_INDEX_FILE` so the user's real `.git/index` and `HEAD`
//!   are never modified.
//! - When rewinding with `restore_files = true`, take a safety backup commit of
//!   the current worktree first, remove non-ignored files added after the
//!   checkpoint, and restore checkpoint files via `git checkout-index -f -z --stdin`
//!   against a scratch index. If restoration fails mid-way, roll back to the
//!   safety backup.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::types::RewindCheckpointReason;

pub const REWIND_REF_PREFIX: &str = "refs/autonomics/rewind";
const REWIND_BACKUP_PREFIX: &str = "refs/autonomics/rewind-backup";
pub const MAX_CHECKPOINTS_PER_SESSION: usize = 100;

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(15);
const RESTORE_TIMEOUT: Duration = Duration::from_secs(60);
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);

static REPO_LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

async fn repo_lock(common_dir: &Path) -> Arc<Mutex<()>> {
    REPO_LOCKS
        .lock()
        .await
        .entry(common_dir.to_path_buf())
        .or_default()
        .clone()
}

/// Deterministic, collision-free hidden Git ref for one session turn baseline.
pub fn checkpoint_ref(session_id: &str, event_seq: i64) -> String {
    let mut hasher = Sha256::new();
    hasher.update(session_id.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(24);
    for byte in &digest[..12] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("{REWIND_REF_PREFIX}/{hex}/turn-{event_seq}")
}

fn backup_ref(operation_id: &str) -> String {
    let sanitized: String = operation_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(64)
        .collect();
    let suffix = if sanitized.is_empty() {
        "backup".to_string()
    } else {
        sanitized
    };
    format!("{REWIND_BACKUP_PREFIX}/{suffix}")
}

#[derive(Debug, Clone)]
struct GitPaths {
    common_dir: PathBuf,
    top_level: PathBuf,
    index_lock: PathBuf,
    /// Path of `cwd` relative to `top_level` with forward slashes, or empty when
    /// `cwd` is the repository root.
    scope_rel: String,
    cwd_canonical: PathBuf,
}

#[derive(Debug, Clone)]
pub enum CaptureOutcome {
    Ready {
        checkpoint_ref: String,
        git_common_dir: String,
    },
    NonGit,
    Error(String),
}

#[derive(Debug, Clone)]
pub enum RestoreOutcome {
    Restored,
    Failed {
        reason: RewindCheckpointReason,
        message: String,
        rollback_incomplete: bool,
    },
}

struct GitOutput {
    ok: bool,
    stdout: Vec<u8>,
    stderr: String,
}

async fn run_git_cmd(
    cwd: &Path,
    args: &[&str],
    extra_env: &[(&str, &str)],
    stdin_bytes: Option<&[u8]>,
    timeout: Duration,
) -> std::result::Result<GitOutput, String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_AUTHOR_NAME", "Autonomics")
        .env("GIT_AUTHOR_EMAIL", "autonomics@local")
        .env("GIT_COMMITTER_NAME", "Autonomics")
        .env("GIT_COMMITTER_EMAIL", "autonomics@local")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if stdin_bytes.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    let mut child = cmd
        .spawn()
        .map_err(|err| format!("failed to spawn git: {err}"))?;

    if let Some(bytes) = stdin_bytes
        && let Some(mut stdin) = child.stdin.take()
    {
        stdin
            .write_all(bytes)
            .await
            .map_err(|err| format!("failed writing git stdin: {err}"))?;
        drop(stdin);
    }

    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("git timed out after {}s", timeout.as_secs()))?
        .map_err(|err| format!("git failed: {err}"))?;

    Ok(GitOutput {
        ok: output.status.success(),
        stdout: output.stdout,
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
    })
}

fn resolve_path(base: &Path, raw: &str) -> PathBuf {
    let p = Path::new(raw);
    let joined = if p.is_absolute() {
        p.to_path_buf()
    } else {
        base.join(p)
    };
    std::fs::canonicalize(&joined).unwrap_or(joined)
}

async fn resolve_git_paths(cwd: &Path, timeout: Duration) -> Option<GitPaths> {
    if !cwd.is_dir() {
        return None;
    }
    let out = run_git_cmd(
        cwd,
        &[
            "rev-parse",
            "--git-common-dir",
            "--git-path",
            "index.lock",
            "--show-toplevel",
        ],
        &[],
        None,
        timeout,
    )
    .await
    .ok()?;
    if !out.ok {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let common_raw = lines.next()?.trim();
    let lock_raw = lines.next()?.trim();
    let top_raw = lines.next()?.trim();
    if common_raw.is_empty() || top_raw.is_empty() {
        return None;
    }
    let common_dir = resolve_path(cwd, common_raw);
    let top_level = resolve_path(cwd, top_raw);
    let index_lock = {
        let p = Path::new(lock_raw);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            cwd.join(p)
        }
    };
    let cwd_canonical = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let scope_rel = cwd_canonical
        .strip_prefix(&top_level)
        .ok()
        .map(|rel| {
            rel.components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/")
        })
        .unwrap_or_default();

    Some(GitPaths {
        common_dir,
        top_level,
        index_lock,
        scope_rel,
        cwd_canonical,
    })
}

/// Canonical `.git` common directory for `cwd` if it lives in a Git repository.
pub async fn canonical_git_common_dir(cwd: &Path) -> Option<PathBuf> {
    resolve_git_paths(cwd, CHECK_TIMEOUT)
        .await
        .map(|paths| paths.common_dir)
}

async fn resolve_head_oid(cwd: &Path, timeout: Duration) -> Option<String> {
    let out = run_git_cmd(
        cwd,
        &["rev-parse", "--verify", "HEAD^{commit}"],
        &[],
        None,
        timeout,
    )
    .await
    .ok()?;
    if !out.ok {
        return None;
    }
    let oid = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!oid.is_empty()).then_some(oid)
}

async fn snapshot_into_ref(
    paths: &GitPaths,
    ref_name: &str,
    timeout: Duration,
) -> std::result::Result<String, String> {
    let head = resolve_head_oid(&paths.cwd_canonical, timeout).await;

    // Fast path: clean working tree with a valid HEAD commit.
    if let Some(head_oid) = head.as_deref() {
        let status = run_git_cmd(
            &paths.cwd_canonical,
            &[
                "-c",
                "core.fsmonitor=false",
                "status",
                "--porcelain=v2",
                "--untracked-files=normal",
                "--ignore-submodules=none",
            ],
            &[],
            None,
            timeout,
        )
        .await?;
        if status.ok && status.stdout.is_empty() {
            let tree_spec = format!("{head_oid}^{{tree}}");
            let commit = run_git_cmd(
                &paths.top_level,
                &["commit-tree", &tree_spec, "-p", head_oid],
                &[],
                Some(b"Autonomics rewind checkpoint\n"),
                timeout,
            )
            .await?;
            if commit.ok {
                let commit_oid = String::from_utf8_lossy(&commit.stdout).trim().to_string();
                if !commit_oid.is_empty() {
                    let upd = run_git_cmd(
                        &paths.top_level,
                        &["update-ref", ref_name, &commit_oid],
                        &[],
                        None,
                        timeout,
                    )
                    .await?;
                    if upd.ok {
                        return Ok(commit_oid);
                    }
                    return Err(format!("git update-ref failed: {}", upd.stderr));
                }
            }
        }
    }

    // Dirty/untracked/unborn-HEAD path: build snapshot tree in a scratch index.
    let scratch_dir =
        tempfile::tempdir().map_err(|err| format!("failed creating scratch index dir: {err}"))?;
    let scratch_index = scratch_dir.path().join("index");
    let scratch_str = scratch_index.to_string_lossy().into_owned();
    let env = [("GIT_INDEX_FILE", scratch_str.as_str())];

    if let Some(head_oid) = head.as_deref() {
        let rt = run_git_cmd(
            &paths.top_level,
            &[
                "-c",
                "core.autocrlf=false",
                "-c",
                "core.safecrlf=false",
                "read-tree",
                head_oid,
            ],
            &env,
            None,
            timeout,
        )
        .await?;
        if !rt.ok {
            return Err(format!("git read-tree HEAD failed: {}", rt.stderr));
        }
    }

    let add = run_git_cmd(
        &paths.cwd_canonical,
        &[
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.safecrlf=false",
            "add",
            "-A",
            "--",
            ".",
        ],
        &env,
        None,
        timeout,
    )
    .await?;
    if !add.ok {
        return Err(format!("git add -A failed: {}", add.stderr));
    }

    let write_tree = run_git_cmd(&paths.top_level, &["write-tree"], &env, None, timeout).await?;
    if !write_tree.ok {
        return Err(format!("git write-tree failed: {}", write_tree.stderr));
    }
    let tree_oid = String::from_utf8_lossy(&write_tree.stdout)
        .trim()
        .to_string();
    if tree_oid.is_empty() {
        return Err("git write-tree returned empty tree oid".into());
    }

    let commit = match head.as_deref() {
        Some(head_oid) => {
            run_git_cmd(
                &paths.top_level,
                &["commit-tree", &tree_oid, "-p", head_oid],
                &[],
                Some(b"Autonomics rewind checkpoint\n"),
                timeout,
            )
            .await?
        }
        None => {
            run_git_cmd(
                &paths.top_level,
                &["commit-tree", &tree_oid],
                &[],
                Some(b"Autonomics rewind checkpoint\n"),
                timeout,
            )
            .await?
        }
    };
    if !commit.ok {
        return Err(format!("git commit-tree failed: {}", commit.stderr));
    }
    let commit_oid = String::from_utf8_lossy(&commit.stdout).trim().to_string();
    if commit_oid.is_empty() {
        return Err("git commit-tree returned empty commit oid".into());
    }

    let upd = run_git_cmd(
        &paths.top_level,
        &["update-ref", ref_name, &commit_oid],
        &[],
        None,
        timeout,
    )
    .await?;
    if !upd.ok {
        return Err(format!("git update-ref failed: {}", upd.stderr));
    }
    Ok(commit_oid)
}

/// Capture a baseline snapshot of `cwd` right before `event_seq` begins.
pub async fn capture_turn_baseline(cwd: &Path, session_id: &str, event_seq: i64) -> CaptureOutcome {
    capture_turn_baseline_with_timeout(cwd, session_id, event_seq, CAPTURE_TIMEOUT).await
}

async fn capture_turn_baseline_with_timeout(
    cwd: &Path,
    session_id: &str,
    event_seq: i64,
    timeout: Duration,
) -> CaptureOutcome {
    // Bound the whole capture, including the repository lock and Git I/O.
    let capture = async {
        let Some(paths) = resolve_git_paths(cwd, timeout).await else {
            return CaptureOutcome::NonGit;
        };
        let lock = repo_lock(&paths.common_dir).await;
        let _guard = lock.lock().await;

        if paths.index_lock.exists() {
            return CaptureOutcome::Error("git index is locked".into());
        }

        let ref_name = checkpoint_ref(session_id, event_seq);
        match snapshot_into_ref(&paths, &ref_name, timeout).await {
            Ok(_) => CaptureOutcome::Ready {
                checkpoint_ref: ref_name,
                git_common_dir: paths.common_dir.to_string_lossy().into_owned(),
            },
            Err(err) => CaptureOutcome::Error(err),
        }
    };
    match tokio::time::timeout(timeout, capture).await {
        Ok(outcome) => outcome,
        Err(_) => CaptureOutcome::Error(format!(
            "rewind checkpoint timed out after {}s",
            timeout.as_secs()
        )),
    }
}

/// Verify that `checkpoint_ref` still resolves in `cwd` and Git is not locked.
pub async fn verify_checkpoint(
    cwd: &Path,
    ref_name: &str,
) -> std::result::Result<(), RewindCheckpointReason> {
    let Some(paths) = resolve_git_paths(cwd, CHECK_TIMEOUT).await else {
        return Err(RewindCheckpointReason::NonGit);
    };
    if paths.index_lock.exists() {
        return Err(RewindCheckpointReason::GitIndexLocked);
    }
    let spec = format!("{ref_name}^{{commit}}");
    let out = run_git_cmd(
        &paths.top_level,
        &["rev-parse", "--verify", &spec],
        &[],
        None,
        CHECK_TIMEOUT,
    )
    .await
    .map_err(|_| RewindCheckpointReason::CheckpointUnavailable)?;
    if out.ok && !out.stdout.is_empty() {
        Ok(())
    } else {
        Err(RewindCheckpointReason::CheckpointUnavailable)
    }
}

fn parse_nul_paths(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|&b| b == 0)
        .filter(|slice| !slice.is_empty())
        .map(|slice| String::from_utf8_lossy(slice).into_owned())
        .collect()
}

fn remove_empty_ancestors(start: &Path, stop_at: &Path) {
    let mut cur = start;
    while cur != stop_at && cur.starts_with(stop_at) {
        if std::fs::remove_dir(cur).is_err() {
            break;
        }
        match cur.parent() {
            Some(parent) => cur = parent,
            None => break,
        }
    }
}

async fn apply_commit_to_worktree(
    paths: &GitPaths,
    commit_oid: &str,
    timeout: Duration,
) -> std::result::Result<(), String> {
    let scope_arg = if paths.scope_rel.is_empty() {
        ".".to_string()
    } else {
        paths.scope_rel.clone()
    };

    // 1. Enumerate files present in the checkpoint tree within `cwd`'s scope.
    let tree_list = run_git_cmd(
        &paths.top_level,
        &[
            "ls-tree",
            "-r",
            "--name-only",
            "-z",
            commit_oid,
            "--",
            &scope_arg,
        ],
        &[],
        None,
        timeout,
    )
    .await?;
    if !tree_list.ok {
        return Err(format!("git ls-tree failed: {}", tree_list.stderr));
    }
    let checkpoint_files = parse_nul_paths(&tree_list.stdout);
    let checkpoint_set: HashSet<&str> = checkpoint_files.iter().map(String::as_str).collect();

    // 2. Enumerate all currently tracked + non-ignored untracked files in scope.
    let current_tracked = run_git_cmd(
        &paths.top_level,
        &["ls-files", "-z", "--", &scope_arg],
        &[],
        None,
        timeout,
    )
    .await?;
    if !current_tracked.ok {
        return Err(format!("git ls-files failed: {}", current_tracked.stderr));
    }
    let current_untracked = run_git_cmd(
        &paths.top_level,
        &[
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            &scope_arg,
        ],
        &[],
        None,
        timeout,
    )
    .await?;
    if !current_untracked.ok {
        return Err(format!(
            "git ls-files --others failed: {}",
            current_untracked.stderr
        ));
    }

    let mut current_files = HashSet::new();
    for p in parse_nul_paths(&current_tracked.stdout) {
        current_files.insert(p);
    }
    for p in parse_nul_paths(&current_untracked.stdout) {
        current_files.insert(p);
    }

    // 3. Remove files that were created since the checkpoint (never `.git` or ignored files).
    for rel in &current_files {
        if checkpoint_set.contains(rel.as_str()) {
            continue;
        }
        if rel == ".git" || rel.starts_with(".git/") {
            continue;
        }
        let abs = paths.top_level.join(rel);
        match std::fs::symlink_metadata(&abs) {
            Ok(meta) => {
                if meta.is_dir() && !meta.file_type().is_symlink() {
                    let _ = std::fs::remove_dir_all(&abs);
                } else {
                    std::fs::remove_file(&abs)
                        .map_err(|err| format!("failed removing `{rel}`: {err}"))?;
                }
                if let Some(parent) = abs.parent() {
                    remove_empty_ancestors(parent, &paths.cwd_canonical);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!("failed inspecting `{rel}`: {err}"));
            }
        }
    }

    // 4. Checkout all checkpoint files using a scratch index so real `.git/index` stays untouched.
    if !checkpoint_files.is_empty() {
        let scratch_dir =
            tempfile::tempdir().map_err(|err| format!("failed creating scratch dir: {err}"))?;
        let scratch_index = scratch_dir.path().join("index");
        let scratch_str = scratch_index.to_string_lossy().into_owned();
        let env = [("GIT_INDEX_FILE", scratch_str.as_str())];

        let rt = run_git_cmd(
            &paths.top_level,
            &[
                "-c",
                "core.autocrlf=false",
                "-c",
                "core.safecrlf=false",
                "read-tree",
                commit_oid,
            ],
            &env,
            None,
            timeout,
        )
        .await?;
        if !rt.ok {
            return Err(format!("git read-tree checkpoint failed: {}", rt.stderr));
        }

        // Remove any directories that collide with file paths we are about to restore.
        for rel in &checkpoint_files {
            let abs = paths.top_level.join(rel);
            if let Ok(meta) = std::fs::symlink_metadata(&abs)
                && meta.is_dir()
                && !meta.file_type().is_symlink()
            {
                std::fs::remove_dir_all(&abs)
                    .map_err(|err| format!("failed clearing colliding dir `{rel}`: {err}"))?;
            }
        }

        let mut stdin_buf = Vec::new();
        for rel in &checkpoint_files {
            stdin_buf.extend_from_slice(rel.as_bytes());
            stdin_buf.push(0);
        }

        let co = run_git_cmd(
            &paths.top_level,
            &[
                "-c",
                "core.autocrlf=false",
                "-c",
                "core.safecrlf=false",
                "checkout-index",
                "-f",
                "-z",
                "--stdin",
            ],
            &env,
            Some(&stdin_buf),
            timeout,
        )
        .await?;
        if !co.ok {
            return Err(format!("git checkout-index failed: {}", co.stderr));
        }
    }

    // Best-effort refresh of the real index stat cache.
    let _ = run_git_cmd(
        &paths.top_level,
        &["update-index", "-q", "--refresh"],
        &[],
        None,
        CHECK_TIMEOUT,
    )
    .await;

    Ok(())
}

/// Restore `cwd` to `checkpoint_ref`, creating a temporary safety backup first
/// and rolling back if restoration fails mid-way.
pub async fn restore_checkpoint(cwd: &Path, ref_name: &str, operation_id: &str) -> RestoreOutcome {
    let Some(paths) = resolve_git_paths(cwd, RESTORE_TIMEOUT).await else {
        return RestoreOutcome::Failed {
            reason: RewindCheckpointReason::NonGit,
            message: "folder is not a Git repository".into(),
            rollback_incomplete: false,
        };
    };

    let lock = repo_lock(&paths.common_dir).await;
    let _guard = lock.lock().await;

    if paths.index_lock.exists() {
        return RestoreOutcome::Failed {
            reason: RewindCheckpointReason::GitIndexLocked,
            message: "git index is locked (.git/index.lock)".into(),
            rollback_incomplete: false,
        };
    }

    let spec = format!("{ref_name}^{{commit}}");
    let resolved = match run_git_cmd(
        &paths.top_level,
        &["rev-parse", "--verify", &spec],
        &[],
        None,
        CHECK_TIMEOUT,
    )
    .await
    {
        Ok(out) if out.ok => String::from_utf8_lossy(&out.stdout).trim().to_string(),
        _ => String::new(),
    };
    if resolved.is_empty() {
        return RestoreOutcome::Failed {
            reason: RewindCheckpointReason::CheckpointUnavailable,
            message: "rewind checkpoint ref is unavailable".into(),
            rollback_incomplete: false,
        };
    }

    let b_ref = backup_ref(operation_id);
    let backup_oid = match snapshot_into_ref(&paths, &b_ref, RESTORE_TIMEOUT).await {
        Ok(oid) => oid,
        Err(err) => {
            let reason = if err.contains("index.lock") {
                RewindCheckpointReason::GitIndexLocked
            } else {
                RewindCheckpointReason::CheckpointUnavailable
            };
            return RestoreOutcome::Failed {
                reason,
                message: format!("failed creating pre-rewind safety backup: {err}"),
                rollback_incomplete: false,
            };
        }
    };

    match apply_commit_to_worktree(&paths, &resolved, RESTORE_TIMEOUT).await {
        Ok(()) => {
            let _ = run_git_cmd(
                &paths.top_level,
                &["update-ref", "-d", &b_ref],
                &[],
                None,
                CHECK_TIMEOUT,
            )
            .await;
            RestoreOutcome::Restored
        }
        Err(err) => {
            let reason = if err.contains("index.lock") {
                RewindCheckpointReason::GitIndexLocked
            } else {
                RewindCheckpointReason::CheckpointUnavailable
            };
            match apply_commit_to_worktree(&paths, &backup_oid, RESTORE_TIMEOUT).await {
                Ok(()) => {
                    let _ = run_git_cmd(
                        &paths.top_level,
                        &["update-ref", "-d", &b_ref],
                        &[],
                        None,
                        CHECK_TIMEOUT,
                    )
                    .await;
                    RestoreOutcome::Failed {
                        reason,
                        message: err,
                        rollback_incomplete: false,
                    }
                }
                Err(rollback_err) => {
                    tracing::warn!(
                        backup_ref = %b_ref,
                        error = %rollback_err,
                        "rewind file restore rollback failed; keeping backup ref"
                    );
                    RestoreOutcome::Failed {
                        reason,
                        message: format!("{err} (rollback failed: {rollback_err})"),
                        rollback_incomplete: true,
                    }
                }
            }
        }
    }
}

/// Best-effort deletion of hidden rewind Git refs (used when pruning or deleting a session).
pub async fn delete_checkpoint_refs(refs: &[(String, String)]) {
    for (cwd, ref_name) in refs {
        if ref_name.is_empty() {
            continue;
        }
        let path = Path::new(cwd);
        if let Some(paths) = resolve_git_paths(path, CHECK_TIMEOUT).await {
            let lock = repo_lock(&paths.common_dir).await;
            let _guard = lock.lock().await;
            let _ = run_git_cmd(
                &paths.top_level,
                &["update-ref", "-d", ref_name],
                &[],
                None,
                CHECK_TIMEOUT,
            )
            .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn init_repo(dir: &Path) {
        let out = run_git_cmd(dir, &["init"], &[], None, CHECK_TIMEOUT)
            .await
            .unwrap();
        assert!(out.ok, "git init failed: {}", out.stderr);
        std::fs::write(dir.join("tracked.txt"), "v1\n").unwrap();
        std::fs::write(dir.join(".gitignore"), "ignored.log\n").unwrap();
        let out = run_git_cmd(dir, &["add", "."], &[], None, CHECK_TIMEOUT)
            .await
            .unwrap();
        assert!(out.ok, "git add failed: {}", out.stderr);
        let out = run_git_cmd(dir, &["commit", "-m", "initial"], &[], None, CHECK_TIMEOUT)
            .await
            .unwrap();
        assert!(out.ok, "git commit failed: {}", out.stderr);
    }

    #[tokio::test]
    async fn capture_times_out_while_repository_is_locked() {
        let tmp = tempfile::tempdir().unwrap();
        init_repo(tmp.path()).await;
        let paths = resolve_git_paths(tmp.path(), CHECK_TIMEOUT).await.unwrap();
        let lock = repo_lock(&paths.common_dir).await;
        let guard = lock.lock().await;

        let outcome =
            capture_turn_baseline_with_timeout(tmp.path(), "session", 1, Duration::from_secs(1))
                .await;
        assert!(matches!(outcome, CaptureOutcome::Error(error) if error.contains("timed out")));

        drop(guard);
        assert!(matches!(
            capture_turn_baseline(tmp.path(), "session", 2).await,
            CaptureOutcome::Ready { .. }
        ));
    }

    #[tokio::test]
    async fn capture_and_restore_undoes_edits_and_new_files_while_keeping_ignored() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        init_repo(root).await;

        // Pre-turn dirty tracked file + pre-turn untracked file + ignored file.
        std::fs::write(root.join("tracked.txt"), "v1-dirty\n").unwrap();
        std::fs::write(root.join("pre_turn.txt"), "keep me\n").unwrap();
        std::fs::write(root.join("ignored.log"), "build log\n").unwrap();

        let cap = capture_turn_baseline(root, "sess-1", 1).await;
        let ckpt_ref = match cap {
            CaptureOutcome::Ready { checkpoint_ref, .. } => checkpoint_ref,
            other => panic!("expected Ready, got {other:?}"),
        };
        assert!(verify_checkpoint(root, &ckpt_ref).await.is_ok());

        // Simulate agent turn modifying tracked, deleting pre_turn, adding new_file, updating ignored.
        std::fs::write(root.join("tracked.txt"), "v2-by-agent\n").unwrap();
        std::fs::remove_file(root.join("pre_turn.txt")).unwrap();
        std::fs::create_dir_all(root.join("nested/dir")).unwrap();
        std::fs::write(root.join("nested/dir/created.txt"), "new file\n").unwrap();
        std::fs::write(root.join("ignored.log"), "build log updated\n").unwrap();

        match restore_checkpoint(root, &ckpt_ref, "op-1").await {
            RestoreOutcome::Restored => {}
            other => panic!("expected Restored, got {other:?}"),
        }

        assert_eq!(
            std::fs::read_to_string(root.join("tracked.txt")).unwrap(),
            "v1-dirty\n"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("pre_turn.txt")).unwrap(),
            "keep me\n"
        );
        assert!(!root.join("nested/dir/created.txt").exists());
        assert!(!root.join("nested").exists());
        // Ignored file must NOT be wiped by rewind.
        assert_eq!(
            std::fs::read_to_string(root.join("ignored.log")).unwrap(),
            "build log updated\n"
        );

        delete_checkpoint_refs(&[(root.to_string_lossy().into_owned(), ckpt_ref.clone())]).await;
        assert_eq!(
            verify_checkpoint(root, &ckpt_ref).await,
            Err(RewindCheckpointReason::CheckpointUnavailable)
        );
    }

    #[tokio::test]
    async fn capture_returns_non_git_outside_repo() {
        let tmp = tempfile::tempdir().unwrap();
        let cap = capture_turn_baseline(tmp.path(), "sess-2", 1).await;
        assert!(matches!(cap, CaptureOutcome::NonGit));
    }
}

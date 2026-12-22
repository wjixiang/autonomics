use super::*;
use plan::{Entry, Intent};

/// A single item is committed by writing its ledger record and receipt together.
/// A retry of that plan item must not repeat a rollback, return, or uninstall.
pub(super) fn apply(ctx: &SkillManagement, item: &Prepared) -> Result<&'static str> {
    if ctx.ledger_dir != item.ledger_dir {
        return Err(stale());
    }
    let mut ledger = read_ledger(&ctx.ledger_dir)?;
    let change = &item.change;
    let name = &change.name;
    if ledger.receipts.get(&item.operation_id) == Some(name) {
        return Ok("unchanged");
    }
    let intent = plan::build(
        ctx,
        &ledger,
        change,
        item.staged.as_ref(),
        &item.operation_id,
    )?;
    if intent != item.expected {
        return Err(stale());
    }
    let old = installed(&ledger, name).cloned();
    if change.action == Action::Return {
        ctx.return_skill(
            ledger,
            old.as_ref().ok_or_else(stale)?,
            item.operation_id.clone(),
        )?;
        return Ok("applied");
    }
    let canonical_path = intent
        .next
        .as_ref()
        .or(old.as_ref())
        .ok_or_else(stale)?
        .canonical_path
        .clone();
    let mut journal = Journal {
        id: item.operation_id.clone(),
        name: name.clone(),
        destination_identity: SkillScope::Global.identity(&ctx.home),
        canonical_path,
        started_at: chrono::Utc::now().timestamp_millis(),
        steps: Vec::new(),
    };
    let dir = &ctx.ledger_dir;
    write_journal(dir, &journal)?;
    let result = (|| {
        if change.action != Action::Preferences {
            commit_files(
                ctx,
                &intent,
                old.as_ref(),
                ledger.library.get(name),
                &mut journal,
            )?;
        }
        if let Some(mut next) = intent.next {
            next.operation_id = journal.id.clone();
            if matches!(
                change.action,
                Action::Update | Action::Install | Action::Rollback
            ) {
                next.installed_at = now_rfc3339();
            }
            ledger.library.insert(name.clone(), intent.state);
            if let Some(row) = ledger
                .installs
                .iter_mut()
                .find(|r| r.scope.is_global() && r.name == *name)
            {
                *row = next;
            } else {
                ledger.installs.push(next);
            }
        } else {
            ledger.library.remove(name);
            ledger
                .installs
                .retain(|row| !row.scope.is_global() || row.name != *name);
        }
        ledger.receipts.insert(journal.id.clone(), name.clone());
        write_ledger(dir, &ledger)
    })();
    finish_journal(dir, &journal, result.is_ok());
    result.map(|_| "applied")
}

fn commit_files(
    ctx: &SkillManagement,
    intent: &Intent,
    old: Option<&ManagedSkillInstall>,
    old_state: Option<&LibraryState>,
    journal: &mut Journal,
) -> Result<()> {
    let dir = &ctx.ledger_dir;
    let state = &intent.state;
    let updating = intent.next.is_some();
    let previous = old_state
        .into_iter()
        .flat_map(|s| [s.current.as_ref(), s.previous.as_ref()])
        .flatten();
    let desired: Vec<_> = [state.current.as_ref(), state.previous.as_ref()]
        .into_iter()
        .flatten()
        .filter(|_| updating)
        .collect();
    // Keep both sides of an upgrade offline, including the original shared-root version.
    for snapshot in &desired {
        if previous.clone().any(|s| s.id == snapshot.id) {
            // A damaged, unused rollback point must not prevent disabling
            // targets or repairing the current version.
            if old_state.and_then(|s| s.previous.as_ref()) != Some(*snapshot)
                || state.current.as_ref() == Some(*snapshot)
            {
                snapshot.verify(ctx)?;
            }
            continue;
        }
        let source = if snapshot.id.ends_with("-original") {
            &old.ok_or_else(stale)?.canonical_path
        } else {
            intent.source_dir.as_ref().ok_or_else(stale)?
        };
        place_tree(
            dir,
            journal,
            source,
            &snapshot.path(ctx),
            &snapshot.digest,
            PlacementMode::Copy,
        )?;
        snapshot.verify(ctx)?;
    }
    for (source, backup) in &intent.backups {
        let Entry::Tree { digest, .. } = &intent.before[source] else {
            return Err(stale());
        };
        place_tree(dir, journal, source, backup, digest, PlacementMode::Copy)?;
        if plan::inspect(backup)? != intent.before[source] {
            return Err(stale());
        }
    }
    for change in &intent.preview.paths {
        if matches!(change.action.as_str(), "backup" | "keep" | "preserve") {
            continue;
        }
        let path = &change.path;
        let found = plan::inspect(path)?;
        if found != intent.before[path] {
            return Err(stale());
        }
        if found != Entry::Absent {
            let moved = ctx.back_up(path, journal)?;
            if plan::inspect(&moved)? != found {
                return Err(stale());
            }
        }
    }
    if let Some(next) = &intent.next {
        let source = match &state.current {
            Some(snapshot) => snapshot.verify(ctx)?,
            None => next.canonical_path.clone(),
        };
        for change in &intent.preview.paths {
            let path = &change.path;
            match change.action.as_str() {
                "link" => {
                    ensure_parent(path)?;
                    step(
                        dir,
                        journal,
                        JournalStep::Placed {
                            path: path.clone(),
                            mode: PlacementMode::Symlink,
                            digest: None,
                        },
                    )?;
                    make_symlink(&next.canonical_path, path, true)
                        .map_err(|e| storage("skill-library-link", e))?;
                }
                "copy" | "install" | "update" => {
                    let mode = if change.action == "copy" {
                        PlacementMode::Copy
                    } else {
                        PlacementMode::Canonical
                    };
                    place_tree(dir, journal, &source, path, &next.digest, mode)?;
                }
                _ => {}
            }
        }
        let issues = plan::issues(ctx, next, state.current.as_ref());
        if !issues.is_empty() {
            return Err(AcpError::Conflict(issues.join(", ")));
        }
    }
    for snapshot in previous {
        if !desired.iter().any(|s| s.id == snapshot.id) && snapshot.verify(ctx).is_ok() {
            let moved = ctx.back_up(&snapshot.path(ctx), journal)?;
            if plan::inspect(&moved)?
                != (Entry::Tree {
                    digest: snapshot.digest.clone(),
                    executable: snapshot.executable.clone(),
                })
            {
                return Err(stale());
            }
        }
    }
    Ok(())
}

fn ensure_parent(path: &Path) -> Result<()> {
    let parent = path.parent().ok_or_else(stale)?;
    if resolved_directory(parent)? != parent {
        return Err(stale());
    }
    std::fs::create_dir_all(parent).map_err(|e| storage("skill-library-directory", e))
}

pub(in crate::skills::install) fn place_tree(
    dir: &Path,
    journal: &mut Journal,
    source: &Path,
    path: &Path,
    digest: &str,
    mode: PlacementMode,
) -> Result<()> {
    ensure_parent(path)?;
    let staged = path.with_file_name(stage_name(&journal.name));
    step(
        dir,
        journal,
        JournalStep::Staged {
            path: staged.clone(),
        },
    )?;
    let copied = copy_tree(source, &staged, &SKILL_TREE_LIMITS)
        .map_err(|e| storage("skill-library-copy", e))?;
    if copied.digest != digest || !matches!(inspect_path(path), PathState::Missing) {
        return Err(stale());
    }
    step(
        dir,
        journal,
        JournalStep::Placed {
            path: path.into(),
            mode,
            digest: Some(digest.to_owned()),
        },
    )?;
    std::fs::rename(staged, path).map_err(|e| storage("skill-library-publish", e))
}

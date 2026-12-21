use super::*;
use crate::skills::profiles::{reads_skill_source, scanned_profile_ids, skill_profile_for};
use crate::skills::types::{SkillSourceInfo, SkillSourceKind};

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Intent {
    pub preview: Preview,
    pub next: Option<ManagedSkillInstall>,
    pub state: LibraryState,
    pub source_dir: Option<PathBuf>,
    pub before: BTreeMap<PathBuf, Entry>,
    pub backups: BTreeMap<PathBuf, PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Entry {
    Absent,
    Link(PathBuf),
    Tree {
        digest: String,
        executable: Vec<String>,
    },
    Foreign,
}

pub(super) fn inspect(path: &Path) -> Result<Entry> {
    match inspect_path(path) {
        PathState::Missing => Ok(Entry::Absent),
        PathState::Present(meta) if meta.is_symlink() => {
            let target = std::fs::read_link(path).map_err(|e| storage("skill-link", e))?;
            Ok(Entry::Link(target))
        }
        PathState::Present(meta) if meta.is_dir() => {
            let content = digest_tree(path, false, &SKILL_TREE_LIMITS).map_err(|e| {
                invalid(
                    "skill-library-directory",
                    format!("{}: {e}", path.display()),
                )
            })?;
            Ok(Entry::Tree {
                digest: content.digest,
                executable: sources::executable_files(path)?,
            })
        }
        PathState::Present(_) => Ok(Entry::Foreign),
        PathState::Unreadable => Err(AcpError::Conflict(format!(
            "Cannot read {}",
            path.display()
        ))),
    }
}

fn verified_tree(path: &Path, digest: &str, snapshot: Option<&Snapshot>) -> bool {
    matches!(inspect(path), Ok(Entry::Tree { digest: found, executable })
        if digest == found && snapshot.is_none_or(|s| s.executable == executable))
}

pub(super) fn issues(
    ctx: &SkillManagement,
    row: &ManagedSkillInstall,
    current: Option<&Snapshot>,
) -> Vec<String> {
    let mut issues = Vec::new();
    let canonical = &row.canonical_path;
    if !verified_tree(canonical, &row.digest, current) {
        issues.push(format!("Missing or modified: {}", canonical.display()));
    }
    for p in &row.placements {
        let ok = match p.mode {
            PlacementMode::Canonical => true,
            PlacementMode::Symlink => links_to(&p.skill_path, canonical),
            PlacementMode::Copy => verified_tree(
                &p.skill_path,
                p.digest.as_ref().unwrap_or(&row.digest),
                current,
            ),
        };
        if !ok {
            issues.push(format!("Check {}: {}", p.provider, p.skill_path.display()));
        }
    }
    if let Some(snapshot) = current
        && snapshot.verify(ctx).is_err()
    {
        issues.push("The offline snapshot is missing or modified.".into());
    }
    issues
}

pub(super) fn validate(
    change: &Change,
    record: Option<&ManagedSkillInstall>,
    ledger: &Ledger,
) -> Result<()> {
    use Action::*;
    let name = &change.name;
    if !is_valid_skill_name(name)
        || crate::skills::system::SYSTEM_SKILLS
            .iter()
            .any(|s| s.id == name)
    {
        return Err(invalid("skill-library-name", name));
    }
    if change.action == Install {
        if record.is_some() {
            return Err(AcpError::Conflict(format!(
                "{name} already has an owner. Review that installation first."
            )));
        }
    } else {
        let row = record.ok_or_else(stale)?;
        if change.revision.as_ref() != Some(&row.operation_id) {
            return Err(stale());
        }
        if matches!(row.source, SkillInstallSource::System { .. })
            || (is_adopted(row) && matches!(change.action, Update | Rollback | Uninstall))
            || (!is_adopted(row) && change.action == Return)
        {
            return Err(invalid("skill-library-owner", name));
        }
        if change.action == Update && ledger.library.get(name).is_some_and(|s| s.pinned) {
            return Err(AcpError::Conflict(
                "Unpin this version before updating.".into(),
            ));
        }
    }
    if matches!(change.action, Targets | Install) && change.providers.is_none() {
        return Err(invalid(
            "skill-library-providers",
            "Select targets or explicitly choose the library only.",
        ));
    }
    if matches!(change.action, Install | Update) != change.candidate.is_some() {
        return Err(invalid("skill-library-candidate", name));
    }
    if let Some(candidate) = &change.candidate {
        if candidate.name != *name
            || candidate.error.is_some()
            || matches!(
                candidate.source,
                SkillInstallSource::System { .. } | SkillInstallSource::Adopted { .. }
            )
        {
            return Err(invalid("skill-library-candidate", name));
        }
        if let Some(old) = record
            && old.source != candidate.source
            && !same_github_source(&old.source, &candidate.source)
        {
            return Err(AcpError::Conflict(
                "The update belongs to another source.".into(),
            ));
        }
    }
    Ok(())
}

fn same_github_source(old: &SkillInstallSource, new: &SkillInstallSource) -> bool {
    let SkillInstallSource::GitHub {
        repo,
        path,
        reference,
    } = old
    else {
        return false;
    };
    let SkillInstallSource::GitHub {
        repo: next,
        path: new_path,
        reference: new_ref,
    } = new
    else {
        return false;
    };
    let Ok((url, sub, _)) = github_archive_url(repo, path.as_deref(), reference.as_deref()) else {
        return false;
    };
    let Ok((new_url, new_sub, _)) =
        github_archive_url(next, new_path.as_deref(), new_ref.as_deref())
    else {
        return false;
    };
    url == new_url && sub == new_sub
}

impl Snapshot {
    fn capture(
        id: String,
        source: SkillInstallSource,
        dir: &Path,
        candidate: Option<&SkillCandidate>,
    ) -> Result<Self> {
        let Entry::Tree { digest, executable } = inspect(dir)? else {
            return Err(stale());
        };
        check_folder_paths(dir)?;
        Ok(Self {
            id,
            source,
            digest,
            executable,
            commit: candidate.and_then(|c| c.commit.clone()),
            tree: candidate.and_then(|c| c.tree.clone()),
            version: sources::declared_version(dir),
        })
    }

    pub(super) fn verify(&self, ctx: &SkillManagement) -> Result<PathBuf> {
        let path = self.path(ctx);
        if !verified_tree(&path, &self.digest, Some(self)) {
            return Err(AcpError::Conflict(
                "The saved snapshot is missing or modified.".into(),
            ));
        }
        Ok(path)
    }
}

fn files(dir: &Path) -> BTreeSet<PathBuf> {
    walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_type().is_file())
        .map(|entry| entry.path().strip_prefix(dir).unwrap().to_path_buf())
        .collect()
}

pub(super) fn details(
    ctx: &SkillManagement,
    row: &ManagedSkillInstall,
    snapshot: Option<&Snapshot>,
) -> SkillDetails {
    let mut out = SkillDetails::default();
    let primary = &row.canonical_path;
    let baseline = snapshot.and_then(|s| s.verify(ctx).ok());
    let mut roots = BTreeSet::new();
    for path in std::iter::once(primary).chain(
        row.placements
            .iter()
            .filter(|p| p.mode == PlacementMode::Copy)
            .map(|p| &p.skill_path),
    ) {
        if !roots.insert(path) || !matches!(inspect(path), Ok(Entry::Tree { .. })) {
            continue;
        }
        if path == primary {
            out.manifest = read_skill_manifest(path).ok();
            out.files = files(path)
                .iter()
                .map(|p| portable_relative_path(&p.to_string_lossy()))
                .collect();
        }
        if let Some(saved) = &baseline
            && let Ok(diff) = diff_files(Some(saved), path)
            && !diff.is_empty()
        {
            out.local_diff.push(format!("--- {}", path.display()));
            out.local_diff.extend(diff);
        }
    }
    out
}

/// Resolve nothing mutable during repair. Only request the installed tree
/// when every local copy of the exact baseline is unavailable.
pub(super) fn repair_source(
    ctx: &SkillManagement,
    row: &ManagedSkillInstall,
    snapshot: Snapshot,
) -> Option<SkillCandidate> {
    if snapshot.verify(ctx).is_ok() || healthy_copy(row, &snapshot).is_some() {
        return None;
    }
    let remote = matches!(snapshot.source, SkillInstallSource::GitHub { .. });
    if remote && (snapshot.commit.is_none() || snapshot.tree.is_none()) {
        return None;
    }
    Some(SkillCandidate {
        source: snapshot.source,
        commit: snapshot.commit,
        version: snapshot.version,
        tree: if remote {
            snapshot.tree
        } else {
            Some(snapshot.digest)
        },
        executable: (!remote).then_some(snapshot.executable),
        name: row.name.clone(),
        description: row.description.clone(),
        selected: true,
        error: None,
    })
}

fn healthy_copy<'a>(row: &'a ManagedSkillInstall, snapshot: &Snapshot) -> Option<&'a PathBuf> {
    std::iter::once(&row.canonical_path)
        .chain(
            row.placements
                .iter()
                .filter(|p| p.mode == PlacementMode::Copy)
                .map(|p| &p.skill_path),
        )
        .find(|path| verified_tree(path, &snapshot.digest, Some(snapshot)))
}

pub(super) fn diff_files(old: Option<&Path>, new: &Path) -> Result<Vec<String>> {
    let before = old.map(files).unwrap_or_default();
    let after = files(new);
    let executable = |dir: &Path| -> Result<BTreeSet<PathBuf>> {
        Ok(sources::executable_files(dir)?
            .into_iter()
            .map(PathBuf::from)
            .collect())
    };
    let old_modes = old.map(executable).transpose()?.unwrap_or_default();
    let new_modes = executable(new)?;
    let mut diff = Vec::new();
    let mut detail = Vec::new();
    for path in before.union(&after) {
        let label = path.display();
        if !before.contains(path) {
            diff.push(format!("+ {label}"));
        } else if !after.contains(path) {
            diff.push(format!("- {label}"));
        } else if let Some(old) = old {
            let left = std::fs::read(old.join(path)).map_err(|e| storage("skill-diff", e))?;
            let right = std::fs::read(new.join(path)).map_err(|e| storage("skill-diff", e))?;
            if old_modes.contains(path) != new_modes.contains(path) {
                let mode = if new_modes.contains(path) { "+x" } else { "-x" };
                diff.push(format!("{mode} {label}"));
            }
            if left == right {
                continue;
            }
            diff.push(format!("~ {label}"));
            if left.len() + right.len() <= 128 * 1024
                && detail.len() < 120
                && let (Ok(a), Ok(b)) = (std::str::from_utf8(&left), std::str::from_utf8(&right))
                && !a.contains('\0')
                && !b.contains('\0')
            {
                let changes = similar::TextDiff::configure()
                    .timeout(Duration::from_millis(40))
                    .diff_lines(a, b);
                detail.push(format!("@@ {label}"));
                for line in changes
                    .unified_diff()
                    .context_radius(1)
                    .to_string()
                    .lines()
                    .take(120 - detail.len())
                {
                    detail.push(line.chars().take(300).collect());
                }
            }
        }
    }
    diff.extend(detail);
    Ok(diff)
}

/// A library-only install must not be discovered by scanning a user root,
/// even if the operator relocated an agent home to the managed directory.
pub(in crate::skills::install) fn check_store(ctx: &SkillManagement, root: &Path) -> Result<()> {
    let ledger = resolved_directory(&ctx.ledger_dir)?;
    let directories = crate::skills::skill_providers()
        .iter()
        .map(|p| {
            ctx.provider_roots
                .get(p.id)
                .cloned()
                .unwrap_or_else(|| p.default_global_root(&ctx.home))
        })
        .chain(ctx.harnesses.values().map(|h| h.root.clone()))
        .collect::<BTreeSet<_>>();
    for dir in directories {
        let dir = std::fs::canonicalize(&dir).unwrap_or(dir);
        if dir.starts_with(root)
            || root.starts_with(&dir)
            || dir.starts_with(&ledger)
            || ledger.starts_with(&dir)
        {
            return Err(invalid("skill-overlapping-roots", dir.display()));
        }
    }
    Ok(())
}

fn destinations(
    ctx: &SkillManagement,
    name: &str,
    ids: &[String],
    state: &LibraryState,
    digest: &str,
) -> Result<Vec<RecordedPlacement>> {
    let mut paths = Vec::new();
    let root = resolved_directory(&ctx.root)?;
    let copies = state.copies;
    let targets = resolve_skill_provider_destinations(&ctx.home, true, ids, &ctx.provider_roots)?
        .into_iter()
        .map(|d| (d.provider.to_owned(), d.root_path))
        .chain(
            state
                .harnesses
                .values()
                .map(|t| (t.provider.clone(), t.root.clone())),
        );
    let mut assigned = BTreeSet::new();
    for (provider, path) in targets {
        let parent = resolved_directory(&path)?;
        if !assigned.insert((provider.clone(), parent.clone())) {
            continue;
        }
        if parent.starts_with(&root) || root.starts_with(&parent) {
            return Err(invalid("skill-overlapping-roots", parent.display()));
        }
        paths.push(RecordedPlacement {
            provider,
            root_path: parent.clone(),
            skill_path: parent.join(name),
            mode: if copies {
                PlacementMode::Copy
            } else {
                PlacementMode::Symlink
            },
            digest: copies.then(|| digest.to_owned()),
        });
    }
    Ok(paths)
}

pub(super) fn readers(placements: &[RecordedPlacement], ctx: &SkillManagement) -> Vec<String> {
    let mut readers = BTreeSet::new();
    for p in placements {
        readers.insert(p.provider.clone());
        let mut known_root = false;
        for provider in crate::skills::skill_providers() {
            let root = ctx
                .provider_roots
                .get(provider.id)
                .cloned()
                .unwrap_or_else(|| provider.default_global_root(&ctx.home));
            if root == p.root_path {
                readers.insert(provider.id.to_owned());
                known_root = true;
            }
        }
        if !known_root {
            continue;
        }
        let shared = p.root_path == canonical_skills_root(&ctx.home);
        let source = SkillSourceInfo {
            owner: if shared {
                None
            } else {
                Some(p.provider.as_str())
            },
            source_kind: SkillSourceKind::Home,
            readers: None,
        };
        for preset in scanned_profile_ids() {
            if skill_profile_for(preset)
                .is_some_and(|profile| reads_skill_source(profile, &source, SkillSourceKind::Home))
            {
                readers.insert(preset.to_owned());
            }
        }
    }
    readers.remove("shared");
    readers.into_iter().collect()
}

fn base_preview(change: &Change, state: &LibraryState) -> Preview {
    Preview {
        action: change.action,
        name: change.name.clone(),
        version: state.current.as_ref().and_then(|s| s.version.clone()),
        commit: state.current.as_ref().and_then(|s| s.commit.clone()),
        paths: vec![],
        diff: vec![],
        visible_to: vec![],
        warnings: vec![],
        conflicts: vec![],
        manifest: None,
    }
}

fn path_change(path: &Path, action: &str, placements: &[RecordedPlacement]) -> PathChange {
    PathChange {
        path: path.to_path_buf(),
        action: action.into(),
        harness_ids: vec![],
        providers: placements
            .iter()
            .filter(|p| p.skill_path == path)
            .map(|p| p.provider.clone())
            .collect(),
    }
}

fn existing_paths(record: &ManagedSkillInstall) -> BTreeMap<PathBuf, PlacementMode> {
    let mut paths: BTreeMap<_, _> = record
        .placements
        .iter()
        .map(|p| (p.skill_path.clone(), p.mode))
        .collect();
    paths.insert(record.canonical_path.clone(), PlacementMode::Canonical);
    paths
}

impl Intent {
    fn check_paths(
        &mut self,
        ctx: &SkillManagement,
        change: &Change,
        old: Option<&ManagedSkillInstall>,
        baseline: Option<&Snapshot>,
        operation_id: &str,
    ) -> Result<()> {
        let previous = old.map(existing_paths).unwrap_or_default();
        let desired = self.next.as_ref().map(existing_paths).unwrap_or_default();
        let inputs: BTreeSet<_> = previous.keys().chain(desired.keys()).collect();
        let placements = self
            .next
            .as_ref()
            .map_or(&[][..], |r| r.placements.as_slice());
        for path in inputs {
            let parent = path.parent().ok_or_else(stale)?;
            if resolved_directory(parent)? != parent {
                return Err(AcpError::Conflict(format!(
                    "Directory changed: {}",
                    parent.display()
                )));
            }
            let found = inspect(path)?;
            let mode = desired.get(path);
            let owned = previous.get(path);
            let missing = found == Entry::Absent;
            let mut preserve = false;
            match (&found, owned, old) {
                (Entry::Absent, _, _) => {}
                (Entry::Link(_), Some(PlacementMode::Symlink), Some(row))
                    if links_to(path, &row.canonical_path) => {}
                (
                    Entry::Tree { digest, executable },
                    Some(PlacementMode::Copy | PlacementMode::Canonical),
                    Some(row),
                ) => {
                    let recorded = row
                        .placements
                        .iter()
                        .find(|p| p.skill_path == *path)
                        .and_then(|p| p.digest.as_ref())
                        .unwrap_or(&row.digest);
                    let modified =
                        digest != recorded || baseline.is_some_and(|v| v.executable != *executable);
                    if modified && !(is_adopted(row) && path == &row.canonical_path) {
                        if change.action == Action::Repair
                            && change.backup
                            && (baseline.is_some() || is_adopted(row))
                        {
                            let backup = ctx
                                .ledger_dir
                                .join("local-backups")
                                .join(operation_id)
                                .join(self.backups.len().to_string())
                                .join(&row.name);
                            self.preview.paths.push(path_change(&backup, "backup", &[]));
                            self.backups.insert(path.clone(), backup);
                        } else {
                            return Err(AcpError::Conflict(format!(
                                "Local changes in {}. Back up and repair first.",
                                path.display()
                            )));
                        }
                    }
                }
                (_, Some(PlacementMode::Symlink), _) if mode.is_none() => preserve = true,
                _ => {
                    return Err(AcpError::Conflict(format!(
                        "Occupied or unowned path: {}",
                        path.display()
                    )));
                }
            }
            let action = if preserve {
                "preserve"
            } else if mode.is_none() {
                if missing { "keep" } else { "remove" }
            } else if !missing
                && owned == mode
                && match &found {
                    Entry::Link(_) => self
                        .next
                        .as_ref()
                        .is_some_and(|r| links_to(path, &r.canonical_path)),
                    Entry::Tree { digest, executable } => {
                        self.next.as_ref().is_some_and(|r| r.digest == *digest)
                            && self
                                .state
                                .current
                                .as_ref()
                                .is_none_or(|s| s.executable == *executable)
                    }
                    _ => false,
                }
            {
                "keep"
            } else {
                match mode {
                    Some(PlacementMode::Symlink) => "link",
                    Some(PlacementMode::Copy) => "copy",
                    _ if missing => "install",
                    _ => "update",
                }
            };
            self.before.insert(path.clone(), found);
            let affected = if mode.is_some() {
                placements
            } else {
                old.map_or(&[][..], |r| r.placements.as_slice())
            };
            self.preview.paths.push(path_change(path, action, affected));
        }
        self.preview.visible_to = readers(placements, ctx);
        Ok(())
    }
}

pub(super) fn build(
    ctx: &SkillManagement,
    ledger: &Ledger,
    change: &Change,
    staged: Option<&tempfile::TempDir>,
    operation_id: &str,
) -> Result<Intent> {
    use Action::*;
    let name = &change.name;
    let old = installed(ledger, name);
    validate(change, old, ledger)?;
    let identity = SkillScope::Global.identity(&ctx.home);
    if old.is_some_and(|r| r.destination_identity != identity) {
        return Err(stale());
    }
    let mut state = old
        .map(|r| state_for(ledger, r))
        .unwrap_or_else(|| LibraryState {
            id: operation_id.to_owned(),
            ..Default::default()
        });
    let baseline = state.current.clone();
    let mut intent = Intent {
        preview: base_preview(change, &state),
        next: None,
        state: state.clone(),
        source_dir: None,
        before: BTreeMap::new(),
        backups: BTreeMap::new(),
    };
    if matches!(change.action, Install | Preferences) {
        state.pinned = change.pinned.unwrap_or(match &change.candidate {
            Some(c) => matches!(
                &c.source,
                SkillInstallSource::GitHub {
                    reference: Some(_),
                    ..
                }
            ),
            None => state.pinned,
        });
        if let Some(recommended) = change.recommended {
            state.muted = !recommended;
        }
    }
    if matches!(change.action, Install | Targets) {
        state.copies = change.copies.unwrap_or(state.copies);
    }
    if change.action == Preferences {
        intent.state = state;
        intent.next = old.cloned();
        return Ok(intent);
    }
    if change.action == Return {
        let row = old.ok_or_else(stale)?;
        let originals = ctx.return_preview(ledger, row)?;
        for path in existing_paths(row).keys().chain(originals.iter()) {
            if intent.before.contains_key(path) {
                continue;
            }
            intent.before.insert(path.clone(), inspect(path)?);
            intent.preview.paths.push(path_change(
                path,
                if originals.contains(path) {
                    "restore"
                } else {
                    "remove"
                },
                &row.placements,
            ));
        }
        return Ok(intent);
    }
    if change.action == Uninstall {
        intent.check_paths(ctx, change, old, baseline.as_ref(), operation_id)?;
        annotate_targets(&mut intent.preview, &state.harnesses);
        return Ok(intent);
    }
    let root = resolved_directory(&ctx.root)?;
    check_store(ctx, &root)?;
    let canonical_path = root.join(name);
    let adopted = old.is_some_and(is_adopted);
    let old_dir = old.map(|r| r.canonical_path.as_path());
    // A legacy shared-root installation needs its own first recovery point.
    if let Some(row) = old
        && baseline.is_none()
        && !adopted
    {
        let original = Snapshot::capture(
            format!("{operation_id}-original"),
            row.source.clone(),
            &row.canonical_path,
            None,
        )?;
        if original.digest != row.digest {
            return Err(stale());
        }
        state.current = Some(original);
    }
    let source_dir = if let (Some(candidate), Some(staged)) = (&change.candidate, staged) {
        if let Some(current) = &baseline {
            current.verify(ctx)?;
        }
        let path = staged.path().join(name);
        let snapshot = Snapshot::capture(
            operation_id.into(),
            candidate.source.clone(),
            &path,
            Some(candidate),
        )?;
        state.previous = state.current.replace(snapshot);
        path
    } else if change.action == Rollback {
        let prior = state
            .previous
            .take()
            .ok_or_else(|| invalid("skill-rollback", "No previous version."))?;
        let path = prior.verify(ctx)?;
        state.current = Some(prior);
        path
    } else if let Some(snapshot) = &baseline {
        match snapshot.verify(ctx) {
            Ok(path) => path,
            Err(error) if change.action == Repair => {
                // Rebuild only from a byte- and mode-identical managed tree. Leave
                // a corrupt snapshot untouched so its contents can be recovered.
                let row = old.ok_or_else(stale)?;
                let source = healthy_copy(row, snapshot)
                    .cloned()
                    .or_else(|| staged.map(|temp| temp.path().join(name)))
                    .filter(|path| verified_tree(path, &snapshot.digest, Some(snapshot)))
                    .ok_or(error)?;
                state.current = Some(Snapshot {
                    id: operation_id.into(),
                    ..snapshot.clone()
                });
                source
            }
            Err(error) => return Err(error),
        }
    } else {
        let path = old_dir.ok_or_else(stale)?;
        if !matches!(inspect(path)?, Entry::Tree { .. }) {
            return Err(stale());
        }
        path.to_path_buf()
    };
    let manifest = read_skill_manifest(&source_dir)?;
    let (actual, description) = skill_manifest_identity(Path::new(name), &manifest)?;
    if actual != *name {
        return Err(invalid("skill-name-changed", actual));
    }
    let (source, digest) = if let Some(snapshot) = &state.current {
        (snapshot.source.clone(), snapshot.digest.clone())
    } else {
        let row = old.ok_or_else(stale)?;
        let Entry::Tree { digest, .. } = inspect(&source_dir)? else {
            return Err(stale());
        };
        (row.source.clone(), digest)
    };
    let original_targets = state.harnesses.clone();
    if matches!(change.action, Install | Targets) {
        state.provider_targets = change.providers.clone();
        state.harnesses.clear();
        for id in change.harness_ids.iter().flatten() {
            let mut target = ctx
                .harnesses
                .get(id)
                .cloned()
                .ok_or_else(|| invalid("skill-harness-unavailable", id))?;
            target.root = resolved_directory(&target.root)?;
            state.harnesses.insert(id.clone(), target);
        }
    } else {
        for (id, recorded) in &state.harnesses {
            let target = ctx
                .harnesses
                .get(id)
                .ok_or_else(|| invalid("skill-harness-unavailable", id))?;
            if target.provider != recorded.provider
                || resolved_directory(&target.root)? != recorded.root
            {
                return Err(AcpError::Conflict(format!(
                    "Harness {id} changed. Review its targets first."
                )));
            }
        }
    }
    let mut ids = state
        .provider_targets
        .clone()
        .unwrap_or_else(|| old.map(|row| providers(ctx, row)).unwrap_or_default());
    if change.action != Targets && !adopted && baseline.is_none() && old.is_some() && ids.is_empty()
    {
        ids.push("codex".into());
    }
    if !adopted {
        state.provider_targets = Some(ids.clone());
    }
    let placements = if adopted && change.action == Repair {
        let mut placements = old.ok_or_else(stale)?.placements.clone();
        for p in &mut placements {
            if p.mode == PlacementMode::Copy {
                p.digest = Some(digest.clone());
            }
        }
        placements
    } else {
        destinations(ctx, name, &ids, &state, &digest)?
    };
    intent.preview = base_preview(change, &state);
    intent.preview.manifest = Some(manifest.chars().take(8192).collect());
    intent.next = Some(ManagedSkillInstall {
        name: name.clone(),
        scope: SkillScope::Global,
        destination_identity: identity,
        canonical_path,
        placements,
        digest,
        description,
        source,
        installed_at: old.map_or_else(String::new, |r| r.installed_at.clone()),
        operation_id: operation_id.into(),
    });
    intent.source_dir = Some(source_dir);
    intent.state = state;
    intent.check_paths(ctx, change, old, baseline.as_ref(), operation_id)?;
    annotate_targets(&mut intent.preview, &intent.state.harnesses);
    for change in &mut intent.preview.paths {
        if change.action == "remove" || change.action == "preserve" {
            change.harness_ids = ids_at(&change.path, &original_targets);
        }
    }
    Ok(intent)
}

fn ids_at(path: &Path, targets: &BTreeMap<String, HarnessTarget>) -> Vec<String> {
    targets
        .iter()
        .filter(|(_, t)| path.parent() == Some(&t.root))
        .map(|(id, _)| id.clone())
        .collect()
}

fn annotate_targets(preview: &mut Preview, targets: &BTreeMap<String, HarnessTarget>) {
    for change in &mut preview.paths {
        change.harness_ids = ids_at(&change.path, targets);
    }
}

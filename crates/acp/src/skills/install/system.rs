//! Planning and publishing system skills under the install ledger lock.

use super::*;
use crate::skills::system::{
    SYSTEM_SKILLS, SystemPlacementAction, SystemSkillAction, SystemSkillChange,
    SystemSkillPlacement, SystemSkillPreview, SystemSkillState, package_markdown,
};

pub(crate) struct SystemSkillInstall {
    pub workspace_id: Option<String>,
    pub root: PathBuf,
    pub ledger_dir: PathBuf,
    pub provider_roots: BTreeMap<&'static str, PathBuf>,
}

impl SystemSkillInstall {
    fn scope(&self) -> SkillScope {
        match self.workspace_id {
            Some(_) => SkillScope::Workspace {
                cwd: self.root.clone(),
            },
            None => SkillScope::Global,
        }
    }

    fn identity(&self) -> String {
        self.scope().identity(&self.root)
    }

    pub(crate) fn states(&self) -> Result<Vec<SystemSkillState>> {
        let ledger = read_ledger(&self.ledger_dir)?;
        Ok(SYSTEM_SKILLS
            .iter()
            .map(|skill| self.state(&ledger, skill.id))
            .collect())
    }

    fn state(&self, ledger: &Ledger, id: &str) -> SystemSkillState {
        let identity = self.identity();
        let state = match &self.workspace_id {
            Some(workspace_id) => ledger
                .system_skills
                .get(workspace_id)
                .and_then(|skills| skills.get(id)),
            None => ledger.global_system_skills.get(id),
        };
        if let Some(state) = state {
            return state.clone();
        }
        // Recognize installs from the original system-package endpoint.
        let mut state = SystemSkillState {
            skill_id: id.into(),
            ..Default::default()
        };
        if let Some(record) = ledger.installs.iter().find(|record| {
            record.destination_identity == identity
                && record.scope.is_global() == self.workspace_id.is_none()
                && record.name == id
        }) && let SkillInstallSource::System { version, .. } = &record.source
        {
            state.version = Some(version.clone());
            state.revision = Some(record.operation_id.clone());
        }
        state
    }

    /// Verify the exact placement reached by a bound harness.
    pub(crate) async fn verify_binding(
        self,
        global: Self,
        skill_id: &'static str,
        harness_id: String,
        provider: &'static str,
    ) -> Result<VerifiedSystemSkill> {
        let guard = lock_ledger(&self.ledger_dir).await?;
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            let ledger = read_ledger(&self.ledger_dir)?;
            let local = self.state(&ledger, skill_id);
            let (installation, state) = if local.harness_ids.contains(&harness_id) {
                (&self, local)
            } else {
                (&global, global.state(&ledger, skill_id))
            };
            installation.verify_binding_on_disk(&ledger, state, &harness_id, provider)
        })
        .await
        .map_err(|error| storage("skill-system-preflight", error))?
    }

    fn verify_binding_on_disk(
        &self,
        ledger: &Ledger,
        state: SystemSkillState,
        harness_id: &str,
        provider: &str,
    ) -> Result<VerifiedSystemSkill> {
        let skill_id = state.skill_id.as_str();
        let missing = || {
            AcpError::Conflict(format!(
                "Install {skill_id} for this harness globally or in this workspace from Skills settings."
            ))
        };
        let repair = |path: &Path, reason: &str| {
            AcpError::Conflict(format!(
                "{skill_id} at {}: {reason}. Check Skills settings.",
                path.display()
            ))
        };
        if !state.harness_ids.iter().any(|id| id == harness_id) {
            return Err(missing());
        }
        let version = state.version.ok_or_else(missing)?;
        let canonical = canonical_skills_root(&self.root).join(skill_id);
        if package_markdown(skill_id, &version).is_none() {
            return Err(repair(
                &canonical,
                "installed version is unavailable in this release",
            ));
        }
        let identity = self.identity();
        let install = ledger.installs.iter().find(|record| {
            record.destination_identity == identity
                && record.scope.is_global() == self.workspace_id.is_none()
                && record.name == skill_id
                && record.canonical_path == canonical
                && state.revision.as_deref() == Some(record.operation_id.as_str())
                && matches!(&record.source, SkillInstallSource::System { id, version: installed }
                    if id == skill_id && installed == &version)
        }).ok_or_else(|| repair(&canonical, "installation record cannot be verified"))?;
        self.require_owned_placement(&canonical, |path| tree_is(path, Some(&install.digest)))
            .map_err(|reason| repair(&canonical, &reason))?;

        let dest = self
            .destinations(&[provider.into()])?
            .into_iter()
            .next()
            .ok_or_else(missing)?;
        let path = dest.root_path.join(skill_id);
        let placement = install
            .placements
            .iter()
            .find(|placement| placement.provider == provider && placement.skill_path == path)
            .ok_or_else(|| {
                repair(
                    &path,
                    "harness placement is missing from the installation record",
                )
            })?;
        if path != canonical {
            self.require_owned_placement(&path, |path| owns_placement(placement, &canonical, path))
                .map_err(|reason| repair(&path, &reason))?;
        }
        Ok(VerifiedSystemSkill {
            version,
            markdown_path: path.join("SKILL.md"),
        })
    }

    fn destinations(&self, providers: &[String]) -> Result<Vec<SkillProviderDestination>> {
        resolve_skill_provider_destinations(
            &self.root,
            self.workspace_id.is_none(),
            providers,
            &self.provider_roots,
        )
    }

    fn placement_conflict(&self, path: &Path, owned: impl FnOnce(&Path) -> bool) -> Option<String> {
        // An explicit provider home may be outside the user's home directory.
        // Check its ancestor chain before operating there.
        let boundary = if !path.starts_with(&self.root)
            && self
                .provider_roots
                .values()
                .any(|root| path.parent() == Some(root))
        {
            path.ancestors().last().unwrap_or(&self.root)
        } else {
            &self.root
        };
        placement_conflict(boundary, path, owned)
    }

    fn require_owned_placement(
        &self,
        path: &Path,
        owned: impl FnOnce(&Path) -> bool,
    ) -> std::result::Result<(), String> {
        let mut found = false;
        if let Some(reason) = self.placement_conflict(path, |path| {
            found = true;
            owned(path)
        }) {
            return Err(reason);
        }
        if !found {
            return Err("installed skill is missing".into());
        }
        Ok(())
    }

    pub(crate) async fn preview(
        self,
        change: SystemSkillChange,
        providers: Vec<String>,
    ) -> Result<SystemSkillPreview> {
        let _guard = lock_ledger(&self.ledger_dir).await?;
        tokio::task::spawn_blocking(move || {
            let ledger = read_ledger(&self.ledger_dir)?;
            Ok(self.plan(&ledger, &change, &providers)?.preview)
        })
        .await
        .map_err(|error| storage("skill-system-preview", error))?
    }

    pub(crate) async fn apply(
        self,
        change: SystemSkillChange,
        providers: Vec<String>,
        revision: Option<String>,
        launch_guard: tokio::sync::OwnedRwLockWriteGuard<()>,
    ) -> Result<SystemSkillState> {
        // Keep the lock in the worker even if the HTTP caller disconnects.
        let guard = lock_ledger(&self.ledger_dir).await?;
        tokio::task::spawn_blocking(move || {
            let (_guard, _launch_guard) = (guard, launch_guard);
            let ledger = read_ledger(&self.ledger_dir)?;
            if self.state(&ledger, &change.skill_id).revision != revision {
                return Err(AcpError::Conflict(
                    "System skills changed. Preview again.".into(),
                ));
            }
            let plan = self.plan(&ledger, &change, &providers)?;
            if !plan.preview.conflicts.is_empty() {
                return Err(AcpError::Conflict(plan.preview.conflicts.join("\n")));
            }
            let current = &plan.preview.current;
            if current.harness_ids == plan.harness_ids
                && current.version == plan.preview.version
                && plan
                    .preview
                    .placements
                    .iter()
                    .all(|p| p.action == SystemPlacementAction::Keep)
            {
                return Ok(plan.preview.current);
            }
            let state = self.publish(ledger, plan, change.action)?;
            crate::skills::discovery::clear_skill_scan_cache();
            Ok(state)
        })
        .await
        .map_err(|error| storage("skill-system-apply", error))?
    }

    fn plan(
        &self,
        ledger: &Ledger,
        change: &SystemSkillChange,
        providers: &[String],
    ) -> Result<Plan> {
        let id = &change.skill_id;
        let skill = SYSTEM_SKILLS
            .iter()
            .find(|skill| skill.id == id)
            .ok_or_else(|| AcpError::NotFound(format!("Unknown system skill: {id}")))?;
        let current = self.state(ledger, id);
        let mut harness_ids = change.harness_ids.clone();
        harness_ids.sort_unstable();
        harness_ids.dedup();
        let version = match change.action {
            SystemSkillAction::Rollback => {
                if current.harness_ids != harness_ids || current.harness_ids.is_empty() {
                    return Err(invalid(
                        "skill-system-rollback-harnesses",
                        "Use the currently enabled harnesses",
                    ));
                }
                Some(current.previous_version.clone().ok_or_else(|| {
                    AcpError::Conflict("No previous system skill version is available.".into())
                })?)
            }
            SystemSkillAction::Set if harness_ids.is_empty() => None,
            SystemSkillAction::Set => Some(
                change
                    .version
                    .clone()
                    .or_else(|| current.version.clone())
                    .unwrap_or_else(|| skill.version.into()),
            ),
        };
        let markdown = version
            .as_deref()
            .map(|version| {
                package_markdown(id, version)
                    .ok_or_else(|| invalid("skill-system-unknown-version", version))
            })
            .transpose()?;
        let identity = self.identity();
        let existing = ledger
            .installs
            .iter()
            .position(|record| record.destination_identity == identity && record.name == *id);
        let record = existing.map(|index| &ledger.installs[index]);
        let previous = record.filter(|record| {
            record.scope.is_global() == self.workspace_id.is_none()
                && matches!(&record.source, SkillInstallSource::System { .. })
        });
        let canonical_root = canonical_skills_root(&self.root);
        let canonical = canonical_root.join(id);
        let destinations = self.destinations(providers)?;
        let mut placements = Vec::new();
        let mut conflicts = Vec::new();
        let mut removals = Vec::new();

        if version.is_some() || previous.is_some() {
            let conflict = if record.is_some() && previous.is_none() {
                Some("Owned by another installation".into())
            } else {
                self.placement_conflict(&canonical, |path| {
                    previous.is_some_and(|old| tree_is(path, Some(&old.digest)))
                })
            };
            let action = if version.is_none() {
                SystemPlacementAction::Remove
            } else if matches!(inspect_path(&canonical), PathState::Missing) {
                SystemPlacementAction::Install
            } else if current.version != version {
                SystemPlacementAction::Update
            } else {
                SystemPlacementAction::Keep
            };
            push_placement(
                &mut placements,
                &mut conflicts,
                "shared",
                &canonical,
                action,
                conflict,
            );
        }

        for dest in &destinations {
            if dest.reads_canonical_root {
                continue;
            }
            let path = dest.root_path.join(id);
            let recorded =
                previous.and_then(|old| old.placements.iter().find(|p| p.skill_path == path));
            let conflict = self.placement_conflict(&path, |path| {
                recorded.is_some_and(|p| owns_placement(p, &canonical, path))
            });
            let action = if matches!(inspect_path(&path), PathState::Missing) {
                SystemPlacementAction::Install
            } else if recorded.is_some_and(|p| p.mode == PlacementMode::Copy) {
                // New system installs use links, while retaining support for recorded old copies.
                removals.push(path.clone());
                SystemPlacementAction::Update
            } else {
                SystemPlacementAction::Keep
            };
            push_placement(
                &mut placements,
                &mut conflicts,
                dest.provider,
                &path,
                action,
                conflict,
            );
        }

        if let Some(previous) = previous {
            for placement in &previous.placements {
                if placement.mode == PlacementMode::Canonical
                    || destinations
                        .iter()
                        .any(|dest| dest.root_path.join(id) == placement.skill_path)
                {
                    continue;
                }
                let path = &placement.skill_path;
                let conflict = self
                    .placement_conflict(path, |path| owns_placement(placement, &canonical, path));
                push_placement(
                    &mut placements,
                    &mut conflicts,
                    &placement.provider,
                    path,
                    SystemPlacementAction::Remove,
                    conflict,
                );
                removals.push(path.clone());
            }
            if version.is_none() {
                removals.push(canonical.clone());
            }
        }

        Ok(Plan {
            preview: SystemSkillPreview {
                current,
                version,
                placements,
                conflicts,
            },
            existing: previous.and(existing),
            canonical,
            destinations,
            removals,
            harness_ids,
            markdown,
        })
    }

    fn publish(
        &self,
        mut ledger: Ledger,
        plan: Plan,
        action: SystemSkillAction,
    ) -> Result<SystemSkillState> {
        let id = &plan.preview.current.skill_id;
        let identity = self.identity();
        let mut journal = Journal {
            id: uuid::Uuid::new_v4().to_string(),
            name: id.clone(),
            destination_identity: identity.clone(),
            canonical_path: plan.canonical.clone(),
            started_at: chrono::Utc::now().timestamp_millis(),
            steps: Vec::new(),
        };
        std::fs::create_dir_all(self.ledger_dir.join(JOURNAL_DIR))
            .map_err(|err| storage("skill-install-journal", err))?;
        write_journal(&self.ledger_dir, &journal)?;

        let result = (|| {
            let previous = plan.existing.map(|index| &ledger.installs[index]);
            for path in &plan.removals {
                let conflict = self.placement_conflict(path, |path| {
                    previous.is_some_and(|record| {
                        if path == plan.canonical {
                            tree_is(path, Some(&record.digest))
                        } else {
                            record.placements.iter().any(|placement| {
                                placement.skill_path == path
                                    && owns_placement(placement, &plan.canonical, path)
                            })
                        }
                    })
                });
                if let Some(conflict) = conflict {
                    return Err(AcpError::Conflict(format!(
                        "{}: {conflict}",
                        path.display()
                    )));
                }
                if !matches!(inspect_path(path), PathState::Missing) {
                    displace(&self.ledger_dir, &mut journal, path)?;
                }
            }
            let record = match (plan.markdown, plan.preview.version.as_ref()) {
                (Some(markdown), Some(version)) => {
                    let req = InstallSkillRequest {
                        source: SkillInstallSource::System {
                            id: id.clone(),
                            version: version.clone(),
                        },
                        scope: self.scope(),
                        providers: Vec::new(),
                        home: self.root.clone(),
                        env: BTreeMap::new(),
                        ledger_dir: self.ledger_dir.clone(),
                        copies: false,
                    };
                    let dir = stage_system_markdown(&self.ledger_dir, markdown)?;
                    let digest = digest_tree(dir.path(), false, &SKILL_TREE_LIMITS)
                        .map_err(|err| storage("skill-system-digest", format!("{err:?}")))?
                        .digest;
                    let state = classify_install(&plan.canonical, previous, &digest);
                    if let Some(conflict) = state.conflict() {
                        return Err(AcpError::Conflict(conflict.into()));
                    }
                    let placed = install_transaction(
                        &req,
                        state,
                        id,
                        dir.path(),
                        &digest,
                        &plan.destinations,
                        plan.canonical.parent().expect("skill has a root"),
                        &plan.canonical,
                        previous,
                        &mut journal,
                    )?;
                    if !placed.skipped.is_empty() || !placed.rolled_back.is_empty() {
                        return Err(AcpError::Conflict(format!(
                            "System skill placement failed: {:?} {:?}",
                            placed.skipped, placed.rolled_back,
                        )));
                    }
                    Some(ManagedSkillInstall {
                        name: id.clone(),
                        scope: req.scope,
                        destination_identity: identity.clone(),
                        canonical_path: plan.canonical.clone(),
                        placements: placed.recorded,
                        digest,
                        description: read_skill_identity(dir.path())?.1,
                        source: req.source,
                        installed_at: now_rfc3339(),
                        operation_id: journal.id.clone(),
                    })
                }
                _ => None,
            };
            match (plan.existing, record) {
                (Some(index), Some(record)) => ledger.installs[index] = record,
                (None, Some(record)) => ledger.installs.push(record),
                (Some(index), None) => {
                    ledger.installs.remove(index);
                }
                (None, None) => {}
            }
            let current = &plan.preview.current;
            let previous_version = match (&plan.preview.version, action) {
                (None, _) | (_, SystemSkillAction::Rollback) => None,
                (next, _) if next == &current.version => current.previous_version.clone(),
                _ => current
                    .version
                    .clone()
                    .filter(|version| package_markdown(id, version).is_some()),
            };
            let state = SystemSkillState {
                skill_id: id.clone(),
                version: plan.preview.version,
                previous_version,
                revision: Some(journal.id.clone()),
                harness_ids: plan.harness_ids,
            };
            let skills = match &self.workspace_id {
                Some(workspace_id) => ledger
                    .system_skills
                    .entry(workspace_id.clone())
                    .or_default(),
                None => &mut ledger.global_system_skills,
            };
            skills.insert(id.clone(), state.clone());
            write_ledger(&self.ledger_dir, &ledger)?;
            Ok(state)
        })();
        if result.is_ok() {
            finalize_steps(&journal);
        } else {
            undo_steps(&journal.steps, &journal.canonical_path);
        }
        let _ = std::fs::remove_file(journal_file(&self.ledger_dir, &journal.id));
        result
    }
}

pub(crate) struct VerifiedSystemSkill {
    pub version: String,
    pub markdown_path: PathBuf,
}

struct Plan {
    preview: SystemSkillPreview,
    existing: Option<usize>,
    canonical: PathBuf,
    destinations: Vec<SkillProviderDestination>,
    removals: Vec<PathBuf>,
    harness_ids: Vec<String>,
    markdown: Option<&'static str>,
}

fn push_placement(
    placements: &mut Vec<SystemSkillPlacement>,
    conflicts: &mut Vec<String>,
    provider: &str,
    path: &Path,
    action: SystemPlacementAction,
    conflict: Option<String>,
) {
    if let Some(message) = conflict.as_ref() {
        conflicts.push(format!("{}: {message}", path.display()));
    }
    placements.push(SystemSkillPlacement {
        provider: provider.into(),
        path: path.into(),
        action,
        conflict,
    });
}

fn placement_conflict(
    root: &Path,
    path: &Path,
    owned: impl FnOnce(&Path) -> bool,
) -> Option<String> {
    let Some(parent) = path.parent().filter(|parent| parent.starts_with(root)) else {
        return Some("Path is outside the installation directory".into());
    };
    for ancestor in parent
        .ancestors()
        .take_while(|ancestor| ancestor.starts_with(root))
    {
        match inspect_path(ancestor) {
            PathState::Missing => {}
            PathState::Present(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
            _ => return Some(format!("Unsafe skill directory: {}", ancestor.display())),
        }
    }
    match inspect_path(path) {
        PathState::Missing => None,
        PathState::Present(_) if owned(path) => None,
        PathState::Present(_) => Some("Existing skill is modified or unowned".into()),
        PathState::Unreadable => Some("Skill path is unreadable".into()),
    }
}

fn owns_placement(placement: &RecordedPlacement, canonical: &Path, path: &Path) -> bool {
    match placement.mode {
        PlacementMode::Symlink => links_to(path, canonical),
        PlacementMode::Canonical | PlacementMode::Copy => {
            tree_is(path, placement.digest.as_deref())
        }
    }
}

fn displace(ledger_dir: &Path, journal: &mut Journal, path: &Path) -> Result<()> {
    let backup = path.with_file_name(backup_name(&journal.name));
    step(
        ledger_dir,
        journal,
        JournalStep::Displaced {
            from: path.into(),
            backup: backup.clone(),
        },
    )?;
    std::fs::rename(path, backup).map_err(|err| storage("skill-system-remove", err))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skills::system::EVIDENCE_SKILL_ID;

    #[tokio::test]
    async fn global_system_skill_fallback_preserves_workspace_bindings_and_versions() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let ledger_dir = root.join("ledger");
        let user_home = root.join("home");
        let workspace_root = root.join("project");
        let claude_root = root.join("claude-home/skills");
        let global = || SystemSkillInstall {
            workspace_id: None,
            root: user_home.clone(),
            ledger_dir: ledger_dir.clone(),
            provider_roots: BTreeMap::from([("claude-code", claude_root.clone())]),
        };
        let workspace = || SystemSkillInstall {
            workspace_id: Some("project".into()),
            root: workspace_root.clone(),
            ledger_dir: ledger_dir.clone(),
            provider_roots: BTreeMap::new(),
        };
        let providers = vec!["claude-code".into()];
        let launch = Arc::new(tokio::sync::RwLock::new(()));
        let change = |action, ids: &[&str], version: Option<&str>| SystemSkillChange {
            skill_id: EVIDENCE_SKILL_ID.into(),
            harness_ids: ids.iter().map(|id| (*id).into()).collect(),
            action,
            version: version.map(str::to_owned),
        };
        let plan = global()
            .preview(
                change(SystemSkillAction::Set, &["claude"], Some("1.1.0")),
                providers.clone(),
            )
            .await
            .unwrap();
        assert!(plan.conflicts.is_empty());
        assert!(!claude_root.exists());
        let installed = global()
            .apply(
                change(SystemSkillAction::Set, &["claude"], Some("1.1.0")),
                providers.clone(),
                plan.current.revision,
                launch.clone().write_owned().await,
            )
            .await
            .unwrap();
        let updated = global()
            .apply(
                change(SystemSkillAction::Set, &["claude"], Some("1.2.0")),
                providers.clone(),
                installed.revision,
                launch.clone().write_owned().await,
            )
            .await
            .unwrap();
        let verified = workspace()
            .verify_binding(global(), EVIDENCE_SKILL_ID, "claude".into(), "claude-code")
            .await
            .unwrap();
        assert_eq!(
            verified.markdown_path,
            claude_root.join(EVIDENCE_SKILL_ID).join("SKILL.md")
        );
        assert_eq!(verified.version, "1.2.0");
        assert!(
            workspace()
                .verify_binding(
                    global(),
                    EVIDENCE_SKILL_ID,
                    "another-claude".into(),
                    "claude-code"
                )
                .await
                .is_err()
        );

        let local = workspace()
            .apply(
                change(SystemSkillAction::Set, &["claude"], Some("1.0.0")),
                providers.clone(),
                None,
                launch.clone().write_owned().await,
            )
            .await
            .unwrap();
        let verified = workspace()
            .verify_binding(global(), EVIDENCE_SKILL_ID, "claude".into(), "claude-code")
            .await
            .unwrap();
        assert_eq!(verified.version, "1.0.0");
        assert!(verified.markdown_path.starts_with(&workspace_root));

        let restored = global()
            .apply(
                change(SystemSkillAction::Rollback, &["claude"], None),
                providers,
                updated.revision,
                launch.write_owned().await,
            )
            .await
            .unwrap();
        assert_eq!(restored.version.as_deref(), Some("1.1.0"));
        let workspace_state = workspace().states().unwrap();
        assert_eq!(workspace_state[0].revision, local.revision);
        assert_eq!(workspace_state[0].version.as_deref(), Some("1.0.0"));
        std::fs::remove_file(&verified.markdown_path).unwrap();
        assert!(
            workspace()
                .verify_binding(global(), EVIDENCE_SKILL_ID, "claude".into(), "claude-code")
                .await
                .is_err()
        );
    }
    #[test]
    fn recovery_distinguishes_interrupted_and_committed_removal() {
        check_removal_recovery(false);
        check_removal_recovery(true);
    }

    fn check_removal_recovery(global: bool) {
        let directory = tempfile::tempdir().unwrap();
        let ledger_dir = directory.path().join("ledger");
        std::fs::create_dir_all(ledger_dir.join(JOURNAL_DIR)).unwrap();
        let canonical = directory.path().join("autonomics-evidence");
        std::fs::create_dir(&canonical).unwrap();
        std::fs::write(canonical.join("SKILL.md"), "original").unwrap();
        let mut journal = Journal {
            id: "test-removal".into(),
            name: "autonomics-evidence".into(),
            destination_identity: "workspace-root".into(),
            canonical_path: canonical.clone(),
            started_at: 0,
            steps: Vec::new(),
        };

        displace(&ledger_dir, &mut journal, &canonical).unwrap();
        assert!(!canonical.exists());
        recover_stale_staging(&ledger_dir).unwrap();
        assert_eq!(
            std::fs::read_to_string(canonical.join("SKILL.md")).unwrap(),
            "original"
        );

        journal.steps.clear();
        displace(&ledger_dir, &mut journal, &canonical).unwrap();
        let mut ledger = read_ledger(&ledger_dir).unwrap();
        let skills = if global {
            &mut ledger.global_system_skills
        } else {
            ledger
                .system_skills
                .entry("workspace-id".into())
                .or_default()
        };
        skills.insert(
            journal.name.clone(),
            SystemSkillState {
                skill_id: journal.name.clone(),
                revision: Some(journal.id.clone()),
                ..Default::default()
            },
        );
        write_ledger(&ledger_dir, &ledger).unwrap();
        recover_stale_staging(&ledger_dir).unwrap();
        assert!(!canonical.exists());
        let JournalStep::Displaced { backup, .. } = &journal.steps[0] else {
            panic!("expected a displaced skill");
        };
        assert!(!backup.exists());
    }
}

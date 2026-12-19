//! Move a scanned user skill to the managed store and publish harness links.

use super::*;
use crate::skills::types::{DiscoveredSkill, SkillScope as DiscoveryScope, SkillSourceKind};
use std::collections::BTreeSet;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum SkillManagementTarget {
    Discovered { id: String },
    Managed { name: String },
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SkillManagementRequest {
    pub target: SkillManagementTarget,
    #[serde(default)]
    pub providers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SkillManagementLink {
    #[cfg_attr(feature = "schema", schema(value_type = String))]
    pub path: PathBuf,
    pub providers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SkillManagementPreview {
    pub name: String,
    #[cfg_attr(feature = "schema", schema(value_type = Option<String>))]
    pub source_path: Option<PathBuf>,
    #[cfg_attr(feature = "schema", schema(value_type = String))]
    pub canonical_path: PathBuf,
    pub links: Vec<SkillManagementLink>,
    pub conflicts: Vec<String>,
    pub revision: Option<String>,
    pub digest: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct BulkSkillAdoptionItem {
    pub id: String,
    pub preview: SkillManagementPreview,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct BulkSkillAdoptionIssue {
    pub id: String,
    pub name: String,
    #[cfg_attr(feature = "schema", schema(value_type = Option<String>))]
    pub source_path: Option<PathBuf>,
    pub reason: String,
}

#[derive(Debug, Default, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct BulkSkillAdoptionPreview {
    pub ready: Vec<BulkSkillAdoptionItem>,
    pub skipped: Vec<BulkSkillAdoptionIssue>,
}

#[derive(Debug, Default, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct BulkSkillAdoptionResult {
    pub adopted: Vec<ManagedSkillInstall>,
    pub skipped: Vec<BulkSkillAdoptionIssue>,
}

const DUPLICATE_NAME: &str =
    "Several scanned skill folders have this name. Choose a source in the individual skill dialog.";

pub(crate) struct SkillManagement {
    pub home: PathBuf,
    pub root: PathBuf,
    pub ledger_dir: PathBuf,
    pub provider_roots: BTreeMap<&'static str, PathBuf>,
}

impl SkillManagement {
    pub(crate) async fn preview_bulk(
        self,
        scanned: Vec<DiscoveredSkill>,
    ) -> Result<BulkSkillAdoptionPreview> {
        let guard = lock_ledger(&self.ledger_dir).await?;
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            let ledger = read_ledger(&self.ledger_dir)?;
            let candidates = bulk_candidates(&ledger, scanned);
            let duplicates = duplicate_names(&candidates);
            let mut result = BulkSkillAdoptionPreview::default();
            for skill in &candidates {
                let planned = if duplicates.contains(skill.name.as_str()) {
                    Err(AcpError::Conflict(DUPLICATE_NAME.into()))
                } else {
                    self.plan(&ledger, &adoption_request(&skill.id), Some(skill))
                        .and_then(|plan| {
                            check_preview_conflicts(&plan.preview)?;
                            Ok(plan.preview)
                        })
                };
                match planned {
                    Ok(preview) => result.ready.push(BulkSkillAdoptionItem {
                        id: skill.id.clone(),
                        preview,
                    }),
                    Err(error) => result.skipped.push(BulkSkillAdoptionIssue {
                        id: skill.id.clone(),
                        name: skill.name.clone(),
                        source_path: Some(skill.directory_path.clone()),
                        reason: error.to_string(),
                    }),
                }
            }
            Ok(result)
        })
        .await
        .map_err(|error| storage("skill-management-bulk-preview", error))?
    }

    pub(crate) async fn apply_bulk(
        self,
        scanned: Vec<DiscoveredSkill>,
        items: Vec<BulkSkillAdoptionItem>,
        launch_guard: tokio::sync::OwnedRwLockWriteGuard<()>,
    ) -> Result<BulkSkillAdoptionResult> {
        let guard = lock_ledger(&self.ledger_dir).await?;
        tokio::task::spawn_blocking(move || {
            let (_guard, _launch_guard) = (guard, launch_guard);
            let candidates = bulk_candidates(&read_ledger(&self.ledger_dir)?, scanned);
            let duplicates = duplicate_names(&candidates);
            let by_id: BTreeMap<_, _> = candidates
                .iter()
                .map(|skill| (skill.id.as_str(), skill))
                .collect();
            let mut result = BulkSkillAdoptionResult::default();
            let mut seen = BTreeSet::new();
            for item in items {
                if !seen.insert(item.id.clone()) {
                    continue;
                }
                let outcome = (|| {
                    let skill = by_id.get(item.id.as_str()).ok_or_else(|| {
                        AcpError::Conflict(
                            "This skill changed or is already managed. Preview again.".into(),
                        )
                    })?;
                    if duplicates.contains(skill.name.as_str()) {
                        return Err(AcpError::Conflict(DUPLICATE_NAME.into()));
                    }
                    let ledger = read_ledger(&self.ledger_dir)?;
                    self.apply_plan(
                        ledger,
                        &adoption_request(&item.id),
                        Some(skill),
                        &item.preview,
                    )
                })();
                match outcome {
                    Ok(record) => result.adopted.push(record),
                    Err(error) => result.skipped.push(BulkSkillAdoptionIssue {
                        id: item.id,
                        name: item.preview.name,
                        source_path: item.preview.source_path,
                        reason: error.to_string(),
                    }),
                }
            }
            Ok(result)
        })
        .await
        .map_err(|error| storage("skill-management-bulk-apply", error))?
    }

    pub(crate) async fn preview(
        self,
        request: SkillManagementRequest,
        scanned: Option<DiscoveredSkill>,
    ) -> Result<SkillManagementPreview> {
        let guard = lock_ledger(&self.ledger_dir).await?;
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            let ledger = read_ledger(&self.ledger_dir)?;
            self.plan(&ledger, &request, scanned.as_ref())
                .map(|plan| plan.preview)
        })
        .await
        .map_err(|error| storage("skill-management-preview", error))?
    }

    pub(crate) async fn apply(
        self,
        request: SkillManagementRequest,
        scanned: Option<DiscoveredSkill>,
        expected: SkillManagementPreview,
        launch_guard: tokio::sync::OwnedRwLockWriteGuard<()>,
    ) -> Result<ManagedSkillInstall> {
        let guard = lock_ledger(&self.ledger_dir).await?;
        tokio::task::spawn_blocking(move || {
            let (_guard, _launch_guard) = (guard, launch_guard);
            let ledger = read_ledger(&self.ledger_dir)?;
            self.apply_plan(ledger, &request, scanned.as_ref(), &expected)
        })
        .await
        .map_err(|error| storage("skill-management-apply", error))?
    }

    fn apply_plan(
        &self,
        ledger: Ledger,
        request: &SkillManagementRequest,
        scanned: Option<&DiscoveredSkill>,
        expected: &SkillManagementPreview,
    ) -> Result<ManagedSkillInstall> {
        let plan = self.plan(&ledger, request, scanned)?;
        if &plan.preview != expected {
            return Err(AcpError::Conflict(
                "The skill or its installation paths changed. Preview again.".into(),
            ));
        }
        check_preview_conflicts(&plan.preview)?;
        self.publish(ledger, plan)
    }

    fn plan(
        &self,
        ledger: &Ledger,
        request: &SkillManagementRequest,
        scanned: Option<&DiscoveredSkill>,
    ) -> Result<ManagementPlan> {
        let root = resolved_directory(&self.root)?;
        let identity = SkillScope::Global.identity(&self.home);
        let find = |name: &str| {
            ledger
                .installs
                .iter()
                .position(|record| record.name == name && record.destination_identity == identity)
        };
        let (name, source_path, existing, digest, description) = match &request.target {
            SkillManagementTarget::Discovered { id } => {
                let skill = scanned.filter(|skill| &skill.id == id).ok_or_else(|| {
                    AcpError::NotFound(
                        "The scanned skill was not found. Refresh the skill list.".into(),
                    )
                })?;
                let source_path = adoption_source(skill, &root)?;
                // Check bounds before reading the manifest or walking the package paths.
                let digest = package_digest(&source_path)?;
                check_folder_paths(&source_path)?;
                let (name, description) = read_skill_identity(&source_path)?;
                if crate::skills::system::SYSTEM_SKILLS
                    .iter()
                    .any(|skill| skill.id == name)
                    || find(&name).is_some()
                {
                    return Err(AcpError::Conflict(format!(
                        "A managed or bundled skill already uses {name}."
                    )));
                }
                (name, Some(source_path), None, digest, description)
            }
            SkillManagementTarget::Managed { name } => {
                let idx = find(name)
                    .filter(|idx| {
                        matches!(
                            ledger.installs[*idx].source,
                            SkillInstallSource::Adopted { .. }
                        )
                    })
                    .ok_or_else(|| AcpError::NotFound("The managed skill was not found.".into()))?;
                let canonical_path = root.join(name);
                if ledger.installs[idx].canonical_path != canonical_path
                    || !matches!(inspect_path(&canonical_path), PathState::Present(meta) if meta.is_dir() && !meta.file_type().is_symlink())
                {
                    return Err(AcpError::Conflict(
                        "The managed skill directory is missing or has changed location.".into(),
                    ));
                }
                let digest = package_digest(&canonical_path)?;
                let (_, description) = read_skill_identity(&canonical_path)?;
                (name.clone(), None, Some(idx), digest, description)
            }
        };
        let canonical_path = root.join(&name);
        let previous = existing.map(|idx| &ledger.installs[idx]);
        let content_path = source_path.as_deref().unwrap_or(&canonical_path);
        let mut conflicts = Vec::new();
        if source_path.is_some() && !matches!(inspect_path(&canonical_path), PathState::Missing) {
            conflicts.push(format!("{} already exists.", canonical_path.display()));
        }

        let mut links: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
        if let Some(source) = &source_path {
            links.insert(source.clone(), Vec::new());
        }
        for destination in resolve_skill_provider_destinations(
            &self.home,
            true,
            &request.providers,
            &self.provider_roots,
        )? {
            let path = resolved_directory(&destination.root_path)?.join(&name);
            links
                .entry(path)
                .or_default()
                .push(destination.provider.to_owned());
        }
        let mut links: Vec<_> = links
            .into_iter()
            .map(|(path, providers)| {
                if path.starts_with(&root)
                    || source_path
                        .as_ref()
                        .is_some_and(|source| path != *source && path.starts_with(source))
                    || (source_path.as_ref() != Some(&path)
                        && !matches!(inspect_path(&path), PathState::Missing)
                        && !resolves_skill_link(&path, content_path))
                {
                    conflicts.push(format!(
                        "{} is occupied or cannot be used as a harness link.",
                        path.display()
                    ));
                }
                SkillManagementLink { path, providers }
            })
            .collect();
        // Existing aliases through the original folder resolve once this link is made.
        links.sort_by_key(|link| source_path.as_ref() != Some(&link.path));
        Ok(ManagementPlan {
            existing,
            identity,
            description,
            preview: SkillManagementPreview {
                name,
                source_path,
                canonical_path,
                links,
                conflicts,
                digest,
                revision: previous.map(|record| record.operation_id.clone()),
            },
        })
    }

    fn publish(&self, mut ledger: Ledger, plan: ManagementPlan) -> Result<ManagedSkillInstall> {
        let preview = &plan.preview;
        let mut journal = Journal {
            id: uuid::Uuid::new_v4().to_string(),
            name: preview.name.clone(),
            destination_identity: plan.identity.clone(),
            canonical_path: preview.canonical_path.clone(),
            started_at: chrono::Utc::now().timestamp_millis(),
            steps: Vec::new(),
        };
        let previous = plan.existing.map(|idx| &ledger.installs[idx]);
        let source = preview
            .source_path
            .as_ref()
            .map(|path| SkillInstallSource::Adopted {
                former_path: path.clone(),
            })
            .or_else(|| previous.map(|record| record.source.clone()))
            .expect("a management plan carries the adoption source");
        let mut placements = previous
            .map(|record| record.placements.clone())
            .unwrap_or_default();
        let directory = self.ledger_dir.join(JOURNAL_DIR);
        std::fs::create_dir_all(&directory)
            .map_err(|error| storage("skill-install-journal", error))?;
        write_journal(&self.ledger_dir, &journal)?;
        let result = (|| {
            if let Some(source) = &preview.source_path {
                self.transfer(source, preview, &mut journal)?;
            }
            for link in &preview.links {
                let parent = link.path.parent().expect("skill link has a parent");
                if !links_to(&link.path, &preview.canonical_path) {
                    std::fs::create_dir_all(parent)
                        .map_err(|error| storage("skill-management-link", error))?;
                    if resolves_skill_link(&link.path, &preview.canonical_path) {
                        self.back_up(&link.path, &mut journal)?;
                    }
                    step(
                        &self.ledger_dir,
                        &mut journal,
                        JournalStep::Placed {
                            path: link.path.clone(),
                            mode: PlacementMode::Symlink,
                            digest: None,
                        },
                    )?;
                    make_symlink(&preview.canonical_path, &link.path, true)
                        .map_err(|error| storage("skill-management-link", error))?;
                }
                for provider in link.providers.iter().map(String::as_str).chain(
                    (preview.source_path.as_ref() == Some(&link.path) && link.providers.is_empty())
                        .then_some("shared"),
                ) {
                    if !placements
                        .iter()
                        .any(|old| old.provider == provider && old.skill_path == link.path)
                    {
                        placements.push(RecordedPlacement {
                            provider: provider.into(),
                            root_path: parent.into(),
                            skill_path: link.path.clone(),
                            mode: PlacementMode::Symlink,
                            digest: None,
                        });
                    }
                }
            }
            let record = ManagedSkillInstall {
                name: preview.name.clone(),
                scope: SkillScope::Global,
                destination_identity: plan.identity,
                canonical_path: preview.canonical_path.clone(),
                placements,
                digest: preview.digest.clone(),
                description: plan.description,
                source,
                installed_at: now_rfc3339(),
                operation_id: journal.id.clone(),
            };
            if let Some(index) = plan.existing {
                ledger.installs[index] = record.clone();
            } else {
                ledger.installs.push(record.clone());
            }
            write_ledger(&self.ledger_dir, &ledger)?;
            Ok(record)
        })();
        if result.is_ok() {
            finalize_steps(&journal);
            crate::skills::discovery::clear_skill_scan_cache();
        } else {
            undo_steps(&journal.steps, &journal.canonical_path);
        }
        let _ = std::fs::remove_file(journal_file(&self.ledger_dir, &journal.id));
        result
    }

    fn transfer(
        &self,
        source: &Path,
        preview: &SkillManagementPreview,
        journal: &mut Journal,
    ) -> Result<()> {
        let root = preview.canonical_path.parent().expect("skill has a root");
        std::fs::create_dir_all(root).map_err(|error| storage("skill-management-stage", error))?;
        let staged = root.join(stage_name(&preview.name));
        step(
            &self.ledger_dir,
            journal,
            JournalStep::Staged {
                path: staged.clone(),
            },
        )?;
        let copied = copy_tree(source, &staged, &SKILL_TREE_LIMITS)
            .map_err(|error| storage("skill-management-stage", format!("{error:?}")))?;
        let backup = self.back_up(source, journal)?;
        if copied.digest != preview.digest
            || !tree_is(&backup, Some(&preview.digest))
            || !matches!(inspect_path(&preview.canonical_path), PathState::Missing)
        {
            return Err(AcpError::Conflict(
                "The source or destination changed while taking over the skill.".into(),
            ));
        }
        step(
            &self.ledger_dir,
            journal,
            JournalStep::Placed {
                path: preview.canonical_path.clone(),
                mode: PlacementMode::Canonical,
                digest: Some(preview.digest.clone()),
            },
        )?;
        std::fs::rename(staged, &preview.canonical_path)
            .map_err(|error| storage("skill-management-publish", error))?;
        Ok(())
    }

    fn back_up(&self, path: &Path, journal: &mut Journal) -> Result<PathBuf> {
        let backup = path.with_file_name(format!(
            ".autonomics-skill-adoption-{}",
            uuid::Uuid::new_v4()
        ));
        step(
            &self.ledger_dir,
            journal,
            JournalStep::AdoptedSource {
                from: path.into(),
                backup: backup.clone(),
            },
        )?;
        std::fs::rename(path, &backup).map_err(|error| storage("skill-management-move", error))?;
        Ok(backup)
    }
}

fn check_preview_conflicts(preview: &SkillManagementPreview) -> Result<()> {
    if !preview.conflicts.is_empty() {
        return Err(AcpError::Conflict(preview.conflicts.join("\n")));
    }
    Ok(())
}

fn adoption_request(id: &str) -> SkillManagementRequest {
    SkillManagementRequest {
        target: SkillManagementTarget::Discovered { id: id.into() },
        providers: Vec::new(),
    }
}

fn bulk_candidates(ledger: &Ledger, scanned: Vec<DiscoveredSkill>) -> Vec<DiscoveredSkill> {
    let managed: BTreeSet<&Path> = ledger
        .installs
        .iter()
        .flat_map(|record| {
            std::iter::once(record.canonical_path.as_path()).chain(
                record
                    .placements
                    .iter()
                    .map(|placement| placement.skill_path.as_path()),
            )
        })
        .collect();
    scanned
        .into_iter()
        .filter(|skill| {
            skill.scope == DiscoveryScope::Global && skill.source_kind == SkillSourceKind::Home
        })
        .filter(|skill| {
            !managed.contains(skill.directory_path.as_path())
                && !skill
                    .canonical_directory_path
                    .as_deref()
                    .is_some_and(|path| managed.contains(path))
        })
        .collect()
}

fn duplicate_names(skills: &[DiscoveredSkill]) -> BTreeSet<&str> {
    let mut seen = BTreeSet::new();
    skills
        .iter()
        .map(|skill| skill.name.as_str())
        .filter(|name| !seen.insert(*name))
        .collect()
}

struct ManagementPlan {
    preview: SkillManagementPreview,
    existing: Option<usize>,
    identity: String,
    description: Option<String>,
}

fn resolved_directory(path: &Path) -> Result<PathBuf> {
    match std::fs::canonicalize(path) {
        Ok(resolved) if resolved.is_dir() => Ok(resolved),
        Err(error)
            if path.is_absolute()
                && super::super::fsutil::is_definitive_absence(&error)
                && matches!(inspect_path(path), PathState::Missing) =>
        {
            let parent = path
                .parent()
                .ok_or_else(|| storage("skill-management-directory", &error))?;
            let name = path
                .file_name()
                .ok_or_else(|| storage("skill-management-directory", &error))?;
            Ok(resolved_directory(parent)?.join(name))
        }
        _ => Err(AcpError::Conflict(format!(
            "{} is not an accessible directory.",
            path.display()
        ))),
    }
}

fn resolves_skill_link(link: &Path, destination: &Path) -> bool {
    matches!(inspect_path(link), PathState::Present(meta) if meta.file_type().is_symlink())
        && std::fs::canonicalize(link).is_ok_and(|target| target == destination)
}

fn adoption_source(skill: &DiscoveredSkill, managed_root: &Path) -> Result<PathBuf> {
    if skill.scope != DiscoveryScope::Global || skill.source_kind != SkillSourceKind::Home {
        return Err(invalid(
            "skill-management-source",
            "Select a skill from a user-wide skill directory.",
        ));
    }
    let source = resolved_directory(&skill.directory_path)?;
    if stable_path_id(&source.join("SKILL.md")) != skill.id {
        return Err(AcpError::Conflict(
            "The scanned skill now points at a different file. Refresh the skill list.".into(),
        ));
    }
    let in_user_root = skill.root_paths.iter().any(|root| {
        resolved_directory(root).is_ok_and(|root| {
            source.strip_prefix(root).is_ok_and(|relative| {
                !relative.as_os_str().is_empty()
                    && !relative
                        .components()
                        .any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
            })
        })
    });
    if !in_user_root || source.starts_with(managed_root) || managed_root.starts_with(&source) {
        return Err(AcpError::Conflict("The skill does not have an independent source directory under a scanned user skill root.".into()));
    }
    Ok(source)
}

fn package_digest(path: &Path) -> Result<String> {
    digest_tree(path, false, &SKILL_TREE_LIMITS)
        .map(|tree| tree.digest)
        .map_err(|error| {
            invalid(
                "skill-management-package",
                format!("{}: {error:?}", path.display()),
            )
        })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_link_failure_restores_the_original_folder() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let source = root.join("provider/skills/notes");
        let canonical = root.join(".autonomics/skills/notes");
        let occupied = root.join("z-provider/skills/notes");
        let manager = SkillManagement {
            home: root.clone(),
            root: root.join(".autonomics/skills"),
            ledger_dir: root.join("ledger"),
            provider_roots: BTreeMap::new(),
        };
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("SKILL.md"), "---\nname: notes\n---\nkeep me").unwrap();
        std::fs::create_dir_all(&occupied).unwrap();
        let digest = package_digest(&source).unwrap();
        let plan = ManagementPlan {
            existing: None,
            identity: SkillScope::Global.identity(&root),
            description: None,
            preview: SkillManagementPreview {
                name: "notes".into(),
                source_path: Some(source.clone()),
                canonical_path: canonical.clone(),
                links: vec![
                    SkillManagementLink {
                        path: source.clone(),
                        providers: Vec::new(),
                    },
                    SkillManagementLink {
                        path: occupied.clone(),
                        providers: vec!["codex".into()],
                    },
                ],
                conflicts: Vec::new(),
                revision: None,
                digest: digest.clone(),
            },
        };
        assert!(
            manager
                .publish(read_ledger(&manager.ledger_dir).unwrap(), plan)
                .is_err()
        );
        assert!(tree_is(&source, Some(&digest)));
        assert!(!std::fs::symlink_metadata(&source).unwrap().is_symlink());
        assert!(occupied.is_dir());
        assert!(!canonical.exists());
        assert!(
            read_ledger(&manager.ledger_dir)
                .unwrap()
                .installs
                .is_empty()
        );
    }
}

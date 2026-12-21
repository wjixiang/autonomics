use super::*;

#[derive(Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct RestoreRequest {
    pub workspace_id: String,
    pub lock: SkillLock,
    pub providers: Vec<String>,
    pub bundle_id: Option<String>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct CheckResult {
    pub name: String,
    pub status: String,
    pub paths: Vec<String>,
    pub warning: Option<String>,
}

#[derive(PartialEq, Eq)]
struct Intent {
    canonical_path: PathBuf,
    old: Option<ManagedSkillInstall>,
    baseline: Option<LockedSkill>,
    before: BTreeMap<PathBuf, Entry>,
    placements: Vec<RecordedPlacement>,
    warning: Option<String>,
    status: &'static str,
}

pub(in crate::skills::install::library) struct Prepared {
    project: Project,
    skill: LockedSkill,
    providers: Vec<String>,
    expected: Intent,
    operation_id: String,
    staged: tempfile::TempDir,
}

impl Project {
    fn inspect(
        &self,
        ctx: &SkillManagement,
        ledger: &Ledger,
        skill: &LockedSkill,
        providers: &[String],
    ) -> Result<Intent> {
        self.ensure_root()?;
        let scope = SkillScope::Workspace {
            cwd: self.root.clone(),
        };
        let identity = scope.identity(&ctx.home);
        let name = &skill.name;
        ensure_recovered(&ctx.ledger_dir, name, &identity)?;
        let old = ledger
            .installs
            .iter()
            .find(|r| r.destination_identity == identity && !r.scope.is_global() && &r.name == name)
            .cloned();
        let baseline = old
            .as_ref()
            .and_then(|r| ledger.project_locks.get(&r.operation_id))
            .cloned();
        let canonical_path = canonical_skills_root(&self.root).join(name);
        let mut placements = Vec::new();
        if providers.is_empty() {
            return Err(invalid(
                "skill-project-target",
                "Choose at least one provider.",
            ));
        }
        for dst in
            resolve_skill_provider_destinations(&self.root, false, providers, &BTreeMap::new())?
        {
            placements.push(RecordedPlacement {
                provider: dst.provider.to_owned(),
                skill_path: dst.root_path.join(name),
                root_path: dst.root_path,
                mode: if dst.reads_canonical_root {
                    PlacementMode::Canonical
                } else {
                    PlacementMode::Copy
                },
                digest: Some(skill.digest.clone()),
            });
        }
        let desired: BTreeSet<_> = placements
            .iter()
            .map(|p| &p.skill_path)
            .chain([&canonical_path])
            .collect();
        let owned: BTreeSet<_> = old
            .iter()
            .flat_map(|r| {
                r.placements
                    .iter()
                    .map(|p| &p.skill_path)
                    .chain([&r.canonical_path])
            })
            .collect();
        let mut before = BTreeMap::new();
        let mut problem = None;
        for &path in desired.union(&owned) {
            let parent = path.parent().ok_or_else(stale)?;
            if !path.starts_with(&self.root)
                || path.file_name() != Some(name.as_ref())
                || resolved_directory(parent)? != parent
                || self.protected_path(parent)
            {
                return Err(AcpError::Conflict(format!(
                    "Unsafe project skill path: {}",
                    path.display()
                )));
            }
            let entry = plan::inspect(path)?;
            if entry != Entry::Absent {
                if !owned.contains(path) || baseline.is_none() {
                    problem = Some((
                        "blocked",
                        format!(
                            "This path is not owned by the project lock: {}",
                            path.display()
                        ),
                    ));
                } else if !baseline.as_ref().is_some_and(|s| s.matches(&entry)) {
                    problem = Some((
                        "modified",
                        format!(
                            "Preserve local changes before restoring: {}",
                            path.display()
                        ),
                    ));
                }
            }
            before.insert(path.clone(), entry);
        }
        let (status, warning) = if let Some((status, message)) = problem {
            (status, Some(message))
        } else {
            let status = if desired.iter().any(|path| before[*path] == Entry::Absent) {
                "missing"
            } else if baseline.as_ref() != Some(skill)
                || old.as_ref().is_none_or(|r| r.placements != placements)
            {
                "different"
            } else {
                "ready"
            };
            let warning = installed(ledger, name)
                .map(|_| format!("{name}: the project skill may shadow a global installation."));
            (status, warning)
        };
        Ok(Intent {
            canonical_path,
            old,
            baseline,
            before,
            placements,
            warning,
            status,
        })
    }
}

impl Intent {
    fn paths(&self, skill: &LockedSkill) -> Vec<PathChange> {
        self.before
            .iter()
            .map(|(path, entry)| {
                let destinations: Vec<_> = self
                    .placements
                    .iter()
                    .filter(|p| &p.skill_path == path)
                    .collect();
                let action = match destinations.first() {
                    None if path != &self.canonical_path => "remove",
                    _ if skill.matches(entry) => "keep",
                    Some(p) if p.mode == PlacementMode::Copy => "copy",
                    _ if entry == &Entry::Absent => "install",
                    _ => "update",
                };
                PathChange {
                    path: path.clone(),
                    action: action.into(),
                    providers: destinations
                        .into_iter()
                        .map(|p| p.provider.clone())
                        .collect(),
                    harness_ids: vec![],
                }
            })
            .collect()
    }
}

impl SkillManagement {
    pub(crate) fn check_project(
        &self,
        project: Project,
        request: RestoreRequest,
    ) -> Result<Vec<CheckResult>> {
        request.lock.validate()?;
        let ledger = read_ledger(&self.ledger_dir)?;
        Ok(request
            .lock
            .skills
            .iter()
            .map(|skill| {
                let name = skill.name.clone();
                match project.inspect(self, &ledger, skill, &request.providers) {
                    Ok(intent) => CheckResult {
                        name,
                        status: intent.status.into(),
                        paths: intent
                            .before
                            .keys()
                            .map(|p| p.display().to_string())
                            .collect(),
                        warning: intent.warning,
                    },
                    Err(e) => CheckResult {
                        name,
                        status: "blocked".into(),
                        paths: vec![],
                        warning: Some(e.to_string()),
                    },
                }
            })
            .collect())
    }

    async fn prepare_project_skill(
        self,
        ledger: Arc<Ledger>,
        project: Project,
        providers: Vec<String>,
        skill: LockedSkill,
        bundle: Option<Arc<bundle::Bundle>>,
        preview: &mut Preview,
    ) -> Result<Prepared> {
        // Keep directory walks, hashing, and copies off the async workers.
        let (prepared, local) = tokio::task::spawn_blocking(move || {
            let intent = project.inspect(&self, &ledger, &skill, &providers)?;
            let staged = tempfile::tempdir().map_err(|e| storage("skill-project-stage", e))?;
            let mut local = false;
            if !matches!(intent.status, "modified" | "blocked") {
                let source = if let Some(bundle) = &bundle {
                    Some(bundle.root.path().join(&skill.name))
                } else {
                    intent
                        .before
                        .iter()
                        .find(|(_, entry)| skill.matches(entry))
                        .map(|(path, _)| path.clone())
                        .or_else(|| skill.local_source(&self, &ledger))
                };
                if let Some(path) = source {
                    copy_tree(&path, &staged.path().join(&skill.name), &SKILL_TREE_LIMITS)
                        .map_err(|e| storage("skill-project-copy", e))?;
                    local = true;
                }
            }
            Ok::<_, AcpError>((
                Prepared {
                    project,
                    providers,
                    skill,
                    expected: intent,
                    operation_id: uuid::Uuid::new_v4().to_string(),
                    staged,
                },
                local,
            ))
        })
        .await
        .map_err(|e| storage("skill-project-stage", e))??;
        preview.paths = prepared.expected.paths(&prepared.skill);
        if matches!(prepared.expected.status, "modified" | "blocked") {
            return Err(AcpError::Conflict(
                prepared.expected.warning.unwrap_or_default(),
            ));
        }
        preview.warnings.extend(prepared.expected.warning.clone());
        let dir = prepared.staged.path().join(&prepared.skill.name);
        if !local {
            let candidate = prepared.skill.candidate().ok_or_else(|| {
                invalid(
                    "skill-project-unavailable",
                    format!(
                        "{}: import an offline bundle with the locked content.",
                        prepared.skill.name
                    ),
                )
            })?;
            sources::fetch(&candidate, &dir).await?;
        }
        let (prepared, diff, manifest) = tokio::task::spawn_blocking(move || {
            prepared.skill.verify(&dir)?;
            let old = prepared
                .expected
                .old
                .as_ref()
                .map(|r| r.canonical_path.as_path())
                .filter(|p| p.is_dir());
            let diff = plan::diff_files(old, &dir)?;
            let manifest = read_skill_manifest(&dir)?.chars().take(8192).collect();
            Ok::<_, AcpError>((prepared, diff, manifest))
        })
        .await
        .map_err(|e| storage("skill-project-verify", e))??;
        preview.diff = diff;
        preview.manifest = Some(manifest);
        Ok(prepared)
    }

    pub(crate) async fn preview_project(
        &self,
        plans: &SkillPlans,
        project: Project,
        request: RestoreRequest,
    ) -> Result<PreviewResult> {
        request.lock.validate()?;
        let bundle = request
            .bundle_id
            .as_deref()
            .map(|id| plans.bundles.get(id, &request.lock))
            .transpose()?;
        let ledger = Arc::new(read_ledger(&self.ledger_dir)?);
        let mut plan = Plan {
            id: uuid::Uuid::new_v4().to_string(),
            created: Instant::now(),
            workspace: Some(project.clone()),
            items: BTreeMap::new(),
        };
        let mut previews = Vec::new();
        let providers = request.providers;
        let readers: Vec<String> = crate::skills::providers::skill_providers()
            .iter()
            .filter(|p| p.workspace_segments.is_none() || providers.iter().any(|id| id == p.id))
            .map(|p| p.id.into())
            .collect();
        let mut tasks = stream::iter(request.lock.skills)
            .map(|skill| {
                let mut preview = Preview {
                    name: skill.name.clone(),
                    action: Action::Install,
                    version: skill.version.clone(),
                    commit: skill.github.as_ref().map(|g| g.commit.clone()),
                    paths: vec![],
                    visible_to: readers.clone(),
                    warnings: vec![],
                    diff: vec![],
                    manifest: None,
                    conflicts: vec![],
                };
                let (ledger, project, providers, bundle) = (
                    ledger.clone(),
                    project.clone(),
                    providers.clone(),
                    bundle.clone(),
                );
                async move {
                    let result = self
                        .clone()
                        .prepare_project_skill(
                            ledger,
                            project,
                            providers,
                            skill,
                            bundle,
                            &mut preview,
                        )
                        .await;
                    (preview, result)
                }
            })
            .buffered(4);
        while let Some((mut preview, result)) = tasks.next().await {
            match result {
                Ok(item) => {
                    plan.items
                        .insert(item.skill.name.clone(), Planned::Project(Box::new(item)));
                }
                Err(e) => preview.conflicts.push(e.to_string()),
            }
            previews.push(preview);
        }
        plans.remember(plan, previews)
    }
}

pub(in crate::skills::install::library) fn apply(
    ctx: &SkillManagement,
    item: &Prepared,
) -> Result<&'static str> {
    let dir = &ctx.ledger_dir;
    let mut ledger = read_ledger(dir)?;
    let skill = &item.skill;
    if ledger.receipts.get(&item.operation_id) == Some(&skill.name) {
        return Ok("unchanged");
    }
    let intent = item.project.inspect(ctx, &ledger, skill, &item.providers)?;
    if intent != item.expected {
        return Err(stale());
    }
    if intent.status == "ready" {
        return Ok("unchanged");
    }
    let source = item.staged.path().join(&skill.name);
    skill.verify(&source)?;
    let scope = SkillScope::Workspace {
        cwd: item.project.root.clone(),
    };
    let mut journal = Journal {
        id: item.operation_id.clone(),
        name: skill.name.clone(),
        destination_identity: scope.identity(&ctx.home),
        canonical_path: canonical_skills_root(&item.project.root).join(&skill.name),
        started_at: chrono::Utc::now().timestamp_millis(),
        steps: vec![],
    };
    write_journal(dir, &journal)?;
    let result =
        (|| {
            for change in intent.paths(skill) {
                let path = &change.path;
                if change.action == "keep" {
                    continue;
                }
                if intent.before[path] != Entry::Absent {
                    let moved = ctx.back_up(path, &mut journal)?;
                    if plan::inspect(&moved)? != intent.before[path] {
                        return Err(stale());
                    }
                }
                if change.action != "remove" {
                    let mode = if change.action == "copy" {
                        PlacementMode::Copy
                    } else {
                        PlacementMode::Canonical
                    };
                    place_tree(dir, &mut journal, &source, path, &skill.digest, mode)?;
                }
            }
            skill.verify(&intent.canonical_path)?;
            for p in &intent.placements {
                if p.mode == PlacementMode::Copy {
                    skill.verify(&p.skill_path)?;
                }
            }
            if let Some(old) = intent.old {
                ledger.project_locks.remove(&old.operation_id);
                ledger.installs.retain(|row| row != &old);
            }
            let source = skill.candidate().map(|c| c.source).unwrap_or_else(|| {
                SkillInstallSource::LocalDir {
                    path: journal.canonical_path.clone(),
                }
            });
            ledger.installs.push(ManagedSkillInstall {
                name: skill.name.clone(),
                scope,
                destination_identity: journal.destination_identity.clone(),
                canonical_path: journal.canonical_path.clone(),
                placements: intent.placements,
                digest: skill.digest.clone(),
                description: read_skill_identity(&journal.canonical_path)?.1,
                source,
                installed_at: now_rfc3339(),
                operation_id: journal.id.clone(),
            });
            ledger
                .project_locks
                .insert(journal.id.clone(), skill.clone());
            ledger
                .receipts
                .insert(journal.id.clone(), skill.name.clone());
            write_ledger(dir, &ledger)
        })();
    finish_journal(dir, &journal, result.is_ok());
    result.map(|_| "applied")
}

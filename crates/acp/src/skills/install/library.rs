//! The global skill library. Resolving and staging use no install lock. A short-lived
//! plan owns its staged directories and is revalidated under the writer lock.
use super::managed::{SkillManagement, resolved_directory};
use super::sources::SkillCandidate;
use super::*;
use futures::{StreamExt, stream};
use std::collections::{BTreeSet, VecDeque};
use std::time::Instant;

mod plan;
mod publish;
pub(super) use publish::place_tree;

const MAX_BATCH: usize = 256;
const PLAN_LIFETIME: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct Snapshot {
    id: String,
    source: SkillInstallSource,
    commit: Option<String>,
    tree: Option<String>,
    version: Option<String>,
    digest: String,
    executable: Vec<String>,
}

impl Snapshot {
    fn path(&self, ctx: &SkillManagement) -> PathBuf {
        ctx.ledger_dir.join("versions").join(&self.id)
    }

    fn label(&self) -> String {
        self.version.clone().unwrap_or_else(|| {
            self.commit
                .as_ref()
                .unwrap_or(&self.digest)
                .chars()
                .take(10)
                .collect()
        })
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct LibraryState {
    id: String,
    current: Option<Snapshot>,
    previous: Option<Snapshot>,
    pinned: bool,
    muted: bool,
    copies: bool,
    #[serde(default)]
    provider_targets: Option<Vec<String>>,
    #[serde(default)]
    harnesses: BTreeMap<String, HarnessTarget>,
}

impl LibraryState {
    pub(super) fn has_targets(&self) -> bool {
        self.provider_targets.is_some()
    }
}

/// Only retain the provider and resolved directory, never a harness environment.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct HarnessTarget {
    provider: String,
    root: PathBuf,
}

#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct InventoryItem {
    #[serde(flatten)]
    pub install: ManagedSkillInstall,
    pub providers: Vec<String>,
    pub provider_targets: Vec<String>,
    pub harness_ids: Vec<String>,
    pub visible_to: Vec<String>,
    pub version: Option<String>,
    pub commit: Option<String>,
    pub previous: Option<String>,
    pub pinned: bool,
    pub copies: bool,
    pub issues: Vec<String>,
    pub recommended: bool,
    pub managed_layout: bool,
    pub installation_id: String,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub details: Option<SkillDetails>,
}

#[derive(Serialize, Default)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SkillDetails {
    pub manifest: Option<String>,
    pub files: Vec<String>,
    pub local_diff: Vec<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub enum ResolveRequest {
    Browse { source: SkillInstallSource },
    Check { names: Vec<String> },
}

#[derive(Serialize)]
#[serde(untagged)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum ResolveResult {
    Candidates(Vec<SkillCandidate>),
    Updates(Vec<Update>),
}

#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct Update {
    pub name: String,
    pub candidate: Option<SkillCandidate>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum Action {
    Install,
    Targets,
    Update,
    Rollback,
    Repair,
    Uninstall,
    Return,
    Preferences,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct Change {
    pub name: String,
    pub action: Action,
    pub revision: Option<String>,
    pub candidate: Option<SkillCandidate>,
    pub providers: Option<Vec<String>>,
    pub harness_ids: Option<Vec<String>>,
    pub copies: Option<bool>,
    pub pinned: Option<bool>,
    pub recommended: Option<bool>,
    #[serde(default)]
    pub backup: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct PathChange {
    #[cfg_attr(feature = "schema", schema(value_type = String))]
    pub path: PathBuf,
    pub action: String,
    pub providers: Vec<String>,
    pub harness_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct Preview {
    pub name: String,
    pub action: Action,
    pub version: Option<String>,
    pub commit: Option<String>,
    pub paths: Vec<PathChange>,
    pub visible_to: Vec<String>,
    pub diff: Vec<String>,
    pub manifest: Option<String>,
    pub conflicts: Vec<String>,
}

#[derive(Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct PreviewRequest {
    pub items: Vec<Change>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct PreviewResult {
    pub plan_id: String,
    pub items: Vec<Preview>,
}

#[derive(Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct ApplyRequest {
    pub plan_id: String,
    pub names: Vec<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ApplyResult {
    pub items: Vec<ItemResult>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ItemResult {
    pub name: String,
    pub status: String,
    pub error: Option<String>,
}

struct Plan {
    id: String,
    created: Instant,
    items: BTreeMap<String, Prepared>,
}

struct Prepared {
    operation_id: String,
    change: Change,
    staged: Option<tempfile::TempDir>,
    expected: plan::Intent,
}

#[derive(Default)]
pub(crate) struct SkillPlans(Arc<Mutex<VecDeque<Arc<Plan>>>>);

fn validate_count(count: usize) -> Result<()> {
    if (1..=MAX_BATCH).contains(&count) {
        return Ok(());
    }
    Err(invalid(
        "skill-batch",
        format!("Select between 1 and {MAX_BATCH} skills."),
    ))
}

fn stale() -> AcpError {
    AcpError::Conflict("The installation or target paths changed. Preview again.".into())
}

fn providers(ctx: &SkillManagement, record: &ManagedSkillInstall) -> Vec<String> {
    let mut ids: BTreeSet<_> = record
        .placements
        .iter()
        .filter(|placement| placement.provider != "shared")
        .map(|placement| placement.provider.clone())
        .collect();
    for placement in record.placements.iter().filter(|p| p.provider == "shared") {
        if let Some(provider) = crate::skills::skill_providers().iter().find(|provider| {
            let root = ctx
                .provider_roots
                .get(provider.id)
                .cloned()
                .unwrap_or_else(|| provider.default_global_root(&ctx.home));
            root == placement.root_path
        }) {
            ids.insert(provider.id.to_owned());
        }
    }
    ids.into_iter().collect()
}

fn is_adopted(record: &ManagedSkillInstall) -> bool {
    matches!(record.source, SkillInstallSource::Adopted { .. })
}

fn installed<'a>(ledger: &'a Ledger, name: &str) -> Option<&'a ManagedSkillInstall> {
    ledger
        .installs
        .iter()
        .find(|row| row.scope.is_global() && row.name == name)
}

fn state_for(ledger: &Ledger, record: &ManagedSkillInstall) -> LibraryState {
    ledger
        .library
        .get(&record.name)
        .cloned()
        .unwrap_or_else(|| LibraryState {
            id: record.operation_id.clone(),
            copies: record
                .placements
                .iter()
                .any(|p| p.mode == PlacementMode::Copy),
            ..Default::default()
        })
}

/// Restrict automatic suggestions even when other agents read the same shared root.
pub(crate) fn excluded_names(
    ledger_dir: &Path,
    preset: &str,
    harness_id: &str,
) -> Result<BTreeSet<String>> {
    let ledger = read_ledger(ledger_dir)?;
    let mut excluded = BTreeSet::new();
    for (name, state) in &ledger.library {
        if state.muted
            || state.provider_targets.as_ref().is_some_and(|providers| {
                !providers.iter().any(|id| id == preset)
                    && state
                        .harnesses
                        .get(harness_id)
                        .is_none_or(|target| target.provider != preset)
            })
        {
            excluded.insert(name.to_lowercase());
        }
    }
    Ok(excluded)
}

/// A repository can advance without changing the selected package. A Git
/// tree ID covers directory contents and modes; local digests need both.
fn same_version(current: Option<&Snapshot>, digest: &str, next: &SkillCandidate) -> bool {
    if next.commit.is_some() {
        current.is_some_and(|old| {
            old.commit == next.commit || (old.tree.is_some() && old.tree == next.tree)
        })
    } else {
        next.tree.as_deref() == Some(digest)
            && current.is_none_or(|s| next.executable.as_ref() == Some(&s.executable))
    }
}

impl SkillManagement {
    pub(crate) fn set_harnesses(
        &mut self,
        harnesses: Vec<crate::types::HarnessConfig>,
        env: &BTreeMap<String, String>,
    ) {
        use crate::skills::providers::{provider_for, resolve_environment_skill_provider_roots};
        for harness in harnesses.into_iter().filter(|h| h.enabled) {
            let Some(provider) = harness.preset.as_deref().and_then(provider_for) else {
                continue;
            };
            let home = harness
                .env
                .get("HOME")
                .or_else(|| harness.env.get("USERPROFILE"))
                .map(PathBuf::from)
                .unwrap_or_else(|| self.home.clone());
            if !home.is_absolute() {
                continue;
            }
            let mut settings = BTreeMap::new();
            if let Some(key) = provider.home_env
                && let Some(value) = harness.env.get(key).or_else(|| {
                    env.get(key)
                        .filter(|_| !harness.env_remove.iter().any(|removed| removed == key))
                })
            {
                settings.insert(key.to_owned(), value.clone());
            }
            let root = resolve_environment_skill_provider_roots(&home, &settings)
                .remove(provider.id)
                .unwrap_or_else(|| provider.default_global_root(&home));
            self.harnesses.insert(
                harness.id,
                HarnessTarget {
                    provider: provider.id.to_owned(),
                    root,
                },
            );
        }
    }

    pub(crate) fn inventory(&self, name: Option<&str>) -> Result<Vec<InventoryItem>> {
        let ledger = read_ledger(&self.ledger_dir)?;
        let mut rows = Vec::new();
        for record in ledger
            .installs
            .iter()
            .filter(|r| r.scope.is_global() && name.is_none_or(|n| n == r.name))
        {
            let state = state_for(&ledger, record);
            let current = state.current.as_ref();
            let version = match &record.source {
                SkillInstallSource::System { version, .. } => Some(version.clone()),
                _ => current.and_then(|v| v.version.clone()),
            };
            let mut issues = plan::issues(self, record, current);
            if state
                .previous
                .as_ref()
                .is_some_and(|s| s.verify(self).is_err())
            {
                issues.push("The rollback snapshot is missing or modified.".into());
            }
            if let Err(error) =
                ensure_recovered(&self.ledger_dir, &record.name, &record.destination_identity)
            {
                issues.push(error.to_string());
            }
            rows.push(InventoryItem {
                install: record.clone(),
                details: name.map(|_| plan::details(self, record, current)),
                version,
                commit: current.and_then(|v| v.commit.clone()),
                previous: state.previous.as_ref().map(Snapshot::label),
                providers: providers(self, record),
                provider_targets: state
                    .provider_targets
                    .unwrap_or_else(|| providers(self, record)),
                harness_ids: state.harnesses.keys().cloned().collect(),
                visible_to: plan::readers(&record.placements, self),
                issues,
                managed_layout: current.is_some() || is_adopted(record),
                pinned: state.pinned,
                recommended: !state.muted,
                copies: state.copies,
                installation_id: state.id,
            });
        }
        Ok(rows)
    }

    pub(crate) async fn resolve(&self, request: ResolveRequest) -> Result<ResolveResult> {
        let names = match request {
            ResolveRequest::Browse { source } => {
                return sources::resolve(source)
                    .await
                    .map(ResolveResult::Candidates);
            }
            ResolveRequest::Check { names } => names,
        };
        validate_count(names.len())?;
        let ledger = read_ledger(&self.ledger_dir)?;
        let mut checks = Vec::new();
        let mut results = Vec::new();
        for name in names {
            let record =
                installed(&ledger, &name).ok_or_else(|| AcpError::NotFound(name.clone()))?;
            let state = state_for(&ledger, record);
            if is_adopted(record)
                || matches!(record.source, SkillInstallSource::System { .. })
                || state.pinned
            {
                results.push(Update {
                    name,
                    candidate: None,
                    error: None,
                });
            } else {
                checks.push((record, state.current));
            }
        }
        let sources = checks
            .iter()
            .map(|(record, _)| record.source.clone())
            .collect();
        for ((record, current), result) in checks
            .into_iter()
            .zip(sources::resolve_updates(sources).await)
        {
            let mut update = Update {
                name: record.name.clone(),
                candidate: None,
                error: None,
            };
            match result {
                Err(error) => update.error = Some(error.to_string()),
                Ok(next) if next.error.is_some() => update.error = next.error,
                Ok(next) if next.name != record.name => {
                    update.error = Some(format!(
                        "The source now declares {}. Review its new name.",
                        next.name
                    ));
                }
                Ok(next) if !same_version(current.as_ref(), &record.digest, &next) => {
                    update.candidate = Some(next);
                }
                Ok(_) => {}
            }
            results.push(update);
        }
        Ok(ResolveResult::Updates(results))
    }

    async fn prepare(&self, change: Change, ledger: Arc<Ledger>) -> Result<Prepared> {
        let operation_id = uuid::Uuid::new_v4().to_string();
        let record = installed(&ledger, &change.name);
        plan::validate(&change, record, &ledger)?;
        let repair = if change.action == Action::Repair {
            let ctx = self.clone();
            let row = record.cloned().ok_or_else(stale)?;
            let baseline = ledger
                .library
                .get(&change.name)
                .and_then(|s| s.current.clone());
            tokio::task::spawn_blocking(move || {
                baseline.and_then(|snapshot| plan::repair_source(&ctx, &row, snapshot))
            })
            .await
            .map_err(|e| storage("skill-repair", e))?
        } else {
            None
        };
        let staged = if let Some(candidate) = change.candidate.as_ref().or(repair.as_ref()) {
            let temp = tempfile::Builder::new()
                .prefix("are-skill-")
                .tempdir()
                .map_err(|e| storage("skill-stage", e))?;
            sources::fetch(candidate, &temp.path().join(&change.name)).await?;
            Some(temp)
        } else {
            None
        };
        let ctx = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut expected = plan::build(&ctx, &ledger, &change, staged.as_ref(), &operation_id)?;
            if matches!(
                change.action,
                Action::Update | Action::Install | Action::Rollback | Action::Repair
            ) && let Some(new) = expected.source_dir.as_deref()
            {
                let old = installed(&ledger, &change.name)
                    .map(|r| r.canonical_path.as_path())
                    .filter(|path| {
                        matches!(expected.before.get(*path), Some(plan::Entry::Tree { .. }))
                    });
                expected.preview.diff = plan::diff_files(old, new)?;
                for path in expected.backups.keys().filter(|p| Some(p.as_path()) != old) {
                    expected
                        .preview
                        .diff
                        .push(format!("--- {}", path.display()));
                    expected
                        .preview
                        .diff
                        .extend(plan::diff_files(Some(path), new)?);
                }
            }
            Ok(Prepared {
                operation_id,
                change,
                staged,
                expected,
            })
        })
        .await
        .map_err(|error| storage("skill-preview", error))?
    }

    pub(crate) async fn preview_changes(
        &self,
        plans: &SkillPlans,
        request: PreviewRequest,
    ) -> Result<PreviewResult> {
        validate_count(request.items.len())?;
        let ledger = Arc::new(read_ledger(&self.ledger_dir)?);
        let mut names = BTreeSet::new();
        let mut duplicates = BTreeSet::new();
        for item in &request.items {
            if !names.insert(item.name.clone()) {
                duplicates.insert(item.name.clone());
            }
        }
        let mut plan = Plan {
            id: uuid::Uuid::new_v4().to_string(),
            created: Instant::now(),
            items: BTreeMap::new(),
        };
        let mut items = Vec::new();
        let mut tasks = stream::iter(request.items)
            .map(|change| {
                let ledger = ledger.clone();
                let duplicate = duplicates.contains(&change.name);
                async move {
                    let result = if duplicate {
                        Err(AcpError::Conflict(
                            "Select only one source per skill name.".into(),
                        ))
                    } else {
                        self.prepare(change.clone(), ledger).await
                    };
                    (change, result)
                }
            })
            .buffered(4);
        while let Some((change, result)) = tasks.next().await {
            match result {
                Ok(mut prepared) => {
                    items.push(prepared.expected.preview.clone());
                    prepared.expected.preview.diff.clear();
                    plan.items.insert(change.name, prepared);
                }
                Err(error) => items.push(Preview {
                    name: change.name,
                    action: change.action,
                    conflicts: vec![error.to_string()],
                    paths: vec![],
                    visible_to: vec![],
                    diff: vec![],
                    manifest: None,
                    version: None,
                    commit: None,
                }),
            }
        }
        plan.created = Instant::now();
        let plan_id = plan.id.clone();
        let mut cache = plans.0.lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|p| p.created.elapsed() < PLAN_LIFETIME);
        while cache.len() >= 8 {
            cache.pop_front();
        }
        cache.push_back(Arc::new(plan));
        drop(cache);
        let weak = Arc::downgrade(&plans.0);
        tokio::spawn(async move {
            tokio::time::sleep(PLAN_LIFETIME).await;
            if let Some(plans) = weak.upgrade() {
                let _ = tokio::task::spawn_blocking(move || {
                    plans
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .retain(|p| p.created.elapsed() < PLAN_LIFETIME);
                })
                .await;
            }
        });
        Ok(PreviewResult { plan_id, items })
    }

    pub(crate) async fn apply_changes(
        self,
        plans: &SkillPlans,
        request: ApplyRequest,
        launch_guard: tokio::sync::OwnedRwLockWriteGuard<()>,
    ) -> Result<ApplyResult> {
        validate_count(request.names.len())?;
        let plan = plans
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|p| p.id == request.plan_id && p.created.elapsed() < PLAN_LIFETIME)
            .cloned()
            .ok_or_else(stale)?;
        let mut names = BTreeSet::new();
        for name in &request.names {
            if !names.insert(name) || !plan.items.contains_key(name) {
                return Err(invalid("skill-plan-selection", name));
            }
        }
        let single = request.names.len() == 1;
        let guard = lock_ledger(&self.ledger_dir).await?;
        tokio::task::spawn_blocking(move || {
            let (_guard, _launch) = (guard, launch_guard);
            let mut items = Vec::new();
            for name in request.names {
                let prepared = &plan.items[&name];
                let result = publish::apply(&self, prepared);
                let (status, error) = match result {
                    Ok(status) => (status, None),
                    Err(AcpError::Conflict(reason)) if single => {
                        return Err(AcpError::Conflict(reason));
                    }
                    Err(error) => ("failed", Some(error.to_string())),
                };
                items.push(ItemResult {
                    name,
                    status: status.to_owned(),
                    error,
                });
            }
            crate::skills::discovery::clear_skill_scan_cache();
            Ok(ApplyResult { items })
        })
        .await
        .map_err(|error| storage("skill-apply", error))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignore_unrelated_repository_commits_and_notice_mode_changes() {
        let source = SkillInstallSource::GitHub {
            repo: "owner/repo".into(),
            path: Some("skills/demo".into()),
            reference: None,
        };
        let mut current = Snapshot {
            id: "1".into(),
            source: source.clone(),
            commit: Some("old".into()),
            tree: Some("subtree".into()),
            executable: vec![],
            version: None,
            digest: "local".into(),
        };
        let mut candidate = SkillCandidate {
            name: "demo".into(),
            description: None,
            source,
            commit: Some("new".into()),
            tree: current.tree.clone(),
            executable: None,
            version: None,
            selected: true,
            error: None,
        };
        assert!(same_version(Some(&current), &current.digest, &candidate));
        candidate.tree = Some("new-subtree".into());
        assert!(!same_version(Some(&current), &current.digest, &candidate));
        current.commit = None;
        current.tree = None;
        candidate.commit = None;
        candidate.tree = Some(current.digest.clone());
        candidate.executable = Some(vec![]);
        assert!(same_version(Some(&current), &current.digest, &candidate));
        candidate.executable = Some(vec!["scripts/run.sh".into()]);
        assert!(!same_version(Some(&current), &current.digest, &candidate));
    }

    #[test]
    fn sharing_a_directory_does_not_grant_another_harness_recommendations() {
        let dir = tempfile::tempdir().unwrap();
        let mut ledger = read_ledger(dir.path()).unwrap();
        let mut state = LibraryState {
            provider_targets: Some(vec!["codex".into()]),
            ..Default::default()
        };
        state.harnesses.insert(
            "a".into(),
            HarnessTarget {
                root: dir.path().into(),
                provider: "claude-code".into(),
            },
        );
        ledger.library.insert("demo".into(), state.clone());
        ledger.library.insert(
            "muted".into(),
            LibraryState {
                muted: true,
                ..state
            },
        );
        ledger.library.insert(
            "disabled".into(),
            LibraryState {
                provider_targets: Some(vec![]),
                ..Default::default()
            },
        );
        write_ledger(dir.path(), &ledger).unwrap();
        let blocked = |provider, id| excluded_names(dir.path(), provider, id).unwrap();
        assert!(!blocked("claude-code", "a").contains("demo"));
        assert!(blocked("claude-code", "b").contains("demo"));
        assert!(blocked("gemini", "a").contains("demo"));
        assert!(!blocked("codex", "b").contains("demo"));
        assert!(blocked("codex", "b").contains("disabled"));
        assert!(blocked("codex", "b").contains("muted"));
    }

    #[test]
    fn file_lock_excludes_independent_writers_and_startup_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let lock = lock_ledger_file(dir.path()).unwrap();
        assert!(matches!(
            lock_ledger_file(dir.path()),
            Err(AcpError::Busy(_))
        ));
        assert!(matches!(
            recover_stale_staging(dir.path()),
            Err(AcpError::Busy(_))
        ));
        drop(lock);
        assert!(recover_stale_staging(dir.path()).is_ok());
    }
}

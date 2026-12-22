//! The global skill library. Resolving and staging use no install lock. A short-lived
//! plan owns its staged directories and is revalidated under the writer lock.
use super::managed::{SkillManagement, resolved_directory};
use super::sources::SkillCandidate;
use super::*;
use futures::{StreamExt, stream};
use std::collections::{BTreeSet, VecDeque};
use std::time::Instant;

mod plan;
pub mod project;
mod publish;
pub(super) use plan::check_store;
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
    pub(super) fn current_commit(&self) -> Option<String> {
        self.current.as_ref()?.commit.clone()
    }

    pub(super) fn current_executables(&self) -> Option<&[String]> {
        Some(&self.current.as_ref()?.executable)
    }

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
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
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
    workspace: Option<project::Project>,
    items: BTreeMap<String, Planned>,
}

enum Planned {
    Library(Box<Prepared>),
    Project(Box<project::Prepared>),
}

struct Prepared {
    operation_id: String,
    ledger_dir: PathBuf,
    change: Change,
    staged: Option<tempfile::TempDir>,
    expected: plan::Intent,
}

#[derive(Default)]
pub(crate) struct SkillPlans {
    changes: Arc<Mutex<VecDeque<Arc<Plan>>>>,
    bundles: project::BundleCache,
}

impl SkillPlans {
    fn lookup(&self, id: &str) -> Result<Arc<Plan>> {
        self.changes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|p| p.id == id && p.created.elapsed() < PLAN_LIFETIME)
            .cloned()
            .ok_or_else(stale)
    }

    pub(crate) fn workspace(&self, id: &str) -> Result<Option<project::Project>> {
        Ok(self.lookup(id)?.workspace.clone())
    }

    fn remember(&self, mut plan: Plan, items: Vec<Preview>) -> Result<PreviewResult> {
        plan.created = Instant::now();
        let plan_id = plan.id.clone();
        let mut cache = self.changes.lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|p| p.created.elapsed() < PLAN_LIFETIME);
        while cache.len() >= 8 {
            cache.pop_front();
        }
        cache.push_back(Arc::new(plan));
        drop(cache);
        let weak = Arc::downgrade(&self.changes);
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
}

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

    /// Only read a regular file in the selected installation. Never accept a
    /// host path or follow a provider placement back to the package.
    pub(crate) fn inventory_file(
        &self,
        name: &str,
        revision: &str,
        file: &str,
    ) -> Result<Option<String>> {
        validate_skill_package_path(file).map_err(|e| invalid("skill-file", e))?;
        let ledger = read_ledger(&self.ledger_dir)?;
        let record = ledger
            .installs
            .iter()
            .find(|row| row.scope.is_global() && row.name == name && row.operation_id == revision)
            .ok_or_else(stale)?;
        let root = &record.canonical_path;
        let path = root.join(file);
        let meta = match inspect_path(&path) {
            PathState::Present(meta) if meta.is_file() => meta,
            PathState::Missing => return Err(AcpError::NotFound(file.into())),
            _ => return Err(invalid("skill-file", "Expected a regular file.")),
        };
        if meta.len() > SKILL_PACKAGE_MAX_SINGLE_FILE_BYTES {
            return Err(invalid(
                "skill-file",
                "File exceeds the package size limit.",
            ));
        }
        if !std::fs::canonicalize(&path).is_ok_and(|resolved| resolved == path) {
            return Err(stale());
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let handle = options.open(&path).map_err(|_| stale())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let opened = handle.metadata().map_err(|_| stale())?;
            if (opened.dev(), opened.ino()) != (meta.dev(), meta.ino()) {
                return Err(stale());
            }
        }
        let mut bytes = Vec::new();
        handle
            .take(SKILL_PACKAGE_MAX_SINGLE_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| storage("skill-file", e))?;
        if bytes.len() as u64 != meta.len() {
            return Err(stale());
        }
        Ok(String::from_utf8(bytes).ok().filter(|s| !s.contains('\0')))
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
                ledger_dir: ctx.ledger_dir,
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
        // Snapshot and backup destinations are relative to the resolved ledger root.
        let ctx = Self {
            ledger_dir: resolved_directory(&self.ledger_dir)?,
            ..self.clone()
        };
        let ledger = Arc::new(read_ledger(&ctx.ledger_dir)?);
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
            workspace: None,
            items: BTreeMap::new(),
        };
        let mut items = Vec::new();
        let mut tasks = stream::iter(request.items)
            .map(|change| {
                let ctx = &ctx;
                let ledger = ledger.clone();
                let duplicate = duplicates.contains(&change.name);
                async move {
                    let result = if duplicate {
                        Err(AcpError::Conflict(
                            "Select only one source per skill name.".into(),
                        ))
                    } else {
                        ctx.prepare(change.clone(), ledger).await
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
                    plan.items
                        .insert(change.name, Planned::Library(Box::new(prepared)));
                }
                Err(error) => items.push(Preview {
                    name: change.name,
                    action: change.action,
                    conflicts: vec![error.to_string()],
                    paths: vec![],
                    visible_to: vec![],
                    warnings: vec![],
                    diff: vec![],
                    manifest: None,
                    version: None,
                    commit: None,
                }),
            }
        }
        plans.remember(plan, items)
    }

    pub(crate) async fn apply_changes(
        mut self,
        plans: &SkillPlans,
        request: ApplyRequest,
        launch_guard: tokio::sync::OwnedRwLockWriteGuard<()>,
    ) -> Result<ApplyResult> {
        validate_count(request.names.len())?;
        let plan = plans.lookup(&request.plan_id)?;
        let mut names = BTreeSet::new();
        for name in &request.names {
            if !names.insert(name) || !plan.items.contains_key(name) {
                return Err(invalid("skill-plan-selection", name));
            }
        }
        let single = request.names.len() == 1;
        if plan.workspace.is_none() {
            self.ledger_dir = resolved_directory(&self.ledger_dir)?;
        }
        let guard = lock_ledger(&self.ledger_dir).await?;
        tokio::task::spawn_blocking(move || {
            let (_guard, _launch) = (guard, launch_guard);
            let mut items = Vec::new();
            for name in request.names {
                let prepared = &plan.items[&name];
                let result = match prepared {
                    Planned::Library(item) => publish::apply(&self, item),
                    Planned::Project(item) => project::apply(&self, item),
                };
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

/// A project can have both a shared tree and private provider copies.
/// A reader may see several of them but only its assigned path is suggested.
#[derive(Debug)]
pub(crate) struct WorkspaceTarget {
    pub name: String,
    pub path: PathBuf,
    pub assigned: bool,
    digest: String,
    executable: Option<Vec<String>>,
}

impl WorkspaceTarget {
    pub fn intact(&self, dir: &Path) -> bool {
        dir.canonicalize().is_ok_and(|actual| actual == dir)
            && matches!(plan::inspect(dir), Ok(plan::Entry::Tree { digest, executable })
                if digest == self.digest && self.executable.as_ref().is_none_or(|files| files == &executable))
    }
}

pub(crate) fn workspace_targets(
    ledger_dir: &Path,
    cwd: Option<&Path>,
    preset: &str,
) -> Result<BTreeMap<PathBuf, Arc<WorkspaceTarget>>> {
    let mut targets = BTreeMap::new();
    let ledger = read_ledger(ledger_dir)?;
    for record in ledger.installs {
        let SkillScope::Workspace { cwd: root } = &record.scope else {
            continue;
        };
        if Some(root.as_path()) != cwd
            || record.canonical_path != canonical_skills_root(root).join(&record.name)
        {
            continue;
        }
        let lock = ledger.project_locks.get(&record.operation_id);
        let placement = record.placements.iter().find(|p| p.provider == preset);
        if lock.is_some_and(|l| {
            placement.is_none() || l.digest != record.digest || l.name != record.name
        }) {
            continue;
        }
        let copies = record
            .placements
            .iter()
            .filter(|p| {
                p.mode == PlacementMode::Copy
                    && p.digest.as_ref() == Some(&record.digest)
                    && p.skill_path.starts_with(root)
                    && p.skill_path == p.root_path.join(&record.name)
            })
            .collect::<Vec<_>>();
        let selected = copies.iter().copied().find(|p| p.provider == preset);
        let target = Arc::new(WorkspaceTarget {
            name: record.name.clone(),
            path: selected
                .map_or(&record.canonical_path, |p| &p.skill_path)
                .clone(),
            assigned: selected.is_some()
                || placement.is_some_and(|p| {
                    p.mode == PlacementMode::Canonical && p.skill_path == record.canonical_path
                }),
            digest: record.digest.clone(),
            executable: lock.map(|l| l.executable.clone()),
        });
        for p in copies {
            targets.insert(p.skill_path.clone(), target.clone());
        }
        targets.insert(record.canonical_path, target);
    }
    Ok(targets)
}

/// Only associate a read with an immutable identity if the path still belongs
/// to the same operation and the actual placement matches its baseline.
pub(crate) fn verify_read(
    ledger_dir: &Path,
    file: &Path,
    revision: &str,
    event: &mut crate::skills::history::SkillEvidence,
) {
    let (Some(dir), Ok(ledger)) = (file.parent(), read_ledger(ledger_dir)) else {
        return;
    };
    let Some(record) = ledger
        .installs
        .iter()
        .find(|row| row.operation_id == revision && row.name == event.name)
    else {
        return;
    };
    let actual = if dir == record.canonical_path {
        dir
    } else {
        let Some(placement) = record.placements.iter().find(|p| p.skill_path == dir) else {
            return;
        };
        if placement.mode == PlacementMode::Symlink {
            if !crate::skills::linked::links_to(dir, &record.canonical_path)
                || !matches!((dir.canonicalize(), record.canonical_path.canonicalize()),
                    (Ok(link), Ok(canonical)) if link == canonical)
            {
                return;
            }
            &record.canonical_path
        } else {
            dir
        }
    };
    let Ok(plan::Entry::Tree { digest, executable }) = plan::inspect(actual) else {
        return;
    };
    if digest != record.digest || !actual.join("SKILL.md").is_file() {
        return;
    }
    let state = if record.scope.is_global() {
        Some(state_for(&ledger, record))
    } else {
        None
    };
    let snapshot = state.as_ref().and_then(|s| s.current.as_ref());
    let project = ledger.project_locks.get(revision);
    if snapshot.is_some_and(|s| s.digest != digest || s.executable != executable)
        || project.is_some_and(|s| {
            s.name != event.name || s.digest != digest || s.executable != executable
        })
    {
        return;
    }
    event.installation_id = Some(
        state
            .as_ref()
            .map_or_else(|| revision.to_owned(), |s| s.id.clone()),
    );
    event.revision = Some(revision.to_owned());
    event.source = Some(record.source.clone());
    event.scope = Some(record.scope.clone());
    event.version = snapshot
        .and_then(|s| s.version.clone())
        .or_else(|| match &record.source {
            SkillInstallSource::System { version, .. } => Some(version.clone()),
            _ => sources::declared_version(actual),
        });
    event.commit = snapshot
        .and_then(|s| s.commit.clone())
        .or_else(|| match &record.source {
            SkillInstallSource::GitHub {
                reference: Some(reference),
                ..
            } if reference.len() == 40 && reference.bytes().all(|b| b.is_ascii_hexdigit()) => {
                Some(reference.clone())
            }
            _ => None,
        });
    event.tree = snapshot.and_then(|s| s.tree.clone());
    if let Some(pin) = project.and_then(|s| s.github.as_ref()) {
        event.commit = Some(pin.commit.clone());
        event.tree = Some(pin.tree.clone());
    }
    event.digest = Some(digest);
    event.executable = Some(executable);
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

    #[cfg(unix)]
    #[tokio::test]
    async fn batch_install_through_a_symlinked_state_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let real_state = root.join("state");
        let state_alias = root.join("state-alias");
        std::fs::create_dir(&real_state).unwrap();
        std::os::unix::fs::symlink(&real_state, &state_alias).unwrap();
        let ctx = SkillManagement {
            home: root.join("home"),
            root: root.join("managed"),
            ledger_dir: state_alias.join("skills"),
            provider_roots: BTreeMap::new(),
            harnesses: BTreeMap::new(),
        };
        let names = vec!["orbit-fit".to_owned(), "orbit-plot".to_owned()];
        let mut items = Vec::new();
        for name in &names {
            let path = root.join(name);
            std::fs::create_dir(&path).unwrap();
            std::fs::write(
                path.join("SKILL.md"),
                format!("---\nname: {name}\ndescription: Orbit analysis\n---\n"),
            )
            .unwrap();
            let candidate = sources::resolve(SkillInstallSource::LocalDir { path })
                .await
                .unwrap()
                .remove(0);
            items.push(Change {
                name: name.clone(),
                action: Action::Install,
                revision: None,
                candidate: Some(candidate),
                providers: Some(vec!["codex".into()]),
                harness_ids: None,
                copies: Some(true),
                pinned: None,
                recommended: None,
                backup: false,
            });
        }
        let plans = SkillPlans::default();
        let preview = ctx
            .preview_changes(&plans, PreviewRequest { items })
            .await
            .unwrap();
        assert!(preview.items.iter().all(|item| item.conflicts.is_empty()));
        let guard = Arc::new(tokio::sync::RwLock::new(())).write_owned().await;
        let result = ctx
            .clone()
            .apply_changes(
                &plans,
                ApplyRequest {
                    plan_id: preview.plan_id,
                    names: names.clone(),
                },
                guard,
            )
            .await
            .unwrap();
        assert!(
            result.items.iter().all(|item| item.status == "applied"),
            "{result:?}"
        );
        let inventory = ctx.inventory(None).unwrap();
        assert_eq!(inventory.len(), names.len());
        assert!(inventory.iter().all(|item| item.issues.is_empty()));
    }

    #[tokio::test]
    async fn workspace_routes_only_the_verified_copy_for_the_assigned_provider() {
        use crate::skills::routing::SkillRouter;
        use serde_json::json;

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let cwd = root.join("workspace");
        let home = root.join("home");
        let ledger_dir = root.join("ledger");
        let package = root.join("orbit");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(
            package.join("SKILL.md"),
            "---\nname: orbit\ndescription: Orbit fitting\n---\n",
        )
        .unwrap();
        install_skill(&InstallSkillRequest {
            source: SkillInstallSource::LocalDir { path: package },
            scope: SkillScope::Workspace { cwd: cwd.clone() },
            providers: vec!["claude-code".into()],
            home: home.clone(),
            env: BTreeMap::new(),
            ledger_dir: ledger_dir.clone(),
            copies: true,
        })
        .await
        .unwrap();
        let mut ledger = read_ledger(&ledger_dir).unwrap();
        let record = &ledger.installs[0];
        ledger.project_locks.insert(
            record.operation_id.clone(),
            project::LockedSkill {
                name: record.name.clone(),
                digest: record.digest.clone(),
                executable: vec![],
                version: None,
                github: None,
            },
        );
        ledger.library.insert(
            "orbit".into(),
            LibraryState {
                provider_targets: Some(vec!["codex".into()]),
                ..Default::default()
            },
        );
        write_ledger(&ledger_dir, &ledger).unwrap();

        let router = |preset: &str| {
            let harness = serde_json::from_value(json!({
                "id": "fixture", "name": "fixture", "preset": preset,
                "command": "fixture", "created_at": 0, "updated_at": 0,
            }))
            .unwrap();
            SkillRouter::new(&harness, &cwd, &home, &BTreeMap::new(), ledger_dir.clone()).unwrap()
        };
        let claude = router("claude-code");
        let copy = cwd.join(".claude/skills/orbit");
        let prompt = claude
            .recommend("orbit", vec![], vec![], None)
            .await
            .context()
            .unwrap();
        assert!(prompt.contains(&serde_json::to_string(&copy.join("SKILL.md")).unwrap()));
        // A global assignment cannot confer permission to use the workspace's shared tree.
        assert!(
            router("codex")
                .recommend("orbit", vec![], vec![], None)
                .await
                .context()
                .is_none()
        );
        // A local edit must not fall back to a same-name global skill or a native call.
        std::fs::write(copy.join("extra"), "edited").unwrap();
        let native = crate::dialect::classify_available_command(
            Some("omp"),
            &json!({
                "name":"skill:orbit", "description":"Orbit fitting"
            }),
        )
        .unwrap();
        assert!(
            claude
                .recommend("orbit", vec![native], vec![], None)
                .await
                .context()
                .is_none()
        );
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

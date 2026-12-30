//! Portable, content-pinned project skills. A collection can change; a lock
//! is a copy of exact identities, never a pointer back to that collection.
use super::*;
use crate::skills::fsutil::hex;
use plan::Entry;
use sha2::{Digest, Sha256};
use std::fs;

mod bundle;
mod restore;

pub(super) use bundle::BundleCache;
pub use bundle::{BundleImport, MAX_ARCHIVE_BYTES};
pub use restore::{CheckResult, RestoreRequest};
pub(super) use restore::{Prepared, apply};

const FORMAT: &str = "scifleet.skills/v1";
const LOCK_FILE: &str = "scifleet-skills.lock.json";
const MAX_LOCK_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct GithubPin {
    pub repo: String,
    pub path: Option<String>,
    pub commit: String,
    pub tree: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct LockedSkill {
    pub name: String,
    pub digest: String,
    pub executable: Vec<String>,
    pub version: Option<String>,
    pub github: Option<GithubPin>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct SkillLock {
    pub format: String,
    pub skills: Vec<LockedSkill>,
}

#[derive(Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct ExportSelection {
    pub names: Option<Vec<String>>,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct Collection {
    pub id: String,
    pub revision: String,
    pub title: String,
    pub skills: Vec<LockedSkill>,
}

#[derive(Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct SaveCollection {
    pub id: Option<String>,
    pub revision: Option<String>,
    pub title: String,
    pub names: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Project {
    pub id: String,
    pub root: PathBuf,
    protected: BTreeSet<PathBuf>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ProjectFile {
    pub revision: Option<String>,
    pub lock: Option<SkillLock>,
}

#[derive(Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct WriteLock {
    pub workspace_id: String,
    pub revision: Option<String>,
    pub lock: SkillLock,
}

fn fixed_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| b.is_ascii_hexdigit())
}

impl LockedSkill {
    pub(crate) fn from_version(
        name: String,
        digest: String,
        executable: Vec<String>,
        version: Option<String>,
        source: &SkillInstallSource,
        commit: Option<String>,
        tree: Option<String>,
    ) -> Self {
        let github = match (source, commit, tree) {
            (SkillInstallSource::GitHub { repo, path, .. }, Some(commit), Some(tree)) => {
                Some(GithubPin {
                    repo: repo.clone(),
                    path: path.clone(),
                    commit,
                    tree,
                })
            }
            _ => None,
        };
        Self {
            name,
            digest,
            executable,
            version,
            github,
        }
    }

    fn validate(&self) -> Result<()> {
        let bad = || invalid("skill-lock-entry", &self.name);
        if !is_valid_skill_name(&self.name)
            || crate::skills::system::SYSTEM_SKILLS
                .iter()
                .any(|p| p.id == self.name)
            || !fixed_hex(&self.digest, 64)
            || self.executable.len() > SKILL_PACKAGE_MAX_FILES
            || self.version.as_ref().is_some_and(|v| {
                v.len() > 128 || v.contains(['/', '\\']) || v.chars().any(char::is_control)
            })
            || self.executable.windows(2).any(|pair| pair[0] >= pair[1])
        {
            return Err(bad());
        }
        for path in &self.executable {
            validate_skill_package_path(path).map_err(|_| bad())?;
        }
        if let Some(pin) = &self.github {
            if !fixed_hex(&pin.tree, 40)
                || !fixed_hex(&pin.commit, 40)
                || pin.repo.split('/').count() != 2
                || pin.repo.split('/').any(|part| {
                    part.is_empty()
                        || matches!(part, "." | "..")
                        || part.len() > 128
                        || !part
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
                })
            {
                return Err(bad());
            }
            if let Some(path) = &pin.path {
                validate_skill_package_path(path).map_err(|_| bad())?;
            }
        }
        Ok(())
    }

    fn matches(&self, entry: &Entry) -> bool {
        matches!(entry, Entry::Tree {digest, executable} if digest==&self.digest && executable==&self.executable)
    }

    fn verify(&self, dir: &Path) -> Result<()> {
        if !self.matches(&plan::inspect(dir)?)
            || skill_manifest_identity(Path::new(&self.name), &read_skill_manifest(dir)?)?.0
                != self.name
        {
            return Err(AcpError::Conflict(format!(
                "{}: package content or executable files differ from the lock.",
                self.name
            )));
        }
        check_folder_paths(dir)
    }

    fn local_source(&self, ctx: &SkillManagement, ledger: &Ledger) -> Option<PathBuf> {
        if let Some(row) = installed(ledger, &self.name)
            && self.verify(&row.canonical_path).is_ok()
        {
            return Some(row.canonical_path.clone());
        }
        if let Some(state) = ledger.library.get(&self.name)
            && let Some(path) = [state.current.as_ref(), state.previous.as_ref()]
                .into_iter()
                .flatten()
                .filter(|s| s.digest == self.digest)
                .map(|s| s.path(ctx))
                .find(|path| self.verify(path).is_ok())
        {
            return Some(path);
        }
        // A read can refer to an independently restored project version.
        // Only a verified installation with the exact pin is a source.
        ledger.installs.iter().find_map(|row| {
            if row.scope.is_global()
                || row.name != self.name
                || ledger.project_locks.get(&row.operation_id) != Some(self)
            {
                return None;
            }
            let dir = &row.canonical_path;
            (resolved_directory(dir).ok().as_ref() == Some(dir) && self.verify(dir).is_ok())
                .then(|| dir.clone())
        })
    }

    fn candidate(&self) -> Option<SkillCandidate> {
        let git = self.github.as_ref()?;
        Some(SkillCandidate {
            source: SkillInstallSource::GitHub {
                repo: git.repo.clone(),
                path: git.path.clone(),
                reference: Some(git.commit.clone()),
            },
            commit: Some(git.commit.clone()),
            tree: Some(git.tree.clone()),
            name: self.name.clone(),
            executable: None,
            description: None,
            version: self.version.clone(),
            selected: true,
            error: None,
        })
    }
}

impl SkillLock {
    pub(crate) fn new(mut skills: Vec<LockedSkill>) -> Result<Self> {
        skills.sort_by(|a, b| a.name.cmp(&b.name));
        let lock = Self {
            format: FORMAT.into(),
            skills,
        };
        lock.validate()?;
        Ok(lock)
    }

    pub(super) fn validate(&self) -> Result<()> {
        if self.format != FORMAT && self.format != "autonomics.skills/v1" {
            return Err(invalid("skill-lock-format", &self.format));
        }
        validate_count(self.skills.len())?;
        let mut names = BTreeSet::new();
        for skill in &self.skills {
            skill.validate()?;
            if !names.insert(&skill.name) {
                return Err(invalid("skill-lock-duplicate", &skill.name));
            }
        }
        if self.bytes()?.len() as u64 > MAX_LOCK_BYTES {
            return Err(invalid("skill-lock-size", MAX_LOCK_BYTES));
        }
        Ok(())
    }

    fn bytes(&self) -> Result<Vec<u8>> {
        let mut bytes = serde_json::to_vec_pretty(self).map_err(|e| storage("skill-lock", e))?;
        bytes.push(b'\n');
        Ok(bytes)
    }

    fn parse(bytes: &[u8]) -> Result<Self> {
        let value: Self =
            serde_json::from_slice(bytes).map_err(|e| invalid("skill-lock-json", e))?;
        value.validate()?;
        Ok(value)
    }
}

fn selected(ledger: &Ledger, names: &[String]) -> Result<SkillLock> {
    validate_count(names.len())?;
    let mut skills = Vec::new();
    for name in names {
        let row = installed(ledger, name).ok_or_else(|| AcpError::NotFound(name.clone()))?;
        let current = ledger.library.get(name).and_then(|s| s.current.as_ref());
        let Entry::Tree { digest, executable } = plan::inspect(&row.canonical_path)? else {
            return Err(invalid("skill-lock-missing", name));
        };
        if !is_adopted(row)
            && (row.digest != digest || current.is_some_and(|s| s.executable != executable))
        {
            return Err(AcpError::Conflict(format!(
                "{name}: local changes must be saved as a separate version or repaired first."
            )));
        }
        let skill = LockedSkill::from_version(
            name.clone(),
            digest,
            executable,
            sources::declared_version(&row.canonical_path),
            &row.source,
            current.and_then(|s| s.commit.clone()),
            current.and_then(|s| s.tree.clone()),
        );
        skill.verify(&row.canonical_path)?;
        skills.push(skill);
    }
    SkillLock::new(skills)
}

impl SkillManagement {
    pub(crate) fn lock_selection(&self, names: &[String]) -> Result<SkillLock> {
        selected(&read_ledger(&self.ledger_dir)?, names)
    }

    pub(crate) fn collections(&self) -> Result<Vec<Collection>> {
        let mut rows: Vec<_> = read_ledger(&self.ledger_dir)?
            .collections
            .into_values()
            .collect();
        rows.sort_by(|a, b| a.title.cmp(&b.title));
        Ok(rows)
    }

    pub(crate) fn save_collection(&self, request: SaveCollection) -> Result<Collection> {
        let mut ledger = read_ledger(&self.ledger_dir)?;
        let id = match request.id {
            Some(id)
                if ledger
                    .collections
                    .get(&id)
                    .is_some_and(|row| Some(&row.revision) == request.revision.as_ref()) =>
            {
                id
            }
            None if request.revision.is_none() => uuid::Uuid::new_v4().to_string(),
            _ => return Err(stale()),
        };
        let title = request.title.trim();
        if title.is_empty() || title.chars().count() > 100 || title.chars().any(char::is_control) {
            return Err(invalid(
                "skill-collection-title",
                "Use 1 to 100 characters.",
            ));
        }
        if ledger
            .collections
            .values()
            .any(|row| row.id != id && row.title.eq_ignore_ascii_case(title))
        {
            return Err(AcpError::Conflict("This collection already exists.".into()));
        }
        let collection = Collection {
            id: id.clone(),
            revision: uuid::Uuid::new_v4().to_string(),
            title: title.into(),
            skills: selected(&ledger, &request.names)?.skills,
        };
        ledger.collections.insert(id, collection.clone());
        write_ledger(&self.ledger_dir, &ledger)?;
        Ok(collection)
    }

    pub(crate) fn delete_collection(&self, id: &str, revision: &str) -> Result<()> {
        let mut ledger = read_ledger(&self.ledger_dir)?;
        if ledger
            .collections
            .get(id)
            .is_none_or(|row| row.revision != revision)
        {
            return Err(stale());
        }
        ledger.collections.remove(id);
        write_ledger(&self.ledger_dir, &ledger)
    }
}

impl Project {
    pub(crate) fn bind(id: String, root: PathBuf, ctx: &SkillManagement) -> Result<Self> {
        let mut protected = BTreeSet::from([ctx.root.clone(), ctx.ledger_dir.clone()]);
        protected.extend(
            crate::skills::providers::skill_providers()
                .iter()
                .map(|p| p.default_global_root(&ctx.home)),
        );
        protected.extend(ctx.provider_roots.values().cloned());
        protected.extend(ctx.harnesses.values().map(|h| h.root.clone()));
        let resolved: Vec<_> = protected
            .iter()
            .filter_map(|p| resolved_directory(p).ok())
            .collect();
        protected.extend(resolved);
        let project = Self {
            id,
            root,
            protected,
        };
        project.ensure_root()?;
        if resolved_directory(&ctx.home).ok().as_ref() == Some(&project.root)
            || project.protected_path(&project.root)
        {
            return Err(AcpError::InvalidConfig(
                "Choose a workspace outside the global skill directories.".into(),
            ));
        }
        Ok(project)
    }

    fn protected_path(&self, path: &Path) -> bool {
        self.protected.iter().any(|root| path.starts_with(root))
    }

    fn ensure_root(&self) -> Result<()> {
        if !self.root.is_absolute()
            || !self.root.is_dir()
            || resolved_directory(&self.root)? != self.root
        {
            return Err(AcpError::Conflict(
                "The workspace directory has changed.".into(),
            ));
        }
        Ok(())
    }

    pub(crate) fn read(&self) -> Result<ProjectFile> {
        self.ensure_root()?;
        let mut path = self.root.join(LOCK_FILE);
        if matches!(inspect_path(&path), PathState::Missing) {
            path = self.root.join("autonomics-skills.lock.json");
        }
        match inspect_path(&path) {
            PathState::Missing => Ok(ProjectFile {
                revision: None,
                lock: None,
            }),
            PathState::Present(meta)
                if meta.is_file() && !meta.is_symlink() && meta.len() <= MAX_LOCK_BYTES =>
            {
                let bytes = read_bounded(&path, MAX_LOCK_BYTES)?;
                Ok(ProjectFile {
                    revision: Some(hex(&Sha256::digest(&bytes))),
                    lock: Some(SkillLock::parse(&bytes)?),
                })
            }
            _ => Err(invalid("skill-project-lock-file", path.display())),
        }
    }

    pub(crate) fn save(&self, req: WriteLock) -> Result<ProjectFile> {
        req.lock.validate()?;
        let bytes = req.lock.bytes()?;
        if self.read()?.revision != req.revision {
            return Err(stale());
        }
        write_file_atomic(&self.root.join(LOCK_FILE), &bytes)
            .map_err(|e| storage("skill-lock-write", e))?;
        self.read()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_cannot_write_inside_global_or_managed_skill_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().canonicalize().unwrap();
        let ctx = SkillManagement {
            root: home.join("managed"),
            ledger_dir: home.join("ledger"),
            provider_roots: BTreeMap::from([("codex", home.join("custom"))]),
            harnesses: BTreeMap::from([(
                "profile".into(),
                HarnessTarget {
                    provider: "codex".into(),
                    root: home.join("profile/skills"),
                },
            )]),
            home: home.clone(),
        };
        for relative in [
            "",
            ".agents/skills/demo",
            ".claude/skills/demo",
            "managed/example",
            "ledger",
            "custom/example",
            "profile/skills/demo",
        ] {
            let root = home.join(relative);
            fs::create_dir_all(&root).unwrap();
            assert!(
                Project::bind("example".into(), root, &ctx).is_err(),
                "{relative}"
            );
        }
        let workspace = home.join("work");
        fs::create_dir(&workspace).unwrap();
        let project = Project::bind("example".into(), workspace, &ctx).unwrap();
        assert!(project.read().unwrap().lock.is_none());
    }
}

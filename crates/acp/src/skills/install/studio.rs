//! Private skill drafts. A draft is one bounded, atomically replaced document.
//! Only the files listed in its preview are materialized for a trial or ZIP.
//! The manager serializes mutations with installation/ownership changes.

use super::managed::{SkillManagement, resolved_directory};
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::io::{Cursor, Write};
use tempfile::{NamedTempFile, TempDir};

mod validation;
pub(super) use validation::validate_shareable_file;
#[cfg(test)]
mod tests;

const MANIFEST: &str = "SKILL.md";
// 32 MiB of content encoded in base64 plus paths, provenance and local history.
const MAX_DOCUMENT: u64 = 64 * 1024 * 1024;
const MAX_TRIALS: usize = 32;
const TRIAL_PREFIX: &str = ".trial-";
const TRIAL_SUFFIX_LEN: usize = 32;

/// Session CWDs are canonicalized on creation. Only the private staging root
/// reserves these names — a similarly named user directory stays a workspace.
pub(crate) fn is_trial_dir(state_dir: &Path, path: &Path) -> bool {
    path.file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_prefix(TRIAL_PREFIX))
        .is_some_and(|suffix| {
            suffix.len() == TRIAL_SUFFIX_LEN && suffix.bytes().all(|b| b.is_ascii_alphanumeric())
        })
        && state_dir
            .join("skills")
            .canonicalize()
            .is_ok_and(|ledger| path.parent() == Some(ledger.join("studio").as_path()))
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum StudioRequest {
    Create {
        name: String,
        description: Option<String>,
        from: Option<String>,
        revision: Option<String>,
    },
    Open {
        name: String,
        file: Option<String>,
    },
    Save {
        name: String,
        revision: String,
        file: String,
        /// Explicit null deletes a file. Omitting content is never a deletion.
        #[serde(deserialize_with = "required_content")]
        content: Option<String>,
        executable: Option<bool>,
    },
}

fn required_content<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    Option::<String>::deserialize(deserializer)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct DraftSummary {
    pub name: String,
    pub revision: String,
    pub description: Option<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct Draft {
    pub name: String,
    pub revision: String,
    pub description: Option<String>,
    pub manifest: String,
    pub file: String,
    pub content: Option<String>,
    pub files: Vec<String>,
    pub executable: Vec<String>,
    pub license: Option<String>,
    pub upstream: Option<Upstream>,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    pub trials: Vec<Trial>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct Upstream {
    pub name: String,
    pub repo: Option<String>,
    pub path: Option<String>,
    pub commit: Option<String>,
    pub version: Option<String>,
    pub license: Option<String>,
    pub digest: String,
    #[serde(default)]
    pub modified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct Trial {
    pub revision: String,
    pub session_id: String,
    pub harness_id: String,
    pub task: String,
    pub result: String,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct TrialRequest {
    pub name: String,
    pub revision: String,
    pub harness_id: String,
    pub task: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct TrialStarted {
    pub session_id: String,
    pub turn_id: String,
}

#[derive(Serialize, Deserialize)]
struct Asset {
    #[serde(with = "binary")]
    bytes: Vec<u8>,
    executable: bool,
}

mod binary {
    use super::*;
    pub(super) fn serialize<S: serde::Serializer>(
        bytes: &[u8],
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&STANDARD.encode(bytes))
    }

    pub(super) fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Vec<u8>, D::Error> {
        let value = <&str>::deserialize(deserializer)?;
        STANDARD.decode(value).map_err(serde::de::Error::custom)
    }
}

impl Asset {
    fn text(&self) -> Option<&str> {
        std::str::from_utf8(&self.bytes)
            .ok()
            .filter(|s| !s.contains('\0'))
    }
}

type Files = BTreeMap<String, Asset>;

#[derive(Deserialize, Serialize)]
struct Document {
    #[serde(flatten)]
    summary: DraftSummary,
    id: uuid::Uuid,
    upstream: Option<Upstream>,
    trials: Vec<Trial>,
    files: Files,
}

fn conflict() -> AcpError {
    AcpError::Conflict("The draft or source changed. Open it again before continuing.".into())
}

fn check_name(name: &str) -> Result<()> {
    if !is_valid_skill_name(name)
        || name.ends_with('-')
        || name.contains("--")
        || crate::skills::system::SYSTEM_SKILLS
            .iter()
            .any(|s| s.id == name)
    {
        return Err(invalid("skill-studio-name", name));
    }
    Ok(())
}

fn studio_error(error: impl std::fmt::Display) -> AcpError {
    storage("skill-studio", error)
}

fn private_tempdir() -> tempfile::Builder<'static, 'static> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder.rand_bytes(TRIAL_SUFFIX_LEN);
    builder
}

/// Check the file limits and the implicit directories introduced by all files.
/// The extracted archive must also fit the directory walker's entry budget.
fn check_files(files: &Files) -> Result<()> {
    let mut check = MemberCheck::new();
    let mut folders = BTreeSet::new();
    for (path, file) in files {
        check.file(path, file.bytes.len() as u64)?;
        for (offset, _) in path.match_indices('/') {
            folders.insert(&path[..offset]);
        }
    }
    check.finish(true)?;
    if folders.len() + files.len() > SKILL_TREE_LIMITS.maximum_entries {
        return Err(invalid(
            "skill-package-total-size-limit",
            "Too many directories.",
        ));
    }
    if files.get(MANIFEST).and_then(Asset::text).is_none() {
        return Err(invalid(
            "skill-studio-manifest",
            "SKILL.md must contain UTF-8 text.",
        ));
    }
    Ok(())
}

impl Document {
    /// Content and execute permissions are bound to the preview. An edit during
    /// a trial leaves that result attached to the revision actually tested.
    fn revision(&self) -> String {
        let mut hash = Sha256::new();
        for (path, asset) in &self.files {
            hash.update(path.as_bytes());
            hash.update([0, asset.executable as u8]);
            hash.update((asset.bytes.len() as u64).to_be_bytes());
            hash.update(&asset.bytes);
        }
        format!("{:x}-{}", hash.finalize(), self.id.simple())
    }

    fn manifest(&self) -> &str {
        self.files[MANIFEST].text().expect("checked by check_files")
    }

    fn inspect(&self, file: &str) -> Result<Draft> {
        let asset = self
            .files
            .get(file)
            .ok_or_else(|| AcpError::NotFound(file.into()))?;
        let mut draft = Draft {
            name: self.summary.name.clone(),
            revision: self.summary.revision.clone(),
            description: self.summary.description.clone(),
            manifest: self.manifest().into(),
            file: file.to_owned(),
            content: asset.text().map(str::to_owned),
            files: self.files.keys().cloned().collect(),
            executable: self
                .files
                .iter()
                .filter(|(_, f)| f.executable)
                .map(|(name, _)| name.to_owned())
                .collect(),
            upstream: self.upstream.clone(),
            license: None,
            errors: vec![],
            warnings: vec![],
            trials: self.trials.clone(),
        };
        validation::validate(&self.files, &mut draft);
        Ok(draft)
    }

    fn persist(&mut self, path: &Path, create: bool) -> Result<()> {
        check_files(&self.files)?;
        self.summary.revision = self.revision();
        self.summary.description = parse_skill_frontmatter(self.manifest()).description;
        let bytes = serde_json::to_vec(self).map_err(studio_error)?;
        if bytes.len() as u64 > MAX_DOCUMENT {
            return Err(invalid("skill-studio-size", "Draft too large."));
        }
        atomic_document(path, &bytes, create)
    }

    fn archive(&self) -> Result<Vec<u8>> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (path, asset) in &self.files {
            let options = zip::write::SimpleFileOptions::default()
                .last_modified_time(zip::DateTime::default())
                .compression_method(zip::CompressionMethod::Deflated)
                .unix_permissions(if asset.executable { 0o755 } else { 0o644 });
            writer
                .start_file(path.as_str(), options)
                .map_err(studio_error)?;
            writer.write_all(&asset.bytes).map_err(studio_error)?;
        }
        let bytes = writer.finish().map_err(studio_error)?.into_inner();
        if bytes.len() as u64 > SKILL_PACKAGE_MAX_COMPRESSED_BYTES {
            return Err(invalid(
                "skill-package-total-size-limit",
                "ZIP exceeds the import limit.",
            ));
        }
        Ok(bytes)
    }
}

fn atomic_document(path: &Path, bytes: &[u8], create: bool) -> Result<()> {
    let mut tmp =
        NamedTempFile::new_in(path.parent().ok_or_else(conflict)?).map_err(studio_error)?;
    tmp.write_all(bytes).map_err(studio_error)?;
    tmp.as_file().sync_all().map_err(studio_error)?;
    if create {
        tmp.persist_noclobber(path).map_err(|e| {
            if e.error.kind() == io::ErrorKind::AlreadyExists {
                AcpError::Conflict("A draft or package already exists at this location.".into())
            } else {
                studio_error(e)
            }
        })?;
    } else {
        tmp.persist(path).map_err(studio_error)?;
    }
    Ok(())
}

fn read_document(path: &Path) -> Result<Vec<u8>> {
    match inspect_path(path) {
        PathState::Missing => Err(AcpError::NotFound("Draft not found.".into())),
        PathState::Present(meta) if meta.is_file() && meta.len() <= MAX_DOCUMENT => {
            read_bounded(path, MAX_DOCUMENT)
        }
        _ => Err(invalid("skill-studio-document", "Invalid draft file.")),
    }
}

impl SkillManagement {
    pub(crate) fn studio_root(&self) -> Result<PathBuf> {
        let ledger = resolved_directory(&self.ledger_dir)?;
        let root = ledger.join("studio");
        let managed = resolved_directory(&self.root)?;
        if resolved_directory(&root)? != root
            || root.starts_with(&managed)
            || managed.starts_with(&root)
        {
            return Err(invalid("skill-overlapping-roots", root.display()));
        }
        library::check_store(self, &root)?;
        Ok(root)
    }

    fn document_path(&self, name: &str) -> Result<PathBuf> {
        check_name(name)?;
        Ok(self.studio_root()?.join(format!("{name}.json")))
    }

    fn load_document(&self, name: &str, revision: Option<&str>) -> Result<Document> {
        let path = self.document_path(name)?;
        let doc: Document = serde_json::from_slice(&read_document(&path)?).map_err(studio_error)?;
        check_files(&doc.files)?;
        if doc.summary.name != name
            || doc.summary.revision != doc.revision()
            || revision.is_some_and(|r| r != doc.summary.revision)
        {
            return Err(conflict());
        }
        Ok(doc)
    }

    pub(crate) fn studio_list(&self) -> Result<Vec<DraftSummary>> {
        let root = self.studio_root()?;
        if matches!(inspect_path(&root), PathState::Missing) {
            return Ok(vec![]);
        }
        let mut list = Vec::new();
        for entry in fs::read_dir(&root).map_err(studio_error)? {
            let entry = entry.map_err(studio_error)?;
            let path = entry.path();
            let Some(name) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !entry.file_type().map_err(studio_error)?.is_file()
                || path.extension().is_none_or(|e| e != "json")
                || !is_valid_skill_name(name)
            {
                continue;
            }
            let item: DraftSummary =
                serde_json::from_slice(&read_document(&path)?).map_err(studio_error)?;
            if item.name == name {
                list.push(item);
            }
        }
        list.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(list)
    }

    pub(crate) fn studio(&self, request: StudioRequest) -> Result<Draft> {
        match request {
            StudioRequest::Create {
                name,
                description,
                from,
                revision,
            } => {
                let path = self.document_path(&name)?;
                let ledger = read_ledger(&self.ledger_dir)?;
                if ledger
                    .installs
                    .iter()
                    .any(|row| row.scope.is_global() && row.name == name)
                {
                    return Err(AcpError::Conflict(
                        "Choose a new name for this draft.".into(),
                    ));
                }
                let mut files = Files::new();
                let upstream = if let Some(parent) = from {
                    let row = ledger
                        .installs
                        .iter()
                        .find(|row| row.scope.is_global() && row.name == parent)
                        .ok_or_else(conflict)?;
                    if Some(&row.operation_id) != revision.as_ref()
                        || row.destination_identity != SkillScope::Global.identity(&self.home)
                    {
                        return Err(conflict());
                    }
                    Some(validation::fork(
                        row,
                        ledger.library.get(&parent),
                        &mut files,
                    )?)
                } else {
                    None
                };
                let manifest =
                    validation::new_manifest(&name, description, upstream.as_ref(), &files)?;
                files.insert(
                    MANIFEST.into(),
                    Asset {
                        bytes: manifest.into_bytes(),
                        executable: false,
                    },
                );
                let mut doc = Document {
                    summary: DraftSummary {
                        name,
                        revision: String::new(),
                        description: None,
                    },
                    id: uuid::Uuid::new_v4(),
                    files,
                    upstream,
                    trials: vec![],
                };
                fs::create_dir_all(path.parent().ok_or_else(conflict)?).map_err(studio_error)?;
                doc.persist(&path, true)?;
                doc.inspect(MANIFEST)
            }
            StudioRequest::Open { name, file } => self
                .load_document(&name, None)?
                .inspect(file.as_deref().unwrap_or(MANIFEST)),
            StudioRequest::Save {
                name,
                revision,
                file,
                content,
                executable,
            } => {
                let path = self.document_path(&name)?;
                let mut doc = self.load_document(&name, Some(&revision))?;
                validate_skill_package_path(&file).map_err(|e| invalid(&e.to_string(), &file))?;
                let selected = match content {
                    Some(text) => {
                        if text.contains('\0') {
                            return Err(invalid("skill-studio-file", "Enter UTF-8 text."));
                        }
                        let executable = executable
                            .unwrap_or_else(|| doc.files.get(&file).is_some_and(|f| f.executable));
                        doc.files.insert(
                            file.clone(),
                            Asset {
                                bytes: text.into_bytes(),
                                executable,
                            },
                        );
                        &file
                    }
                    None => {
                        if file == MANIFEST {
                            return Err(invalid("skill-studio-file", "SKILL.md is required."));
                        }
                        doc.files
                            .remove(&file)
                            .ok_or_else(|| AcpError::NotFound(file.clone()))?;
                        MANIFEST
                    }
                };
                doc.persist(&path, false)?;
                doc.inspect(selected)
            }
        }
    }

    pub(crate) fn studio_delete(&self, name: &str, revision: &str) -> Result<()> {
        self.load_document(name, Some(revision))?;
        fs::remove_file(self.document_path(name)?).map_err(studio_error)
    }

    fn validated_document(&self, name: &str, revision: &str) -> Result<Document> {
        let doc = self.load_document(name, Some(revision))?;
        let draft = doc.inspect(MANIFEST)?;
        if !draft.errors.is_empty() {
            return Err(invalid("skill-studio-validation", draft.errors.join("\n")));
        }
        Ok(doc)
    }

    pub(crate) fn studio_trial_path(&self, name: &str, revision: &str) -> Result<TempDir> {
        let doc = self.validated_document(name, revision)?;
        let temp = private_tempdir()
            .prefix(TRIAL_PREFIX)
            .tempdir_in(self.studio_root()?)
            .map_err(studio_error)?;
        // Keep package-supplied configuration out of the harness's working
        // directory. Only the requested draft is referenced in the prompt.
        let package = temp.path().join(name);
        for (path, asset) in doc.files {
            write_member(&package, &path, &asset.bytes, asset.executable)?;
        }
        Ok(temp)
    }

    pub(crate) fn studio_record_trial(&self, name: &str, trial: Trial) -> Result<Draft> {
        let mut doc = self.load_document(name, None)?;
        if !trial.revision.ends_with(&format!("-{}", doc.id.simple())) {
            return Err(conflict());
        }
        doc.trials.retain(|t| t.session_id != trial.session_id);
        doc.trials.insert(0, trial);
        doc.trials.truncate(MAX_TRIALS);
        doc.persist(&self.document_path(name)?, false)?;
        doc.inspect(MANIFEST)
    }

    pub(crate) fn studio_export(&self, name: &str, revision: &str) -> Result<Vec<u8>> {
        self.validated_document(name, revision)?.archive()
    }

    /// A stable package survives deletion of its draft, as library repair and
    /// update checks may still use this exact version as an archive source.
    pub(crate) fn studio_package(&self, name: &str, revision: &str) -> Result<PathBuf> {
        let bytes = self.studio_export(name, revision)?;
        let path = self.studio_root()?.join(format!("{name}-{revision}.zip"));
        if matches!(inspect_path(&path),PathState::Present(meta) if meta.is_file())
            && read_bounded(&path, SKILL_PACKAGE_MAX_COMPRESSED_BYTES)? == bytes
        {
            return Ok(path);
        }
        atomic_document(&path, &bytes, true)?;
        Ok(path)
    }
}

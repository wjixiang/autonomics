//! Offline transport for a lock. Never extract into a workspace or execute
//! anything from the archive. The usual project preview stages another copy.
use super::*;
use std::io::{Cursor, Write};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

pub const MAX_ARCHIVE_BYTES: usize = 64 * 1024 * 1024;
const MAX_EXPANDED_BYTES: u64 = 128 * 1024 * 1024;
const MAX_MEMBERS: usize = 8192;

#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct BundleImport {
    pub bundle_id: String,
    pub lock: SkillLock,
}

pub(super) struct Bundle {
    id: String,
    created: Instant,
    pub(super) root: tempfile::TempDir,
    lock: SkillLock,
}

#[derive(Default)]
pub(in crate::skills::install::library) struct BundleCache(Arc<Mutex<VecDeque<Arc<Bundle>>>>);

impl BundleCache {
    pub(super) fn get(&self, id: &str, lock: &SkillLock) -> Result<Arc<Bundle>> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|b| b.id == id && b.created.elapsed() < PLAN_LIFETIME && &b.lock == lock)
            .cloned()
            .ok_or_else(|| {
                AcpError::Conflict("Bundle expired or lock changed. Import again.".into())
            })
    }
}

fn zip_error(e: impl std::fmt::Display) -> AcpError {
    invalid("skill-bundle", e)
}

fn bounded(count: usize, total: u64) -> Result<()> {
    if count > MAX_MEMBERS || total > MAX_EXPANDED_BYTES {
        return Err(zip_error(
            "Too many entries or expanded content exceeds 128 MiB.",
        ));
    }
    Ok(())
}

fn read_entry(mut member: impl Read, size: u64) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    member
        .by_ref()
        .take(size + 1)
        .read_to_end(&mut buf)
        .map_err(zip_error)?;
    if buf.len() as u64 != size {
        return Err(zip_error("Invalid member length."));
    }
    Ok(buf)
}

fn unpack(bytes: Vec<u8>) -> Result<Bundle> {
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err(zip_error("ZIP exceeds 64 MiB."));
    }
    let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(zip_error)?;
    bounded(zip.len(), 0)?;
    let file = zip.by_name(LOCK_FILE).map_err(zip_error)?;
    let mut total = file.size();
    if total > MAX_LOCK_BYTES {
        return Err(zip_error("Oversized lock."));
    }
    let lock = SkillLock::parse(&read_entry(file, total)?)?;
    let mut checks: BTreeMap<_, _> = lock
        .skills
        .iter()
        .map(|s| (s.name.as_str(), MemberCheck::new()))
        .collect();
    let root = tempfile::tempdir().map_err(zip_error)?;
    let mut seen = BTreeSet::new();
    for index in 0..zip.len() {
        let member = zip.by_index(index).map_err(zip_error)?;
        let path = member.name().map_err(zip_error)?.into_owned();
        let mode = member.unix_mode().unwrap_or(0);
        let kind = mode & 0o170000;
        let dir = path.ends_with('/');
        let key = path.strip_suffix('/').unwrap_or(&path);
        if !seen.insert(key.to_lowercase())
            || member.is_symlink()
            || (dir && member.size() != 0)
            || (kind != 0 && kind != if dir { 0o040000 } else { 0o100000 })
        {
            return Err(zip_error(format!("Duplicate or invalid member: {path}")));
        }
        if path == LOCK_FILE {
            continue;
        }
        let suffix = key
            .strip_prefix("skills/")
            .ok_or_else(|| zip_error(&path))?;
        let (name, relative) = suffix.split_once('/').ok_or_else(|| zip_error(&path))?;
        let check = checks.get_mut(name).ok_or_else(|| zip_error(&path))?;
        let folder = root.path().join(name);
        if dir {
            check.folder(relative)?;
            fs::create_dir_all(folder.join(relative)).map_err(zip_error)?;
        } else {
            let size = member.size();
            check.file(relative, size)?;
            total = total.saturating_add(size);
            bounded(index + 1, total)?;
            let content = read_entry(member, size)?;
            write_member(&folder, relative, &content, mode & 0o111 != 0)?;
        }
    }
    for skill in &lock.skills {
        checks[skill.name.as_str()]
            .finish(true)
            .and_then(|_| skill.verify(&root.path().join(&skill.name)))
            .map_err(|e| zip_error(format!("{}: {e}", skill.name)))?;
    }
    Ok(Bundle {
        root,
        lock,
        id: uuid::Uuid::new_v4().to_string(),
        created: Instant::now(),
    })
}

impl SkillPlans {
    pub(crate) async fn import_bundle(&self, bytes: Vec<u8>) -> Result<BundleImport> {
        let bundle = tokio::task::spawn_blocking(move || unpack(bytes))
            .await
            .map_err(zip_error)??;
        let result = BundleImport {
            lock: bundle.lock.clone(),
            bundle_id: bundle.id.clone(),
        };
        let mut cache = self.bundles.0.lock().unwrap_or_else(|e| e.into_inner());
        while cache.len() >= 4 {
            cache.pop_front();
        }
        cache.push_back(Arc::new(bundle));
        drop(cache);
        let weak = Arc::downgrade(&self.bundles.0);
        tokio::spawn(async move {
            tokio::time::sleep(PLAN_LIFETIME).await;
            if let Some(cache) = weak.upgrade() {
                let _ = tokio::task::spawn_blocking(move || {
                    cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .retain(|b| b.created.elapsed() < PLAN_LIFETIME)
                })
                .await;
            }
        });
        Ok(result)
    }
}

impl SkillManagement {
    pub(crate) fn export_bundle(&self, lock: SkillLock) -> Result<Vec<u8>> {
        let ledger = read_ledger(&self.ledger_dir)?;
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let options =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        let manifest = lock.bytes()?;
        let mut count = 1;
        let mut total = manifest.len() as u64;
        zip.start_file(LOCK_FILE, options).map_err(zip_error)?;
        zip.write_all(&manifest).map_err(zip_error)?;
        for skill in &lock.skills {
            let source = skill.local_source(self, &ledger).ok_or_else(|| {
                zip_error(format!("{}: locked files unavailable locally.", skill.name))
            })?;
            let temp = tempfile::tempdir().map_err(zip_error)?;
            let path = temp.path().join(&skill.name);
            copy_tree(&source, &path, &SKILL_TREE_LIMITS).map_err(zip_error)?;
            skill.verify(&path)?;
            for entry in walkdir::WalkDir::new(&path)
                .min_depth(1)
                .sort_by_file_name()
            {
                let entry = entry.map_err(zip_error)?;
                let relative = portable_relative_path(
                    &entry
                        .path()
                        .strip_prefix(&path)
                        .map_err(zip_error)?
                        .to_string_lossy(),
                );
                let member = format!("skills/{}/{relative}", skill.name);
                count += 1;
                if entry.file_type().is_dir() {
                    bounded(count, total)?;
                    zip.add_directory(member, options).map_err(zip_error)?;
                    continue;
                }
                let bytes = read_bounded(entry.path(), SKILL_PACKAGE_MAX_SINGLE_FILE_BYTES)?;
                total += bytes.len() as u64;
                bounded(count, total)?;
                studio::validate_shareable_file(&relative, &bytes)
                    .map_err(|e| zip_error(format!("{}: {e}", skill.name)))?;
                let mode = if skill.executable.contains(&relative) {
                    0o755
                } else {
                    0o644
                };
                zip.start_file(member, options.unix_permissions(mode))
                    .map_err(zip_error)?;
                zip.write_all(&bytes).map_err(zip_error)?;
            }
        }
        let bytes = zip.finish().map_err(zip_error)?.into_inner();
        if bytes.len() > MAX_ARCHIVE_BYTES {
            return Err(zip_error("ZIP exceeds 64 MiB."));
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn package(extra: &str) -> Vec<u8> {
        let lock = SkillLock::new(vec![LockedSkill {
            name: "example".into(),
            digest: "0".repeat(64),
            version: None,
            executable: vec![],
            github: None,
        }])
        .unwrap();
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default();
        zip.start_file(LOCK_FILE, options).unwrap();
        zip.write_all(&lock.bytes().unwrap()).unwrap();
        zip.start_file("skills/example/SKILL.md", options).unwrap();
        zip.write_all(b"---\nname: example\ndescription: Example\n---\n")
            .unwrap();
        if !extra.is_empty() {
            zip.start_file(extra, options).unwrap();
            zip.write_all(b"unexpected").unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn bundle_checks_the_pin_and_reports_the_affected_package() {
        let error = unpack(package("")).err().unwrap().to_string();
        assert!(
            error.contains("example") && error.contains("differ"),
            "{error}"
        );
    }

    #[test]
    fn bundle_rejects_undeclared_packages_invalid_paths_and_case_collisions() {
        for invalid in [
            "skills/other/asset.txt",
            "skills/example/../asset",
            "skills/example/skill.md",
            "other/A",
        ] {
            let error = unpack(package(invalid)).err().unwrap().to_string();
            assert!(!error.contains("differ"), "{error}");
        }
    }
}

//! Online bibliography snapshots. Restores are built in a new state directory.
use crate::{
    BibBase, BibShared, Error, LiteratureFiles, Result, actor::BibCommand, bib_base::BibCore,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufReader, Read},
    path::{Component, Path, PathBuf},
};
use uuid::Uuid;

const VERSION: u32 = 1;
const DB_FILE: &str = "bib.db";
const MANIFEST: &str = "manifest.json";
const LITERATURE: &str = "literature";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct FileEntry {
    size: u64,
    sha256: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct Manifest {
    version: u32,
    created: String,
    articles: i64,
    files: BTreeMap<String, FileEntry>,
    #[serde(default, skip_serializing_if = "is_manual")]
    scheduled: bool,
}

fn is_manual(scheduled: &bool) -> bool {
    !scheduled
}

#[derive(Debug, Serialize)]
pub struct SnapshotSummary {
    pub id: Uuid,
    pub created: String,
    pub articles: i64,
    pub files: usize,
    pub bytes: u64,
    pub directory: PathBuf,
    pub manifest_sha256: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct SnapshotStamp {
    articles: i64,
    attachments: i64,
}

async fn snapshot_stamp(conn: &turso::Connection) -> Result<SnapshotStamp> {
    let mut rows = conn
        .query(
            "SELECT (SELECT COUNT(*) FROM articles), (SELECT COUNT(*) FROM itemAttachments)",
            (),
        )
        .await?;
    let row = rows
        .next()
        .await?
        .ok_or_else(|| invalid("Cannot read snapshot record counts"))?;
    Ok(SnapshotStamp {
        articles: row.get(0)?,
        attachments: row.get(1)?,
    })
}

fn vacuum_path(path: &Path) -> Option<&str> {
    // The current Turso parser takes the path from a literal without
    // unescaping SQLite's doubled quote. Use private scratch storage
    // when the configured state path contains quotes.
    path.to_str()
        .filter(|path| !path.contains(['\'', '"', '\0']))
}

impl BibCore {
    pub(crate) async fn snapshot_database(&self, destination: &Path) -> Result<SnapshotStamp> {
        let path = vacuum_path(destination).ok_or_else(|| {
            invalid("A quote-free UTF-8 temporary directory is required for snapshotting")
        })?;
        // A read on the writer connection refreshes its view of the WAL after
        // attachment commands that used the actor's other connection.
        let connection = self.write_conn();
        let stamp = snapshot_stamp(&connection).await?;
        connection
            .execute(format!("VACUUM INTO '{path}'"), ())
            .await?;
        Ok(stamp)
    }
}

impl BibBase {
    async fn snapshot_database(&self, destination: PathBuf) -> Result<SnapshotStamp> {
        self.call(|reply| BibCommand::SnapshotDatabase { destination, reply })
            .await
    }
}

fn storage(shared: &BibShared) -> Result<&LiteratureFiles> {
    shared
        .file_storage
        .as_deref()
        .ok_or_else(|| Error::Unknown("Bibliography storage is unavailable".into()))
}

fn managed_root(files: &LiteratureFiles, name: &str) -> Result<PathBuf> {
    let root = files
        .root()
        .parent()
        .ok_or_else(|| Error::Unknown("Literature directory has no state directory".into()))?;
    let path = root.join(name);
    fs::create_dir_all(&path)?;
    require_directory(&path)?;
    Ok(path)
}

fn invalid(message: impl Into<String>) -> Error {
    Error::MetadataConflict(message.into())
}

fn require_directory(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            Error::NotFound(path.display().to_string())
        } else {
            e.into()
        }
    })?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err(invalid("Expected a real snapshot directory"));
    }
    Ok(())
}

fn file_entry(path: &Path) -> Result<FileEntry> {
    let info = fs::symlink_metadata(path)?;
    if !info.is_file() || info.file_type().is_symlink() {
        return Err(invalid(format!(
            "Unsupported snapshot file {}",
            path.display()
        )));
    }
    let mut reader = BufReader::new(fs::File::open(path)?);
    let mut digest = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    let mut size = 0;
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
        size += count as u64;
    }
    Ok(FileEntry {
        size,
        sha256: format!("{:x}", digest.finalize()),
    })
}

fn walk_files(root: &Path, exclude_staging: bool) -> Result<Vec<PathBuf>> {
    require_directory(root)?;
    let mut pending = vec![PathBuf::new()];
    let mut files = Vec::new();
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(root.join(&dir))? {
            let entry = entry?;
            let path = dir.join(entry.file_name());
            if exclude_staging && path == Path::new(".migration") {
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_dir() {
                pending.push(path);
            } else if kind.is_file() {
                files.push(path);
            } else {
                return Err(invalid(format!(
                    "Unsupported file or link {}",
                    path.display()
                )));
            }
        }
    }
    Ok(files)
}

fn copy_file(source: &Path, target: &Path) -> Result<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::copy(source, target)?;
    fs::File::open(target)?.sync_all()?;
    Ok(())
}

fn copy_literature(source: &Path, destination: &Path, exclude_staging: bool) -> Result<()> {
    fs::create_dir_all(destination)?;
    if source.try_exists()? {
        for path in walk_files(source, exclude_staging)? {
            copy_file(&source.join(&path), &destination.join(path))?;
        }
    }
    Ok(())
}

fn inventory(root: &Path) -> Result<BTreeMap<String, FileEntry>> {
    let mut files = BTreeMap::from([(DB_FILE.to_owned(), file_entry(&root.join(DB_FILE))?)]);
    for path in walk_files(&root.join(LITERATURE), false)? {
        let relative = Path::new(LITERATURE).join(path);
        let key = relative
            .to_str()
            .ok_or_else(|| invalid("Non-UTF-8 literature file name"))?
            .replace(std::path::MAIN_SEPARATOR, "/");
        files.insert(key, file_entry(&root.join(relative))?);
    }
    Ok(files)
}

fn require_space(directory: &Path, required: u64) -> Result<()> {
    let available = fs4::available_space(directory)?;
    if available < required {
        return Err(invalid(format!(
            "Insufficient space at {}: need {required} bytes, have {available}",
            directory.display()
        )));
    }
    Ok(())
}

async fn check_database(root: &Path, files: &BTreeMap<String, FileEntry>) -> Result<SnapshotStamp> {
    // Verify a private copy, so Turso's transient WAL files never change the backup.
    let private = tempfile::tempdir()?;
    require_space(
        private.path(),
        files.get(DB_FILE).map_or(0, |entry| entry.size),
    )?;
    let db_path = private.path().join(DB_FILE);
    tokio::fs::copy(root.join(DB_FILE), &db_path).await?;
    let db = turso::Builder::new_local(
        db_path
            .to_str()
            .ok_or_else(|| invalid("Non-UTF-8 temporary directory"))?,
    )
    .build()
    .await?;
    let conn = db.connect()?;
    let mut rows = conn.query("PRAGMA integrity_check", ()).await?;
    if rows
        .next()
        .await?
        .map(|row| row.get::<String>(0))
        .transpose()?
        .as_deref()
        != Some("ok")
        || rows.next().await?.is_some()
    {
        return Err(invalid("Database integrity check failed"));
    }
    drop(rows);
    let mut rows = conn.query("PRAGMA foreign_key_check", ()).await?;
    if rows.next().await?.is_some() {
        return Err(invalid("Snapshot database contains broken relations"));
    }
    drop(rows);
    let local = LiteratureFiles::new(root.join(LITERATURE));
    for sql in [
        "SELECT vfsPath,storageHash FROM itemAttachments WHERE linkMode != 3",
        "SELECT file_path,file_hash FROM fulltexts",
        "SELECT vfsExtractedPath,NULL FROM fulltextItems WHERE vfsExtractedPath IS NOT NULL",
    ] {
        let mut rows = conn.query(sql, ()).await?;
        while let Some(row) = rows.next().await? {
            let address = row
                .get::<Option<String>>(0)?
                .ok_or_else(|| invalid("A file write is incomplete or an attachment is missing"))?;
            let path = local
                .host_path(&address)
                .map_err(|_| invalid(format!("External or invalid original: {address}")))?;
            let relative = path
                .strip_prefix(root)
                .map_err(|_| invalid("File is outside the snapshot"))?;
            let key = relative
                .to_str()
                .ok_or_else(|| invalid("Non-UTF-8 original file name"))?
                .replace(std::path::MAIN_SEPARATOR, "/");
            let entry = files
                .get(&key)
                .ok_or_else(|| invalid(format!("Missing snapshot object: {address}")))?;
            if let Some(digest) = row.get::<Option<String>>(1)?
                && !digest.eq_ignore_ascii_case(&entry.sha256)
            {
                return Err(invalid(format!("Original checksum mismatch: {address}")));
            }
        }
    }
    snapshot_stamp(&conn).await
}

fn read_manifest(path: &Path) -> Result<Manifest> {
    require_directory(path)?;
    let manifest = path.join(MANIFEST);
    let meta = fs::symlink_metadata(&manifest)?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(invalid("Invalid snapshot manifest"));
    }
    let manifest: Manifest = serde_json::from_reader(BufReader::new(fs::File::open(manifest)?))?;
    if manifest.version != VERSION {
        return Err(invalid("Unsupported snapshot format"));
    }
    Ok(manifest)
}

fn summary(id: Uuid, directory: PathBuf, manifest: &Manifest) -> SnapshotSummary {
    SnapshotSummary {
        id,
        directory,
        created: manifest.created.clone(),
        articles: manifest.articles,
        files: manifest.files.len(),
        manifest_sha256: format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(manifest).expect("Manifest is serializable"))
        ),
        bytes: manifest.files.values().map(|f| f.size).sum(),
    }
}

async fn verify_directory(path: &Path, manifest: &Manifest) -> Result<()> {
    let owned = path.to_owned();
    let actual = blocking(move || inventory(&owned)).await?;
    if actual != manifest.files {
        return Err(invalid("Snapshot files differ from the manifest"));
    }
    if check_database(path, &actual).await?.articles != manifest.articles {
        return Err(invalid("Snapshot record count differs from the manifest"));
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| Error::Unknown(error.to_string()))?
}

fn sync_dirs(root: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                sync_dirs(&entry.path())?;
            }
        }
        fs::File::open(root)?.sync_all()?;
    }
    #[cfg(not(unix))]
    let _ = root;
    Ok(())
}

fn clear_database_sidecars(directory: &Path) -> Result<()> {
    // VACUUM INTO checkpoints its output. Only the self-contained
    // database file belongs in the published snapshot.
    let wal = directory.join("bib.db-wal");
    if wal.try_exists()? {
        if fs::metadata(&wal)?.len() != 0 {
            return Err(invalid("Snapshot database has an uncheckpointed WAL"));
        }
        fs::remove_file(wal)?;
    }
    let shm = directory.join("bib.db-shm");
    if shm.try_exists()? {
        fs::remove_file(shm)?;
    }
    Ok(())
}

fn publish(staging: &Path, destination: &Path) -> Result<()> {
    sync_dirs(staging)?;
    fs::rename(staging, destination)?;
    #[cfg(unix)]
    if let Some(parent) = destination.parent() {
        fs::File::open(parent)?.sync_all()?;
    }
    Ok(())
}

fn safe_path(root: &Path, key: &str) -> Result<PathBuf> {
    let key = Path::new(key);
    if key.components().all(|c| matches!(c, Component::Normal(_)))
        && (key == Path::new(DB_FILE) || key.starts_with(LITERATURE))
    {
        Ok(root.join(key))
    } else {
        Err(invalid("Invalid snapshot path"))
    }
}

pub async fn create(shared: &BibShared) -> Result<SnapshotSummary> {
    let shared = shared.clone();
    // The database actor may be completing VACUUM INTO after the HTTP
    // request disconnects. Keep the staging directory alive until it ends.
    tokio::spawn(async move { create_snapshot(&shared, false).await })
        .await
        .map_err(|error| Error::Unknown(error.to_string()))?
}

async fn create_snapshot(shared: &BibShared, scheduled: bool) -> Result<SnapshotSummary> {
    let files = storage(shared)?;
    let root = managed_root(files, "bibliography-backups")?;
    let id = Uuid::new_v4();
    let stage = tempfile::Builder::new()
        .prefix(".pending-")
        .tempdir_in(&root)?;
    let stage_path = stage.path().join("snapshot");
    fs::create_dir(&stage_path)?;
    let barrier = files.freeze_writes().await;
    let source = files.root().to_owned();
    let space_root = root.clone();
    let state = files
        .root()
        .parent()
        .ok_or_else(|| invalid("Missing state directory"))?
        .to_owned();
    let attachment_root = source.clone();
    let database_bytes = blocking(move || {
        let databases = [DB_FILE, "bib.db-wal"]
            .iter()
            .filter_map(|name| fs::metadata(state.join(name)).ok())
            .map(|entry| entry.len())
            .fold(0u64, u64::saturating_add);
        let mut required = databases;
        if attachment_root.try_exists()? {
            for path in walk_files(&attachment_root, true)? {
                required = required.saturating_add(fs::metadata(attachment_root.join(path))?.len());
            }
        }
        require_space(&space_root, required)?;
        Ok(databases)
    })
    .await?;
    let staged_database = stage_path.join(DB_FILE);
    let scratch = if vacuum_path(&staged_database).is_none() {
        Some(tempfile::tempdir()?)
    } else {
        None
    };
    if let Some(scratch) = &scratch {
        require_space(scratch.path(), database_bytes)?;
    }
    let vacuum_database = scratch
        .as_ref()
        .map_or_else(|| staged_database.clone(), |dir| dir.path().join(DB_FILE));
    let expected = shared
        .bib
        .snapshot_database(vacuum_database.clone())
        .await?;
    let destination = stage_path.join(LITERATURE);
    let (stage, barrier) = blocking(move || {
        // Move the guards into the blocking job so a disconnected request
        // cannot release the barrier or remove the staging tree mid-copy.
        if let Some(scratch) = scratch {
            clear_database_sidecars(scratch.path())?;
            copy_file(&vacuum_database, &staged_database)?;
        } else if let Some(directory) = staged_database.parent() {
            clear_database_sidecars(directory)?;
        }
        copy_literature(&source, &destination, true)?;
        Ok((stage, barrier))
    })
    .await?;
    drop(barrier);
    let inventory_path = stage_path.clone();
    let files = blocking(move || inventory(&inventory_path)).await?;
    let actual = check_database(&stage_path, &files).await?;
    if actual != expected {
        return Err(invalid(
            "Database changed while taking the snapshot. Retry after active writes finish.",
        ));
    }
    let manifest = Manifest {
        version: VERSION,
        created: chrono::Utc::now().to_rfc3339(),
        articles: actual.articles,
        files,
        scheduled,
    };
    let path = root.join(id.to_string());
    let output = summary(id, path.clone(), &manifest);
    blocking(move || {
        let mut output = fs::File::create(stage_path.join(MANIFEST))?;
        serde_json::to_writer_pretty(&mut output, &manifest)?;
        output.sync_all()?;
        publish(&stage_path, &path)?;
        drop(stage);
        Ok(())
    })
    .await?;
    Ok(output)
}

#[derive(Debug, Serialize)]
pub struct SnapshotCatalog {
    pub snapshots: Vec<SnapshotSummary>,
    pub unavailable: usize,
}

pub async fn list(shared: &BibShared) -> Result<SnapshotCatalog> {
    let root = managed_root(storage(shared)?, "bibliography-backups")?;
    blocking(move || {
        let mut catalog = SnapshotCatalog {
            snapshots: Vec::new(),
            unavailable: 0,
        };
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            if let Some(id) = entry
                .file_name()
                .to_str()
                .and_then(|name| Uuid::parse_str(name).ok())
            {
                let path = entry.path();
                match read_manifest(&path) {
                    Ok(manifest) => catalog.snapshots.push(summary(id, path, &manifest)),
                    Err(error) => {
                        tracing::warn!(%id, %error, "Cannot list bibliography snapshot");
                        catalog.unavailable += 1;
                    }
                }
            }
        }
        catalog.snapshots.sort_by(|a, b| b.created.cmp(&a.created));
        Ok(catalog)
    })
    .await
}

pub async fn verify(shared: &BibShared, id: Uuid) -> Result<SnapshotSummary> {
    let path = managed_root(storage(shared)?, "bibliography-backups")?.join(id.to_string());
    let manifest = read_manifest(&path)?;
    verify_directory(&path, &manifest).await?;
    Ok(summary(id, path, &manifest))
}

pub async fn restore(
    shared: &BibShared,
    id: Uuid,
    expected_manifest: &str,
) -> Result<SnapshotSummary> {
    let storage = storage(shared)?;
    let source = managed_root(storage, "bibliography-backups")?.join(id.to_string());
    let root = managed_root(storage, "bibliography-restores")?;
    let id = Uuid::new_v4();
    let destination = root.join(id.to_string());
    let manifest = read_manifest(&source)?;
    let verified = summary(id, source.clone(), &manifest);
    if verified.manifest_sha256 != expected_manifest {
        return Err(invalid("Snapshot changed after verification"));
    }
    require_space(
        &root,
        manifest
            .files
            .values()
            .map(|entry| entry.size)
            .fold(0u64, u64::saturating_add),
    )?;
    verify_directory(&source, &manifest).await?;
    let (stage, stage_path, manifest) = blocking(move || {
        let stage = tempfile::Builder::new()
            .prefix(".pending-")
            .tempdir_in(root)?;
        let stage_path = stage.path().join("state");
        fs::create_dir_all(stage_path.join(LITERATURE))?;
        for key in manifest.files.keys() {
            copy_file(&safe_path(&source, key)?, &safe_path(&stage_path, key)?)?;
        }
        Ok((stage, stage_path, manifest))
    })
    .await?;
    verify_directory(&stage_path, &manifest).await?;
    let output = summary(id, destination.clone(), &manifest);
    blocking(move || {
        publish(&stage_path, &destination)?;
        drop(stage);
        Ok(())
    })
    .await?;
    Ok(output)
}

#[derive(Debug, Serialize)]
pub struct MergeRecovery {
    pub directory: PathBuf,
    pub snapshot_id: Uuid,
}

/// Keep a verified backup of the current state and apply the pre-merge image
/// only inside a separately restored copy.
pub async fn recover_merge_copy(shared: &BibShared, operation: &str) -> Result<MergeRecovery> {
    let available = shared
        .bib
        .undo_entries(crate::library_undo::UndoKind::Merge)
        .await?;
    if !available.iter().any(|entry| entry.id == operation) {
        return Err(Error::NotFound(operation.into()));
    }
    let backup = create(shared).await?;
    let copy = restore(shared, backup.id, &backup.manifest_sha256).await?;
    let path = copy.directory.join(DB_FILE);
    let bib = BibBase::open(
        path.to_str()
            .ok_or_else(|| invalid("Invalid recovery database path"))?,
    )
    .await?;
    bib.recover_merge_before_image(operation).await?;
    drop(bib);
    Ok(MergeRecovery {
        directory: copy.directory,
        snapshot_id: backup.id,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotSchedule {
    pub hours: Option<u16>,
    pub keep: usize,
    pub last_attempt: Option<chrono::DateTime<chrono::Utc>>,
    pub last_success: Option<chrono::DateTime<chrono::Utc>>,
    pub error: Option<String>,
}

impl Default for SnapshotSchedule {
    fn default() -> Self {
        Self {
            hours: None,
            keep: 7,
            last_attempt: None,
            last_success: None,
            error: None,
        }
    }
}

fn schedule_path(shared: &BibShared) -> Result<PathBuf> {
    Ok(managed_root(storage(shared)?, "bibliography-backups")?.join("schedule.json"))
}

fn read_schedule(path: &Path) -> Result<SnapshotSchedule> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_file() && !info.file_type().is_symlink() => {
            Ok(serde_json::from_reader(fs::File::open(path)?)?)
        }
        Ok(_) => Err(invalid("Invalid backup schedule file")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(SnapshotSchedule::default())
        }
        Err(error) => Err(error.into()),
    }
}

fn write_schedule(path: &Path, schedule: &SnapshotSchedule) -> Result<()> {
    let root = path
        .parent()
        .ok_or_else(|| invalid("Invalid backup schedule path"))?;
    let mut file = tempfile::NamedTempFile::new_in(root)?;
    serde_json::to_writer_pretty(file.as_file_mut(), schedule)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    #[cfg(unix)]
    fs::File::open(root)?.sync_all()?;
    Ok(())
}

pub async fn schedule(shared: &BibShared) -> Result<SnapshotSchedule> {
    let path = schedule_path(shared)?;
    blocking(move || read_schedule(&path)).await
}

pub async fn configure_schedule(
    shared: &BibShared,
    hours: Option<u16>,
    keep: usize,
) -> Result<SnapshotSchedule> {
    if hours.is_some_and(|hours| !(1..=168).contains(&hours)) || !(1..=90).contains(&keep) {
        return Err(invalid(
            "Backup interval must be 1–168 hours with 1–90 scheduled copies",
        ));
    }
    let _guard = shared.snapshot_schedule.lock().await;
    let path = schedule_path(shared)?;
    blocking(move || {
        let mut schedule = read_schedule(&path)?;
        if schedule.hours != hours {
            schedule.last_attempt = None;
        }
        schedule.hours = hours;
        schedule.keep = keep;
        schedule.error = None;
        write_schedule(&path, &schedule)?;
        Ok(schedule)
    })
    .await
}

/// Wake while the Gateway is running. Installing the application does not
/// enable a schedule or create operating-system tasks.
pub fn start_scheduler(shared: BibShared) {
    if shared.file_storage.is_none()
        || shared
            .snapshot_scheduler
            .swap(true, std::sync::atomic::Ordering::AcqRel)
    {
        return;
    }
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            if let Err(error) = run_due_schedule(&shared).await {
                tracing::warn!(%error,"Could not read or update the scheduled bibliography backup");
            }
        }
    });
}

pub async fn run_due_schedule(shared: &BibShared) -> Result<Option<SnapshotSummary>> {
    let _guard = shared.snapshot_schedule.lock().await;
    let path = schedule_path(shared)?;
    let reader = path.clone();
    let mut state = blocking(move || read_schedule(&reader)).await?;
    let Some(hours) = state.hours else {
        return Ok(None);
    };
    let now = chrono::Utc::now();
    if state
        .last_attempt
        .is_some_and(|last| now < last + chrono::Duration::hours(i64::from(hours)))
    {
        return Ok(None);
    }
    state.last_attempt = Some(now);
    let result = create_snapshot(shared, true).await;
    match &result {
        Ok(snapshot) => {
            state.last_success = Some(chrono::Utc::now());
            let directory = snapshot.directory.clone();
            let keep = state.keep;
            state.error = blocking(move || prune_scheduled(&directory, keep))
                .await
                .err()
                .map(|error| error.to_string());
        }
        Err(error) => state.error = Some(error.to_string()),
    }
    blocking(move || write_schedule(&path, &state)).await?;
    result.map(Some)
}

fn prune_scheduled(current: &Path, keep: usize) -> Result<()> {
    let root = current
        .parent()
        .ok_or_else(|| invalid("Invalid backup directory"))?;
    let mut copies = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.path() == current
            || !entry.file_type()?.is_dir()
            || entry
                .file_name()
                .to_str()
                .and_then(|name| Uuid::parse_str(name).ok())
                .is_none()
        {
            continue;
        }
        if let Ok(manifest) = read_manifest(&entry.path())
            && manifest.scheduled
        {
            copies.push((manifest.created, entry.path()));
        }
    }
    copies.sort_unstable_by(|a, b| b.cmp(a));
    for (_, path) in copies.into_iter().skip(keep.saturating_sub(1)) {
        fs::remove_dir_all(path)?;
    }
    #[cfg(unix)]
    fs::File::open(root)?.sync_all()?;
    Ok(())
}

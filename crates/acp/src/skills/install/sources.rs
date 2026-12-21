//! Resolve sources before taking the installation lock. A GitHub choice pins
//! both its repository revision and its actual directory (which need not be
//! named after the skill). Only selected directories are materialized.

use std::collections::VecDeque;
use std::fs;
use std::sync::atomic::{AtomicI64, Ordering};

use futures::{StreamExt, TryStreamExt, stream};
use tokio::sync::OnceCell;

use super::*;
use crate::skills::frontmatter::{MAX_MARKDOWN_BYTES, frontmatter_bounds};

const PARALLEL_REQUESTS: usize = 8;
const INDEX_BYTES: u64 = 12 * 1024 * 1024;
const MAX_CANDIDATES: usize = 512;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SkillCandidate {
    pub source: SkillInstallSource,
    pub commit: Option<String>,
    #[serde(default)]
    pub tree: Option<String>,
    /// A local tree's content digest omits file modes. Git tree IDs include them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable: Option<Vec<String>>,
    pub name: String,
    pub description: Option<String>,
    pub version: Option<String>,
    #[serde(default)]
    pub selected: bool,
    #[serde(default)]
    pub error: Option<String>,
}

pub fn declared_version(dir: &Path) -> Option<String> {
    version(&local_manifest(dir).ok()?)
}

fn version(markdown: &str) -> Option<String> {
    let text = markdown.trim_start_matches('\u{feff}');
    let (start, end, _) = frontmatter_bounds(text)?;
    let fields = serde_yaml::from_str::<serde_yaml::Mapping>(&text[start..end]).ok()?;
    let value = fields
        .get("metadata")
        .and_then(|meta| meta.get("version"))
        .or_else(|| fields.get("version"))?;
    match value {
        serde_yaml::Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_owned()),
        serde_yaml::Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn candidate(source: SkillInstallSource, dir: &Path, markdown: &str) -> Result<SkillCandidate> {
    let (name, description) = skill_manifest_identity(dir, markdown)?;
    Ok(SkillCandidate {
        source,
        name,
        description,
        version: version(markdown),
        tree: None,
        executable: None,
        commit: None,
        selected: false,
        error: None,
    })
}

fn unavailable(source: SkillInstallSource, dir: &Path, error: AcpError) -> SkillCandidate {
    SkillCandidate {
        source,
        name: dir
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        description: None,
        version: None,
        tree: None,
        executable: None,
        commit: None,
        selected: false,
        error: Some(error.to_string()),
    }
}

fn with_local<T>(source: &SkillInstallSource, read: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    match source {
        SkillInstallSource::LocalDir { path } => {
            if !matches!(inspect_path(path), PathState::Present(meta) if meta.is_dir()) {
                return Err(invalid("skill-package-directory-required", path.display()));
            }
            read(path)
        }
        SkillInstallSource::Archive { path } => {
            if !matches!(inspect_path(path), PathState::Present(meta) if meta.is_file()) {
                return Err(invalid("skill-package-archive-required", path.display()));
            }
            let tmp = tempfile::tempdir().map_err(|err| storage("skill-package-extract", err))?;
            let extracted = extract_archive(path, tmp.path(), true)?;
            read(&select_skill_folder(&extracted, None)?)
        }
        _ => Err(invalid(
            "skill-install-ingress-invalid",
            "Expected an external source",
        )),
    }
}

fn local_manifest(dir: &Path) -> Result<String> {
    let path = dir.join("SKILL.md");
    if !matches!(inspect_path(&path), PathState::Present(meta) if meta.is_file()) {
        return Err(invalid(
            "skill-package-skill-markdown-required",
            dir.display(),
        ));
    }
    let bytes = read_bounded(&path, SKILL_PACKAGE_MAX_SINGLE_FILE_BYTES)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn local_candidates(source: SkillInstallSource) -> Result<Vec<SkillCandidate>> {
    with_local(&source, |dir| {
        if matches!(source, SkillInstallSource::Archive { .. }) || dir.join("SKILL.md").exists() {
            return Ok(vec![candidate(source.clone(), dir, &local_manifest(dir)?)?]);
        }
        let skills = dir.join("skills");
        let root = match inspect_path(&skills) {
            PathState::Present(meta) if meta.is_dir() => &skills,
            _ => dir,
        };
        let mut items = Vec::new();
        for entry in walkdir::WalkDir::new(root).min_depth(1).max_depth(1) {
            let entry = entry.map_err(|err| invalid("skill-package-source-unreadable", err))?;
            let path = entry.path();
            if entry.file_type().is_dir() && path.join("SKILL.md").exists() {
                if items.len() >= MAX_CANDIDATES {
                    return Err(invalid("skill-index-limit", "Specify a skill directory"));
                }
                let child = SkillInstallSource::LocalDir {
                    path: path.to_owned(),
                };
                items.push(
                    local_manifest(path)
                        .and_then(|markdown| candidate(child.clone(), path, &markdown))
                        .unwrap_or_else(|err| unavailable(child, path, err)),
                );
            }
        }
        items.sort_by(|a, b| a.name.cmp(&b.name));
        if items.is_empty() {
            return Err(invalid(
                "skill-package-skill-markdown-required",
                dir.display(),
            ));
        }
        Ok(items)
    })
}

#[derive(Debug)]
struct Github {
    repo: String,
    path: Option<String>,
    reference: Option<String>,
    requested: Vec<String>,
}

fn invalid_source() -> AcpError {
    invalid(
        "skill-download-repository-invalid",
        "Use owner/repo or an HTTPS GitHub repository URL",
    )
}

impl Github {
    fn parse(input: &str, path: Option<String>, reference: Option<String>) -> Result<Self> {
        // A small input grammar, never a shell command. In particular do not
        // silently accept flags that would change scope, targets or ownership.
        let input = input.trim();
        if input.contains(['\n', '\r', '|', '&', ';', '`', '$', '<', '>', '\\']) {
            return Err(invalid_source());
        }
        let mut requested = Vec::new();
        let mut pin = None;
        let words = input.split_whitespace().collect::<Vec<_>>();
        let spec = match words.as_slice() {
            [spec] => *spec,
            ["npx", "skills", "add", spec, args @ ..] => {
                for pair in args.chunks(2) {
                    let ["--skill", name] = pair else {
                        return Err(invalid_source());
                    };
                    requested.push((*name).to_owned());
                }
                *spec
            }
            ["gh", "skill", "install", spec, args @ ..] => {
                let tail = if let [name, rest @ ..] = args
                    && !name.starts_with('-')
                {
                    requested.push((*name).to_owned());
                    rest
                } else {
                    args
                };
                match tail {
                    [] => {}
                    ["--pin", value] => pin = Some((*value).to_owned()),
                    _ => return Err(invalid_source()),
                }
                *spec
            }
            _ => return Err(invalid_source()),
        };
        if requested.iter().any(|name| !is_valid_skill_name(name)) {
            return Err(invalid_source());
        }
        let spec = spec.trim_end_matches('/');
        let url = spec
            .strip_prefix("https://github.com/")
            .or_else(|| spec.strip_prefix("https://www.github.com/"));
        let mut parts = url.unwrap_or(spec).split('/');
        let owner = parts.next().ok_or_else(invalid_source)?;
        let repo = parts.next().ok_or_else(invalid_source)?;
        let repo = repo.strip_suffix(".git").unwrap_or(repo);
        for field in [owner, repo] {
            if field.is_empty()
                || matches!(field, "." | "..")
                || !field
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
            {
                return Err(invalid_source());
            }
        }
        let mut inline_path = None;
        if let Some(kind) = parts.next() {
            if url.is_none() || !matches!(kind, "tree" | "blob") || pin.is_some() {
                return Err(invalid_source());
            }
            let revision = parts.next().ok_or_else(invalid_source)?;
            let tail = parts.collect::<Vec<_>>().join("/");
            let tail = if kind == "blob" {
                match tail.as_str() {
                    "SKILL.md" => "",
                    path => path.strip_suffix("/SKILL.md").ok_or_else(invalid_source)?,
                }
            } else {
                &tail
            };
            pin = Some(revision.to_owned());
            if !tail.is_empty() {
                inline_path = Some(tail.to_owned());
            }
        }
        let path = path.or(inline_path);
        if let Some(relative) = &path {
            validate_skill_package_path(relative)
                .map_err(|_| invalid("skill-package-path-invalid", relative))?;
        }
        let reference = reference.or(pin);
        if let Some(value) = &reference
            && (value.len() > 255
                || value.starts_with('-')
                || value.contains("..")
                || value.split('/').any(|part| part.is_empty() || part == ".")
                || !value
                    .chars()
                    .all(|c| c.is_alphanumeric() || "-_/.".contains(c)))
        {
            return Err(invalid_source());
        }
        Ok(Self {
            repo: format!("{owner}/{repo}"),
            path,
            reference,
            requested,
        })
    }

    fn api(&self, resource: &str, id: &str) -> reqwest::Url {
        let mut url = reqwest::Url::parse("https://api.github.com/repos/").unwrap();
        url.path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .extend(self.repo.split('/'))
            .extend(resource.split('/'))
            .push(id);
        url
    }

    async fn commit(&self) -> Result<String> {
        let reference = self.reference.as_deref().unwrap_or("HEAD");
        if is_sha(reference) {
            return Ok(reference.to_ascii_lowercase());
        }
        #[derive(Deserialize)]
        struct Revision {
            sha: String,
        }
        let bytes = download(self.api("commits", reference), INDEX_BYTES).await?;
        let result: Revision =
            serde_json::from_slice(&bytes).map_err(|err| storage("skill-github-revision", err))?;
        if !is_sha(&result.sha) {
            return Err(invalid_source());
        }
        Ok(result.sha)
    }

    async fn read_tree(&self, sha: &str, recursive: bool) -> Result<Tree> {
        let mut url = self.api("git/trees", sha);
        if recursive {
            url.set_query(Some("recursive=1"));
        }
        let bytes = download(url, INDEX_BYTES).await?;
        serde_json::from_slice(&bytes).map_err(|err| storage("skill-github-tree", err))
    }

    async fn index(&self, commit: &str) -> Result<Arc<Tree>> {
        // Share in-flight requests and immutable indexes between concurrent
        // previews. Branches and tags are always resolved anew on update.
        let key = (self.repo.clone(), commit.to_owned());
        let cell = {
            let mut cache = INDEXES
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some((_, existing)) = cache.iter().find(|(id, _)| id == &key) {
                existing.clone()
            } else {
                let cell = Arc::new(OnceCell::new());
                cache.push_front((key, cell.clone()));
                cache.truncate(4);
                cell
            }
        };
        let result = cell
            .get_or_try_init(|| async { self.read_tree(commit, true).await.map(Arc::new) })
            .await?;
        if !result.truncated {
            return Ok(result.clone());
        }

        // A truncated tree may be missing just one asset. Re-read the
        // requested directory in isolation; never publish a partial tree.
        let directory = self.path.as_deref().unwrap_or("skills");
        let mut sha = commit.to_owned();
        for part in directory.split('/') {
            let level = self.read_tree(&sha, false).await?;
            sha = level
                .tree
                .into_iter()
                .find(|entry| entry.path == part && entry.mode == "040000" && is_sha(&entry.sha))
                .ok_or_else(|| {
                    invalid(
                        "skill-index-incomplete",
                        "Specify the exact skill directory",
                    )
                })?
                .sha;
        }
        let mut subtree = self.read_tree(&sha, true).await?;
        if subtree.truncated {
            return Err(invalid(
                "skill-index-incomplete",
                "Specify a smaller directory",
            ));
        }
        for entry in &mut subtree.tree {
            entry.path = format!("{directory}/{}", entry.path);
        }
        subtree.tree.push(Member {
            path: directory.to_owned(),
            sha,
            mode: "040000".into(),
            size: None,
        });
        Ok(Arc::new(subtree))
    }

    async fn raw(&self, commit: &str, entry: &Member) -> Result<Vec<u8>> {
        let size = entry.regular_size()?;
        let mut url = reqwest::Url::parse("https://raw.githubusercontent.com/").unwrap();
        url.path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .extend(self.repo.split('/'))
            .push(commit)
            .extend(entry.path.split('/'));
        let bytes = download(url, size).await?;
        if bytes.len() as u64 != size
            || bytes.starts_with(b"version https://git-lfs.github.com/spec/v1")
        {
            return Err(invalid("skill-package-incomplete", &entry.path));
        }
        Ok(bytes)
    }

    async fn candidates(&self, commit: &str, updating: bool) -> Result<Vec<SkillCandidate>> {
        let tree = self.index(commit).await?;
        let manifests = tree.manifests(self.path.as_deref(), updating)?;
        let tree = tree.as_ref();
        let tasks = manifests
            .into_iter()
            .map(|(dir, entry)| async move {
                let source = SkillInstallSource::GitHub {
                    repo: self.repo.clone(),
                    path: (!dir.is_empty()).then(|| dir.to_owned()),
                    reference: self.reference.clone(),
                };
                let folder = Path::new(if dir.is_empty() {
                    self.repo.as_str()
                } else {
                    dir
                });
                let result = async {
                    if let Some(mut item) = tree.cached(dir) {
                        item.source = source.clone();
                        item.selected = self.requested.contains(&item.name);
                        return Ok(item);
                    }
                    let tree_id = tree.id(dir)?;
                    if entry.regular_size()? > MAX_MARKDOWN_BYTES {
                        return Err(invalid("skill-index-manifest-limit", &entry.path));
                    }
                    let bytes = self.raw(commit, entry).await?;
                    let mut item =
                        candidate(source.clone(), folder, &String::from_utf8_lossy(&bytes))?;
                    item.tree = Some(tree_id.to_owned());
                    item.commit = Some(commit.to_owned());
                    tree.remember(dir, &item);
                    item.selected = self.requested.contains(&item.name);
                    Ok(item)
                }
                .await;
                result.unwrap_or_else(|err| unavailable(source, folder, err))
            })
            .collect::<Vec<_>>();
        let mut items = stream::iter(tasks)
            .buffered(PARALLEL_REQUESTS)
            .collect::<Vec<_>>()
            .await;
        if items.iter().all(|item| item.error.is_some()) {
            return Err(invalid(
                "skill-index-no-valid-skills",
                items[0].error.as_deref().unwrap_or_default(),
            ));
        }
        for name in &self.requested {
            if !items.iter().any(|item| &item.name == name && item.selected) {
                return Err(invalid("skill-index-selection-missing", name));
            }
        }
        items.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(items)
    }
}

fn is_sha(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

static CLIENT: LazyLock<Result<reqwest::Client>> = LazyLock::new(|| {
    reqwest::Client::builder()
        .user_agent(concat!("autonomics-acp/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(25))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|err| storage("skill-download-client", err))
});

// The tree index and commit lookups share GitHub's anonymous API quota.
// Do not turn an exhausted quota into one failed request per installed skill.
static API_RETRY_AT: AtomicI64 = AtomicI64::new(0);

fn retry_at(headers: &reqwest::header::HeaderMap, now: i64) -> Option<i64> {
    let seconds = |name: &str| headers.get(name)?.to_str().ok()?.parse::<i64>().ok();
    seconds("retry-after")
        .and_then(|s| now.checked_add(s))
        .or_else(|| {
            (seconds("x-ratelimit-remaining") == Some(0))
                .then(|| seconds("x-ratelimit-reset"))
                .flatten()
        })
        .filter(|at| *at > now && *at <= now + 86400)
}

fn rate_limit_error(until: i64) -> AcpError {
    let date = chrono::DateTime::from_timestamp(until, 0).unwrap_or_default();
    AcpError::Protocol(format!(
        "GitHub API rate limit reached. Retry after {} or select a local skill folder.",
        date.format("%Y-%m-%d %H:%M:%S UTC")
    ))
}

async fn download(url: reqwest::Url, limit: u64) -> Result<Vec<u8>> {
    let api = url.host_str() == Some("api.github.com");
    let until = API_RETRY_AT.load(Ordering::Relaxed);
    if api && until > chrono::Utc::now().timestamp() {
        return Err(rate_limit_error(until));
    }
    let client = CLIENT.as_ref().map_err(Clone::clone)?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|err| storage("skill-download-failed", err))?;
    if api
        && matches!(response.status().as_u16(), 403 | 429)
        && let Some(at) = retry_at(response.headers(), chrono::Utc::now().timestamp())
    {
        API_RETRY_AT.fetch_max(at, Ordering::Relaxed);
        return Err(rate_limit_error(at));
    }
    if !response.status().is_success() {
        return Err(AcpError::Protocol(format!(
            "GitHub returned {} for {}",
            response.status(),
            response.url()
        )));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| storage("skill-download-failed", err))?
    {
        if (bytes.len() + chunk.len()) as u64 > limit {
            return Err(invalid("skill-download-size-limit", response.url()));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

type IndexEntry = ((String, String), Arc<OnceCell<Arc<Tree>>>);
static INDEXES: LazyLock<Mutex<VecDeque<IndexEntry>>> = LazyLock::new(Mutex::default);

#[derive(Deserialize)]
struct Member {
    path: String,
    sha: String,
    mode: String,
    size: Option<u64>,
}

impl Member {
    fn regular_size(&self) -> Result<u64> {
        if !matches!(self.mode.as_str(), "100644" | "100755") {
            return Err(invalid("skill-package-link", &self.path));
        }
        self.size
            .ok_or_else(|| invalid("skill-package-incomplete", &self.path))
    }
}

#[derive(Deserialize)]
struct Tree {
    sha: String,
    tree: Vec<Member>,
    truncated: bool,
    #[serde(skip)]
    metadata: Mutex<BTreeMap<String, SkillCandidate>>,
}

impl Tree {
    // The tree is keyed by immutable repo + commit. Only cache successful
    // manifest reads, so transient failures can be retried on refresh.
    fn cached(&self, path: &str) -> Option<SkillCandidate> {
        self.metadata
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(path)
            .cloned()
    }

    fn remember(&self, path: &str, item: &SkillCandidate) {
        if item
            .description
            .as_ref()
            .is_some_and(|text| text.len() > 8192)
            || item.version.as_ref().is_some_and(|text| text.len() > 128)
        {
            return;
        }
        let mut metadata = self
            .metadata
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if metadata.len() < MAX_CANDIDATES {
            metadata.insert(path.to_owned(), item.clone());
        }
    }

    fn id(&self, path: &str) -> Result<&str> {
        if path.is_empty() {
            return Ok(&self.sha);
        }
        validate_skill_package_path(path)
            .map_err(|_| invalid("skill-package-path-invalid", path))?;
        self.tree
            .iter()
            .find(|entry| entry.path == path && entry.mode == "040000")
            .map(|entry| entry.sha.as_str())
            .ok_or_else(|| invalid("skill-index-missing-path", path))
    }

    fn manifests(&self, directory: Option<&str>, exact: bool) -> Result<Vec<(&str, &Member)>> {
        let mut items = Vec::new();
        for entry in &self.tree {
            let (dir, file) = entry
                .path
                .rsplit_once('/')
                .unwrap_or(("", entry.path.as_str()));
            if file != "SKILL.md" {
                continue;
            }
            let include = if exact || directory.is_some() {
                dir == directory.unwrap_or_default()
            } else {
                dir.is_empty()
                    || dir
                        .strip_prefix("skills/")
                        .is_some_and(|name| !name.contains('/'))
                    || !dir.contains('/') && !dir.starts_with('.')
            };
            if include {
                items.push((dir, entry));
            }
        }
        match items.len() {
            0 => Err(invalid(
                "skill-package-skill-markdown-required",
                directory.unwrap_or("repository"),
            )),
            n if n > MAX_CANDIDATES => {
                Err(invalid("skill-index-limit", "Specify a skill directory"))
            }
            _ => Ok(items),
        }
    }

    fn package(&self, path: &str) -> Result<Vec<(&str, &Member)>> {
        let mut check = MemberCheck::new();
        let mut files = Vec::new();
        let prefix = if path.is_empty() {
            String::new()
        } else {
            format!("{path}/")
        };
        for entry in &self.tree {
            let Some(relative) = entry.path.strip_prefix(&prefix) else {
                continue;
            };
            if entry.mode == "040000" {
                check.folder(relative)?;
            } else {
                check.file(relative, entry.regular_size()?)?;
                files.push((relative, entry));
            }
        }
        check.finish(true)?;
        if !files.iter().any(|(file, _)| *file == "SKILL.md") {
            return Err(invalid("skill-package-skill-markdown-required", path));
        }
        Ok(files)
    }
}

/// Resolve a repository, folder or archive without touching any provider paths.
pub async fn resolve(source: SkillInstallSource) -> Result<Vec<SkillCandidate>> {
    let mut items = match source {
        SkillInstallSource::GitHub {
            repo,
            path,
            reference,
        } => {
            let gh = Github::parse(&repo, path, reference)?;
            let commit = gh.commit().await?;
            gh.candidates(&commit, false).await?
        }
        source => tokio::task::spawn_blocking(move || local_candidates(source))
            .await
            .map_err(|err| storage("skill-index-local", err))??,
    };
    if let [item] = &mut items[..]
        && item.error.is_none()
    {
        item.selected = true;
    }
    Ok(items)
}

/// One result per installed source, in request order. An error on one
/// repository or a moved directory must not mask unrelated updates.
pub async fn resolve_updates(sources: Vec<SkillInstallSource>) -> Vec<Result<SkillCandidate>> {
    let mut revisions = BTreeMap::new();
    let tasks = sources.into_iter().map(|source| {
        let revision = if let SkillInstallSource::GitHub {
            repo, reference, ..
        } = &source
        {
            revisions
                .entry((repo.clone(), reference.clone()))
                .or_insert_with(|| Arc::new(OnceCell::new()))
                .clone()
        } else {
            Arc::new(OnceCell::new())
        };
        async move {
            if let SkillInstallSource::GitHub {
                repo,
                path,
                reference,
            } = source
            {
                let gh = Github::parse(&repo, path, reference)?;
                let commit = revision
                    .get_or_init(|| gh.commit())
                    .await
                    .as_ref()
                    .map_err(Clone::clone)?;
                let candidates = gh.candidates(commit, true).await?;
                return candidates.into_iter().next().ok_or_else(invalid_source);
            }
            tokio::task::spawn_blocking(move || {
                with_local(&source, |dir| {
                    let mut item = candidate(source.clone(), dir, &local_manifest(dir)?)?;
                    item.tree = Some(package_digest(dir)?);
                    item.executable = Some(executable_files(dir)?);
                    Ok(item)
                })
            })
            .await
            .map_err(|err| storage("skill-index-local", err))?
        }
    });
    stream::iter(tasks)
        .buffered(PARALLEL_REQUESTS)
        .collect()
        .await
}

fn package_digest(dir: &Path) -> Result<String> {
    let result = digest_tree(dir, false, &SKILL_TREE_LIMITS)
        .map_err(|err| invalid("skill-package-content", err))?;
    check_folder_paths(dir)?;
    Ok(result.digest)
}

/// Called after a bounded tree walk, with the same semantics as copy_tree.
#[cfg(unix)]
pub(super) fn executable_files(root: &Path) -> Result<Vec<String>> {
    use std::os::unix::fs::PermissionsExt;

    let mut paths = Vec::new();
    for entry in walkdir::WalkDir::new(root).follow_root_links(false) {
        let entry = entry.map_err(|e| storage("skill-mode", e))?;
        if entry.file_type().is_file()
            && entry
                .metadata()
                .map_err(|e| storage("skill-mode", e))?
                .permissions()
                .mode()
                & 0o111
                != 0
        {
            paths.push(
                entry
                    .path()
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
            );
        }
    }
    paths.sort();
    Ok(paths)
}

#[cfg(not(unix))]
pub(super) fn executable_files(_root: &Path) -> Result<Vec<String>> {
    Ok(Vec::new())
}

/// All materialization happens under a caller-owned temporary directory.
pub async fn fetch(item: &SkillCandidate, destination: &Path) -> Result<()> {
    if !is_valid_skill_name(&item.name) || item.error.is_some() {
        return Err(invalid("skill-package-skill-name-invalid", &item.name));
    }
    let SkillInstallSource::GitHub {
        repo,
        path,
        reference,
    } = &item.source
    else {
        let item = item.clone();
        let target = destination.to_owned();
        return tokio::task::spawn_blocking(move || {
            with_local(&item.source, |dir| {
                let expected = package_digest(dir)?;
                let modes = executable_files(dir)?;
                if item.commit.is_some()
                    || item
                        .executable
                        .as_ref()
                        .is_some_and(|files| files != &modes)
                    || item.tree.as_ref().is_some_and(|digest| digest != &expected)
                {
                    return Err(invalid("skill-source-revision-changed", dir.display()));
                }
                if read_skill_identity(dir)?.0 != item.name {
                    return Err(invalid("skill-source-name-changed", dir.display()));
                }
                let copied = copy_tree(dir, &target, &SKILL_TREE_LIMITS)
                    .map_err(|err| storage("skill-package-copy", err))?;
                if copied.digest != expected
                    || !executable_files(&target).is_ok_and(|files| files == modes)
                {
                    let _ = remove_tree(&target);
                    return Err(AcpError::Conflict("The skill changed while copying".into()));
                }
                Ok(())
            })
        })
        .await
        .map_err(|err| storage("skill-package-copy", err))?;
    };
    let gh = Github::parse(repo, path.clone(), reference.clone())?;
    let commit = item
        .commit
        .as_deref()
        .filter(|sha| is_sha(sha))
        .ok_or_else(invalid_source)?;
    if item.executable.is_some()
        || &gh.repo != repo
        || gh.reference != *reference
        || gh.path != *path
        || reference
            .as_deref()
            .is_some_and(|s| is_sha(s) && !s.eq_ignore_ascii_case(commit))
    {
        return Err(invalid_source());
    }
    let directory = path.as_deref().unwrap_or_default();
    let tree = gh.index(commit).await?;
    if item.tree.as_deref() != Some(tree.id(directory)?) {
        return Err(invalid("skill-source-revision-changed", directory));
    }
    let files = tree.package(directory)?;
    let tasks = files
        .into_iter()
        .map(|(relative, entry)| {
            let gh = &gh;
            async move {
                let bytes = gh.raw(commit, entry).await?;
                Ok::<_, AcpError>((relative.to_owned(), bytes, entry.mode == "100755"))
            }
        })
        .collect::<Vec<_>>();
    let blobs = stream::iter(tasks)
        .buffer_unordered(PARALLEL_REQUESTS)
        .try_collect::<Vec<_>>()
        .await?;
    let target = destination.to_owned();
    let name = item.name.clone();
    tokio::task::spawn_blocking(move || {
        fs::create_dir(&target).map_err(|err| storage("skill-package-stage", err))?;
        let result = (|| {
            for (path, bytes, executable) in blobs {
                write_member(&target, &path, &bytes, executable)?;
            }
            let markdown = read_skill_manifest(&target)?;
            let origin = Path::new(gh.path.as_deref().unwrap_or(&gh.repo));
            if skill_manifest_identity(origin, &markdown)?.0 != name {
                return Err(invalid("skill-source-name-changed", origin.display()));
            }
            package_digest(&target)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = remove_tree(&target);
        }
        result
    })
    .await
    .map_err(|err| storage("skill-package-stage", err))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_exhaustion_includes_a_retry_time_and_does_not_mask_other_denials() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert("x-ratelimit-reset", "2000".parse().unwrap());
        assert_eq!(retry_at(&headers, 1800), None);
        headers.insert("x-ratelimit-remaining", "0".parse().unwrap());
        assert_eq!(retry_at(&headers, 1800), Some(2000));
        assert_eq!(retry_at(&headers, 2001), None);
        headers.insert("retry-after", "60".parse().unwrap());
        assert_eq!(retry_at(&headers, 1800), Some(1860));
        assert!(rate_limit_error(2000).to_string().contains("00:33:20 UTC"));
    }

    #[test]
    fn parse_only_supported_sources_and_flags() {
        let parse = |text| Github::parse(text, None, None);
        let npx = parse("npx skills add team/repo/ --skill first --skill second").unwrap();
        assert_eq!(npx.repo, "team/repo");
        assert_eq!(npx.requested, ["first", "second"]);
        let gh = parse("gh skill install team/repo demo --pin v1.2").unwrap();
        assert_eq!(gh.reference.as_deref(), Some("v1.2"));
        assert_eq!(gh.requested, ["demo"]);
        let direct = parse("https://github.com/team/repo/tree/main/skills/real_dir").unwrap();
        assert_eq!(direct.path.as_deref(), Some("skills/real_dir"));
        assert_eq!(direct.reference.as_deref(), Some("main"));
        let manifest = parse("https://github.com/team/repo/blob/v1/skills/demo/SKILL.md").unwrap();
        assert_eq!(manifest.path.as_deref(), Some("skills/demo"));
        assert_eq!(manifest.reference.as_deref(), Some("v1"));
        for input in [
            "https://example.com/team/repo",
            "team/..",
            "file:///tmp/package",
            "https://github.com/team/repo/tree/main/../skills/x",
            "https://github.com/team/repo/blob/main/skills/demo/NOTSKILL.md",
            "gh skill install team/repo --force",
            "npx skills add team/repo -g",
            "npx skills add team/repo && pwd",
            "gh skill install team/repo\nls",
        ] {
            assert!(parse(input).is_err(), "{input}");
        }
    }

    #[test]
    fn check_only_the_exact_selected_subtree_and_never_follow_links() {
        let file = |path: &str, mode: &str, size| Member {
            path: path.to_owned(),
            mode: mode.to_owned(),
            size: Some(size),
            sha: "sample".into(),
        };
        let mut tree = Tree {
            sha: "tree".into(),
            truncated: false,
            metadata: Mutex::default(),
            tree: vec![
                file(
                    "docs/large.gif",
                    "100644",
                    SKILL_PACKAGE_MAX_TOTAL_BYTES * 2,
                ),
                file("skills/demo/SKILL.md", "100644", 1024),
                file("skills/demo/script", "100755", 100),
                file("skills/demo-extra/SKILL.md", "100644", 256),
                file("skills/demo-extra/link", "120000", 8),
            ],
        };
        assert_eq!(tree.manifests(None, false).unwrap().len(), 2);
        assert_eq!(tree.package("skills/demo").unwrap().len(), 2);
        assert!(tree.package("skills/demo-extra").is_err());
        tree.tree.push(file("skills/demo/../escape", "100644", 1));
        assert!(tree.package("skills/demo").is_err());
    }

    #[tokio::test]
    async fn resolving_a_known_github_subdirectory_returns_only_its_declared_skill() {
        let repo = "test/example";
        let commit = "a".repeat(40);
        let dir = "skills/my_skill";
        let tree: Tree = serde_json::from_value(serde_json::json!({
            "sha": "root", "truncated": false, "tree": [
                {"path":"skills/my_skill/SKILL.md", "sha":"1", "mode":"100644", "size":30},
                {"path":"skills/other/SKILL.md", "sha":"2", "mode":"100644", "size":30}
            ]
        }))
        .unwrap();
        let source = SkillInstallSource::GitHub {
            repo: repo.into(),
            path: Some(dir.into()),
            reference: Some(commit.clone()),
        };
        let mut item =
            candidate(source.clone(), Path::new(dir), "---\nname: my-skill\n---\n").unwrap();
        item.commit = Some(commit.clone());
        item.tree = Some("subtree".into());
        tree.remember(dir, &item);
        INDEXES.lock().unwrap().push_front((
            (repo.into(), commit.clone()),
            Arc::new(OnceCell::new_with(Some(Arc::new(tree)))),
        ));
        item.selected = true;
        assert_eq!(resolve(source).await.unwrap(), [item.clone()]);
        let from_url = SkillInstallSource::GitHub {
            repo: format!("https://github.com/{repo}/tree/{commit}/{dir}"),
            path: None,
            reference: None,
        };
        assert_eq!(resolve(from_url).await.unwrap(), [item]);
    }

    #[tokio::test]
    async fn one_invalid_skill_does_not_block_its_sibling_or_its_updates() {
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("repo");
        for (dir, name) in [("demo_skill", "demo-skill"), ("bad", "../bad")] {
            let folder = source.join("skills").join(dir);
            fs::create_dir_all(&folder).unwrap();
            fs::write(
                folder.join("SKILL.md"),
                format!("---\nname: {name}\ndescription: Read\nmetadata:\n  version: '1.8'\n---\n"),
            )
            .unwrap();
        }
        let items = resolve(SkillInstallSource::LocalDir { path: source })
            .await
            .unwrap();
        assert_eq!(items.len(), 2);
        assert!(items[0].error.is_some());
        let item = &items[1];
        assert_eq!(item.name, "demo-skill");
        assert_eq!(item.version.as_deref(), Some("1.8"));
        let target = tmp.path().join("staged");
        let mut forged = item.clone();
        forged.commit = Some("a".repeat(40));
        assert!(fetch(&forged, &target).await.is_err());
        assert!(!target.exists());
        fetch(item, &target).await.unwrap();
        let checks = resolve_updates(vec![item.source.clone()]).await;
        assert_eq!(
            checks[0].as_ref().unwrap().tree,
            Some(package_digest(&target).unwrap())
        );
        fs::write(tmp.path().join("repo/skills/demo_skill/changed"), "later").unwrap();
        let stale = tmp.path().join("stale");
        assert!(fetch(checks[0].as_ref().unwrap(), &stale).await.is_err());
        assert!(!stale.exists());
    }

    #[tokio::test]
    async fn archived_manifests_and_assets_are_checked_again_on_update() {
        use std::io::Write;

        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("skill.zip");
        let mut zip = zip::ZipWriter::new(fs::File::create(&path).unwrap());
        for (name, text) in [
            ("package/SKILL.md", "---\nname: demo\nversion: '2.0'\n---\n"),
            ("package/references/guide.md", "sample"),
        ] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        let source = SkillInstallSource::Archive { path };
        let items = resolve(source.clone()).await.unwrap();
        assert_eq!(items[0].version.as_deref(), Some("2.0"));
        let checks = resolve_updates(vec![source]).await;
        let item = checks[0].as_ref().unwrap();
        let target = tmp.path().join("staged");
        fetch(item, &target).await.unwrap();
        assert_eq!(item.tree, Some(package_digest(&target).unwrap()));
        assert_eq!(
            fs::read_to_string(target.join("references/guide.md")).unwrap(),
            "sample"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn executable_bit_only_changes_are_detectable_and_invalidate_checks() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let package = tmp.path().join("demo");
        fs::create_dir(&package).unwrap();
        fs::write(package.join("SKILL.md"), "---\nname: demo\n---\n").unwrap();
        let file = package.join("tool");
        fs::write(&file, "example").unwrap();
        let source = SkillInstallSource::LocalDir { path: package };
        let before = resolve_updates(vec![source.clone()])
            .await
            .pop()
            .unwrap()
            .unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        let after = resolve_updates(vec![source]).await.pop().unwrap().unwrap();
        assert_eq!(before.tree, after.tree);
        assert_eq!(before.executable, Some(vec![]));
        assert_eq!(after.executable, Some(vec!["tool".into()]));
        let target = tmp.path().join("staged");
        assert!(fetch(&before, &target).await.is_err());
        fetch(&after, &target).await.unwrap();
        assert_eq!(executable_files(&target).unwrap(), ["tool"]);
    }

    #[tokio::test]
    #[ignore = "reads the public GitHub API and pinned raw files"]
    async fn scientific_repositories_resolve_and_stage_one_directory_each() {
        for (repo, sha, count, name) in [
            (
                "google-deepmind/science-skills",
                "370f8f33e5bb27dffe8289ea9bdec436686613ce",
                40,
                "literature-search-openalex",
            ),
            (
                "K-Dense-AI/scientific-agent-skills",
                "157fc7be3a4b6784821be0b58fa19d69b26990e0",
                177,
                "scanpy",
            ),
        ] {
            let candidates = resolve(SkillInstallSource::GitHub {
                repo: repo.into(),
                path: None,
                reference: Some(sha.into()),
            })
            .await
            .unwrap();
            assert_eq!(candidates.len(), count);
            let errors: Vec<_> = candidates
                .iter()
                .filter_map(|item| item.error.as_ref())
                .collect();
            assert!(errors.is_empty(), "{errors:?}");
            let item = candidates.iter().find(|item| item.name == name).unwrap();
            assert_eq!(item.commit.as_deref(), Some(sha));
            // The single-directory install path uses exactly the same resolver.
            let direct = resolve(item.source.clone()).await.unwrap();
            assert_eq!(direct.len(), 1);
            assert!(direct[0].selected);
            assert_eq!(direct[0].name, item.name);
            assert_eq!(direct[0].tree, item.tree);
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join(name);
            fetch(&direct[0], &root).await.unwrap();
            assert_eq!(read_skill_identity(&root).unwrap().0, name);
            assert_eq!(declared_version(&root), item.version);
            assert!(root.join("scripts").is_dir());
        }
    }
}

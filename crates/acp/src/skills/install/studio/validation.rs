//! Authoring checks run on the exact bytes exported, without executing scripts.
use super::*;
use crate::skills::frontmatter::{MAX_MARKDOWN_BYTES, frontmatter_bounds};
use pulldown_cmark::{Event, Parser, Tag};
use serde_yaml::{Mapping, Value};

pub(super) fn fork(
    row: &ManagedSkillInstall,
    state: Option<&library::LibraryState>,
    files: &mut Files,
) -> Result<Upstream> {
    let root = &row.canonical_path;
    if resolved_directory(root)? != *root {
        return Err(conflict());
    }
    let source = digest_tree(root, false, &SKILL_TREE_LIMITS)
        .map_err(|e| invalid("skill-studio-source", e))?;
    check_folder_paths(root)?;
    // Resolve only the managed directory. Nothing from the source tree can
    // redirect the editor to another file when a later save takes place.
    let temp = private_tempdir().tempdir().map_err(studio_error)?;
    let copy = temp.path().join("source");
    let result = copy_tree(root, &copy, &SKILL_TREE_LIMITS).map_err(studio_error)?;
    let executable = sources::executable_files(&copy)?;
    if result.digest != source.digest || executable != sources::executable_files(root)? {
        return Err(conflict());
    }
    for entry in walkdir::WalkDir::new(&copy) {
        let entry = entry.map_err(studio_error)?;
        if !entry.file_type().is_file() {
            continue;
        }
        let relative = entry.path().strip_prefix(&copy).map_err(studio_error)?;
        let native = relative
            .to_str()
            .ok_or_else(|| invalid("skill-studio-source", "Non-UTF-8 filename."))?;
        files.insert(
            portable_relative_path(native),
            Asset {
                bytes: read_bounded(entry.path(), SKILL_PACKAGE_MAX_SINGLE_FILE_BYTES)?,
                executable: executable.iter().any(|s| s == native),
            },
        );
    }
    check_files(files)?;
    let (repo, path) = match &row.source {
        SkillInstallSource::GitHub { repo, path, .. }
            if repo.split('/').count() == 2
                && repo.split('/').all(|s| {
                    !s.is_empty()
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
                }) =>
        {
            (
                Some(repo.clone()),
                path.clone()
                    .filter(|p| validate_skill_package_path(p).is_ok()),
            )
        }
        _ => (None, None),
    };
    let text = files[MANIFEST].text().ok_or_else(conflict)?;
    let license = fields_and_body(text)
        .ok()
        .and_then(|(fields, _)| license(&fields, files));
    let modified = source.digest != row.digest
        || state
            .and_then(library::LibraryState::current_executables)
            .is_some_and(|modes| modes != executable.as_slice());
    Ok(Upstream {
        name: row.name.clone(),
        repo,
        path,
        license,
        commit: state.and_then(library::LibraryState::current_commit),
        digest: row.digest.clone(),
        modified,
        version: sources::declared_version(&copy),
    })
}

fn fields_and_body(text: &str) -> Result<(Mapping, &str)> {
    let text = text.trim_start_matches('\u{feff}');
    if text.len() as u64 > MAX_MARKDOWN_BYTES {
        return Err(invalid(
            "skill-studio-manifest",
            "SKILL.md exceeds 256 KiB.",
        ));
    }
    let (start, end, body) = frontmatter_bounds(text).ok_or_else(|| {
        invalid(
            "skill-studio-manifest",
            "Start SKILL.md with YAML between two --- lines.",
        )
    })?;
    let fields = serde_yaml::from_str::<Mapping>(&text[start..end])
        .map_err(|e| invalid("skill-studio-yaml", e))?;
    Ok((fields, &text[body..]))
}

fn license(fields: &Mapping, files: &Files) -> Option<String> {
    fields
        .get("license")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            files
                .keys()
                .find(|s| {
                    matches!(
                        s.to_ascii_lowercase().as_str(),
                        "license" | "license.md" | "license.txt" | "copying" | "copying.md"
                    )
                })
                .cloned()
        })
}

pub(super) fn new_manifest(
    name: &str,
    description: Option<String>,
    upstream: Option<&Upstream>,
    files: &Files,
) -> Result<String> {
    let mut fields = Mapping::new();
    let default_body = format!(
        "# {name}\n\n## Instructions\n\n1. Confirm the requested input and output.\n2. Complete the task and check the result.\n\n## Example\n\nDescribe a representative request and the expected result here.\n"
    );
    let mut body = default_body.as_str();
    if let Some(parent) = upstream {
        let text = files[MANIFEST].text().ok_or_else(conflict)?;
        if frontmatter_bounds(text.trim_start_matches('\u{feff}')).is_some() {
            (fields, body) = fields_and_body(text)?;
        } else {
            body = text;
        }
        // Only portable provenance goes into the shareable SKILL.md.
        let mut metadata = fields
            .get("metadata")
            .and_then(Value::as_mapping)
            .cloned()
            .unwrap_or_default();
        for (key, value) in [
            ("upstream-skill", Some(&parent.name)),
            ("upstream-digest", Some(&parent.digest)),
            ("upstream-repository", parent.repo.as_ref()),
            ("upstream-path", parent.path.as_ref()),
            ("upstream-commit", parent.commit.as_ref()),
            ("upstream-version", parent.version.as_ref()),
            ("upstream-license", parent.license.as_ref()),
        ] {
            metadata.remove(key);
            if let Some(v) = value {
                metadata.insert(key.into(), v.as_str().into());
            }
        }
        metadata.remove("upstream-modified");
        if parent.modified {
            metadata.insert("upstream-modified".into(), "true".into());
        }
        fields.insert("metadata".into(), Value::Mapping(metadata));
    }
    fields.insert("name".into(), name.into());
    if let Some(description) = description.filter(|s| !s.trim().is_empty()) {
        fields.insert("description".into(), description.into());
    } else if !fields.contains_key("description") {
        fields.insert(
            "description".into(),
            format!("Use {name} when the user requests this workflow.").into(),
        );
    }
    if upstream.is_none() {
        let mut metadata = Mapping::new();
        metadata.insert("version".into(), "0.1.0".into());
        fields.insert("metadata".into(), Value::Mapping(metadata));
    }
    let yaml = serde_yaml::to_string(&fields).map_err(studio_error)?;
    Ok(format!("---\n{yaml}---\n\n{body}"))
}

fn safe_reference(file: &str, target: &str) -> Option<String> {
    let target = target.split(['#', '?']).next()?;
    let mut path = String::new();
    // Keep '+' and '&' literal in relative file names.
    let encoded = target
        .replace('+', "%2B")
        .replace('&', "%26")
        .replace('=', "%3D");
    let decoded = url::form_urlencoded::parse(encoded.as_bytes()).next()?.0;
    if decoded.starts_with('/') || decoded.contains('\\') {
        return None;
    }
    if let Some((dir, _)) = file.rsplit_once('/') {
        path.push_str(dir);
    }
    for segment in decoded.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if path.is_empty() {
                    return None;
                }
                path.truncate(path.rfind('/').unwrap_or_default());
            }
            _ => {
                if !path.is_empty() {
                    path.push('/');
                }
                path.push_str(segment);
            }
        }
    }
    validate_skill_package_path(&path).ok()?;
    Some(path)
}

fn check_links(files: &Files, file: &str, text: &str, errors: &mut Vec<String>) {
    for event in Parser::new(text) {
        if errors.len() >= 64 {
            break;
        }
        let target = match event {
            Event::Start(Tag::Link { dest_url, .. } | Tag::Image { dest_url, .. }) => dest_url,
            Event::Code(code)
                if ["scripts/", "assets/", "references/"]
                    .iter()
                    .any(|s| code.starts_with(s))
                    && !code.contains(char::is_whitespace)
                    && !code.ends_with('/') =>
            {
                code
            }
            _ => continue,
        };
        if target.is_empty() || target.starts_with(['#', '?']) {
            continue;
        }
        if let Ok(url) = url::Url::parse(&target)
            && matches!(url.scheme(), "http" | "https" | "mailto")
            && url.username().is_empty()
            && url.password().is_none()
        {
            continue;
        }
        let resolved = safe_reference(file, &target);
        if !resolved.is_some_and(|path| {
            let folder = format!("{path}/");
            files.contains_key(&path)
                || files
                    .range(folder.clone()..)
                    .next()
                    .is_some_and(|(p, _)| p.starts_with(&folder))
        }) {
            let label = target.chars().take(180).collect::<String>();
            errors.push(format!(
                "{file} references a missing or external file: {label}"
            ));
        }
    }
}

fn secret_assignment(key: &str, value: &str) -> bool {
    let key = key
        .trim()
        .trim_end_matches(['\'', '"'])
        .to_ascii_lowercase();
    let known = [
        "password",
        "passwd",
        "api_key",
        "api-key",
        "apikey",
        "secret",
        "token",
        "secret_access_key",
        "access_key_id",
        "authorization",
    ]
    .iter()
    .any(|suffix| key.ends_with(suffix));
    if !known {
        return false;
    }
    let value = value
        .trim()
        .trim_start_matches(['\'', '"'])
        .to_ascii_lowercase();
    let value = value.strip_prefix("bearer ").unwrap_or(&value);
    !value.is_empty()
        && !value.starts_with(['$', '<', '{', '[', '%', '#'])
        && ![
            "os.", "process.", "env(", "getenv(", "your-", "your_", "none", "null", "...",
        ]
        .iter()
        .any(|s| value.starts_with(s))
}

fn credentials(line: &str) -> bool {
    if line
        .split_once(['=', ':'])
        .is_some_and(|(key, value)| secret_assignment(key, value))
    {
        return true;
    }
    // Include URL credentials in raw scripts and markdown destinations.
    if !line.contains("://") || (!line.contains('@') && !line.contains('?')) {
        return false;
    }
    line.split([' ', '\t', '"', '\'', '<', '>', '(', ')'])
        .any(|word| {
            let Some((_, rest)) = word.split_once("://") else {
                return false;
            };
            let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
            authority.contains('@')
                || rest.split_once('?').is_some_and(|(_, query)| {
                    url::form_urlencoded::parse(query.as_bytes())
                        .any(|(k, v)| secret_assignment(&k, &v))
                })
        })
}

/// Shared by the draft exporter and the portable project archive. These
/// checks catch common accidental inclusions; the file review is still needed.
pub(in crate::skills::install) fn validate_shareable_file(path: &str, bytes: &[u8]) -> Result<()> {
    validate_skill_package_path(path).map_err(|e| invalid(&e.to_string(), path))?;
    if path.split('/').any(|p| {
        let part = p.to_ascii_lowercase();
        matches!(
            part.as_str(),
            ".git"
                | ".git-credentials"
                | ".gitconfig"
                | ".ssh"
                | ".aws"
                | ".gnupg"
                | ".npmrc"
                | ".netrc"
                | ".pypirc"
                | "id_rsa"
                | "id_ed25519"
                | "id_ecdsa"
                | "credentials"
                | "credentials.json"
                | "credentials.yaml"
                | "credentials.yml"
                | "secrets.json"
                | "secrets.yaml"
                | "secrets.yml"
                | "auth.json"
                | "token.json"
                | ".env"
        ) || (part.starts_with(".env.") && part != ".env.example")
            || part.ends_with(".key")
            || part.ends_with(".pem")
            || part.ends_with(".p12")
            || part.ends_with(".pfx")
    }) {
        return Err(invalid("skill-private-file", path));
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        if [
            "-----BEGIN PRIVATE KEY",
            "-----BEGIN RSA PRIVATE KEY",
            "-----BEGIN OPENSSH PRIVATE KEY",
            "-----BEGIN EC PRIVATE KEY",
            "ghp_",
            "github_pat_",
            "sk-proj-",
        ]
        .iter()
        .any(|s| text.contains(s))
            || text.lines().any(credentials)
        {
            return Err(invalid("skill-possible-credential", path));
        }
        if ["/home/", "/Users/", ":\\Users\\", ":/Users/", "file:///"]
            .iter()
            .any(|s| text.contains(s))
        {
            return Err(invalid("skill-machine-path", path));
        }
    }
    Ok(())
}

pub(super) fn validate(files: &Files, out: &mut Draft) {
    if out.upstream.as_ref().is_some_and(|source| source.modified) {
        out.warnings.push(
            "This draft includes local edits to the installed version. Review them before sharing."
                .into(),
        );
    }
    match fields_and_body(&out.manifest) {
        Err(e) => out.errors.push(e.to_string()),
        Ok((fields, body)) => {
            let parsed = parse_skill_frontmatter(&out.manifest);
            if fields.get("name").and_then(Value::as_str) != Some(out.name.as_str())
                || parsed.name.as_deref() != Some(out.name.as_str())
            {
                out.errors
                    .push(format!("SKILL.md must declare name: {}", out.name));
            }
            if !fields
                .get("description")
                .and_then(Value::as_str)
                .is_some_and(|d| !d.trim().is_empty() && d.chars().count() <= 1024)
                || parsed.description.is_none()
            {
                out.errors
                    .push("Specify a description of 1–1024 characters in SKILL.md.".into());
            }
            if body.trim().is_empty() {
                out.errors
                    .push("Add instructions after the front matter.".into());
            }
            if fields
                .get("compatibility")
                .is_some_and(|v| v.as_str().is_none_or(|s| s.chars().count() > 500))
            {
                out.errors
                    .push("Compatibility must be text of at most 500 characters.".into());
            }
            if fields.get("metadata").is_some_and(|v| !v.is_mapping()) {
                out.errors
                    .push("The metadata field must be a YAML mapping.".into());
            }
            if fields.get("license").is_some_and(|v| !v.is_string()) {
                out.errors.push("The license field must be text.".into());
            }
            out.license = license(&fields, files);
            if out.license.is_none() {
                out.warnings.push(
                    "No license declared. Check redistribution rights before sharing.".into(),
                );
            }
        }
    }
    for (path, asset) in files {
        if let Err(err) = validate_shareable_file(path, &asset.bytes) {
            out.errors.push(err.to_string());
            continue;
        }
        if path.to_ascii_lowercase().ends_with(".md")
            && let Some(text) = asset.text()
        {
            check_links(files, path, text, &mut out.errors);
        }
    }
    if files
        .iter()
        .any(|(p, a)| a.executable || p.starts_with("scripts/"))
    {
        out.warnings
            .push("Review scripts and executable files before running a trial or sharing.".into());
    }
    if files.values().any(|a| a.text().is_none()) {
        out.warnings
            .push("Review binary assets separately for private information.".into());
    }
}

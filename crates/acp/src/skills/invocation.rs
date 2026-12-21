//! Opt-outs for automatic recommendations. Explicit user commands stay
//! under the harness's control. Re-read policy on each recommendation,
//! independently of the longer-lived discovery cache.

use std::collections::HashSet;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde_yaml::Mapping;

use super::discovery::SkillScanRequest;
use super::frontmatter::{MAX_MARKDOWN_BYTES, frontmatter_bounds};
use crate::mcp::agent_configs::{AgentMcpConfigContext, codex_source_home};

pub(crate) struct InvocationPolicy {
    codex: bool,
    /// None means an existing configuration could not be interpreted.
    disabled: Option<HashSet<PathBuf>>,
}

impl InvocationPolicy {
    pub(crate) fn new(req: &SkillScanRequest) -> Self {
        let codex = req.presets.iter().any(|preset| preset == "codex");
        let disabled = if codex {
            codex_disabled(req)
        } else {
            Some(HashSet::new())
        };
        Self { codex, disabled }
    }

    pub(crate) fn allows(&self, path: &Path) -> bool {
        let Some(disabled) = &self.disabled else {
            return false;
        };
        if !disabled.is_empty() && disabled.contains(&canonical(path)) {
            return false;
        }
        let Ok(Some(markdown)) = read_optional(path) else {
            return false;
        };
        if !eligible_frontmatter(markdown.trim_start_matches('\u{feff}')) {
            return false;
        }
        !self.codex || codex_allows_implicit(&path.with_file_name("agents").join("openai.yaml"))
    }
}

fn eligible_frontmatter(markdown: &str) -> bool {
    let Some((start, end, _)) = frontmatter_bounds(markdown) else {
        return false;
    };
    let Ok(fields) = serde_yaml::from_str::<Mapping>(&markdown[start..end]) else {
        return false;
    };
    // YAML merge keys could hide an inherited opt-out. The parser leaves
    // merges unresolved, so skip any affected policy.
    if fields.contains_key("<<") {
        return false;
    }
    ["name", "description"].iter().all(|key| {
        fields
            .get(*key)
            .and_then(|v| v.as_str())
            .is_some_and(|v| !v.trim().is_empty())
    }) && fields
        .get("disable-model-invocation")
        .is_none_or(|flag| flag.as_bool() == Some(false))
}

fn codex_allows_implicit(path: &Path) -> bool {
    let source = match read_optional(path) {
        Ok(None) => return true,
        Ok(Some(source)) => source,
        Err(_) => return false,
    };
    let Ok(manifest) = serde_yaml::from_str::<Mapping>(&source) else {
        return false;
    };
    !manifest.contains_key("<<")
        && manifest.get("policy").is_none_or(|policy| {
            policy.as_mapping().is_some_and(|policy| {
                !policy.contains_key("<<")
                    && policy
                        .get("allow_implicit_invocation")
                        .is_none_or(|flag| flag.as_bool() == Some(true))
            })
        })
}

fn canonical(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn codex_disabled(req: &SkillScanRequest) -> Option<HashSet<PathBuf>> {
    let root = codex_source_home(&AgentMcpConfigContext {
        home_dir: &req.home,
        env: &req.env,
    });
    let mut disabled = HashSet::new();
    let Some(text) = read_optional(&root.join("config.toml")).ok()? else {
        return Some(disabled);
    };
    let config: toml::Table = toml::from_str(&text).ok()?;
    let Some(rules) = config.get("skills").and_then(|skills| skills.get("config")) else {
        return Some(disabled);
    };
    for rule in rules.as_array()? {
        if !rule.get("enabled")?.as_bool()? {
            let path = Path::new(rule.get("path")?.as_str()?);
            let mut file = match path.strip_prefix("~") {
                Ok(relative) => req.home.join(relative),
                Err(_) => root.join(path),
            };
            if file.is_dir() {
                file.push("SKILL.md");
            }
            disabled.insert(canonical(&file));
        }
    }
    Some(disabled)
}

/// Missing optional files have no effect. Fail closed on bad data, special
/// files and oversized inputs, including files that grow during the read.
fn read_optional(path: &Path) -> io::Result<Option<String>> {
    let meta = match fs::metadata(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound && !path.is_symlink() => return Ok(None),
        result => result?,
    };
    if !meta.is_file() || meta.len() > MAX_MARKDOWN_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut text = String::new();
    fs::File::open(path)?
        .take(MAX_MARKDOWN_BYTES + 1)
        .read_to_string(&mut text)?;
    if text.len() as u64 > MAX_MARKDOWN_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(home: &Path, preset: &str) -> SkillScanRequest {
        SkillScanRequest {
            home: home.to_owned(),
            presets: vec![preset.to_owned()],
            ..Default::default()
        }
    }

    const SKILL: &str = "---\nname: demo\ndescription: Runs tests\n---\n";

    #[test]
    fn rechecks_frontmatter_and_skips_invalid_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("SKILL.md");
        let policy = InvocationPolicy::new(&request(dir.path(), "claude-code"));
        fs::write(&path, SKILL).unwrap();
        assert!(policy.allows(&path));
        for invalid in [
            "name: demo\ndescription: Test\ndisable-model-invocation: true",
            "name: demo\ndescription: Test\ndisable-model-invocation: invalid",
            "name: demo\ndescription: Test\n<<: {disable-model-invocation: true}",
            "name: demo\ndescription: ' '",
            "name: [demo]\ndescription: Test",
            "name: demo",
        ] {
            fs::write(&path, format!("---\n{invalid}\n---\n")).unwrap();
            assert!(!policy.allows(&path), "{invalid}");
        }
        fs::write(
            &path,
            format!("{SKILL}{}", "x".repeat(MAX_MARKDOWN_BYTES as usize)),
        )
        .unwrap();
        assert!(!policy.allows(&path));
    }

    #[test]
    fn honors_codex_manifest_and_rejects_ambiguous_values() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("SKILL.md");
        fs::write(&path, SKILL).unwrap();
        fs::create_dir(dir.path().join("agents")).unwrap();
        let yaml = dir.path().join("agents/openai.yaml");
        let policy = InvocationPolicy::new(&request(dir.path(), "codex"));
        assert!(policy.allows(&path));
        fs::write(&yaml, "policy: {allow_implicit_invocation: false}").unwrap();
        assert!(!policy.allows(&path));
        fs::write(&yaml, "policy:\n  allow_implicit_invocation: invalid").unwrap();
        assert!(!policy.allows(&path));
        fs::write(&yaml, "policy:\n  allow_implicit_invocation: true").unwrap();
        assert!(policy.allows(&path));
    }

    #[test]
    fn respects_relocated_codex_config_and_keeps_other_presets_independent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("SKILL.md");
        fs::write(&path, SKILL).unwrap();
        let mut req = request(dir.path(), "codex");
        req.env
            .insert("CODEX_HOME".into(), dir.path().to_string_lossy().into());
        let config = dir.path().join("config.toml");
        fs::write(
            &config,
            "[[skills.config]]\npath = 'SKILL.md'\nenabled = false",
        )
        .unwrap();
        assert!(!InvocationPolicy::new(&req).allows(&path));
        fs::write(
            &config,
            "[[skills.config]]\npath = 'SKILL.md'\nenabled = true",
        )
        .unwrap();
        assert!(InvocationPolicy::new(&req).allows(&path));
        fs::write(&config, "[[skills.config]").unwrap();
        assert!(!InvocationPolicy::new(&req).allows(&path));
        req.presets = vec!["claude-code".into()];
        assert!(InvocationPolicy::new(&req).allows(&path));
    }
}

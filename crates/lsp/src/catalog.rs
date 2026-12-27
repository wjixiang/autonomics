//! Trusted host configuration. Never load commands from a project directory.
use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::{LspService, ServerStatus};

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Language {
    pub id: String,
    pub servers: Vec<String>,
    #[serde(default)]
    extensions: Vec<String>,
    #[serde(default)]
    filenames: Vec<String>,
    #[serde(default)]
    pub roots: Vec<String>,
    #[serde(default)]
    pub workspace_root_fallback: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ServerConfig {
    pub id: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub configuration: serde_json::Value,
    pub initialization_options: Option<serde_json::Value>,
    package: Option<String>,
    // Original single-language catalog format.
    language: Option<String>,
    #[serde(default)]
    extensions: Vec<String>,
    #[serde(default)]
    roots: Vec<String>,
    #[serde(default)]
    workspace_root_fallback: bool,
    #[serde(skip)]
    pub languages: LanguageIndex,
}

#[derive(Debug, Clone, Default)]
pub(super) struct LanguageIndex(Arc<[Language]>);

impl LanguageIndex {
    pub fn for_server(&self, id: &str) -> Vec<String> {
        self.0
            .iter()
            .filter(|l| l.servers.iter().any(|candidate| candidate == id))
            .map(|l| l.id.clone())
            .collect()
    }

    pub fn language(&self, path: &Path) -> Option<&Language> {
        let name = path.file_name()?.to_str()?;
        self.0
            .iter()
            .find(|l| l.filenames.iter().any(|f| f == name))
            .or_else(|| {
                let extension = path.extension()?.to_str()?;
                self.0.iter().find(|l| {
                    l.extensions
                        .iter()
                        .any(|e| e.eq_ignore_ascii_case(extension))
                })
            })
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Layer {
    pub servers: Vec<ServerConfig>,
    languages: Vec<Language>,
}

pub(super) struct Catalog {
    pub servers: Vec<ServerConfig>,
    pub languages: LanguageIndex,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_+.".contains(&c))
        && !matches!(id, "." | "..")
}

impl Catalog {
    pub fn load(layers: &[&str]) -> Result<Self, String> {
        let mut result = Layer::default();
        for layer in layers {
            let mut input: Layer = toml::from_str(layer).map_err(|e| e.to_string())?;
            let mut ids = HashSet::new();
            for mut server in input.servers {
                if !valid_id(&server.id)
                    || !ids.insert(server.id.clone())
                    || server.command.trim().is_empty()
                    || (!Path::new(&server.command).is_absolute()
                        && server.command.contains(['/', '\\']))
                {
                    return Err(format!(
                        "invalid or duplicate language server: {}",
                        server.id
                    ));
                }
                if let Some(id) = server.language.take() {
                    input.languages.push(Language {
                        id,
                        servers: vec![server.id.clone()],
                        extensions: std::mem::take(&mut server.extensions),
                        filenames: vec![],
                        roots: std::mem::take(&mut server.roots),
                        workspace_root_fallback: server.workspace_root_fallback,
                    });
                } else if !server.extensions.is_empty()
                    || !server.roots.is_empty()
                    || server.workspace_root_fallback
                {
                    return Err(format!("missing language for {}", server.id));
                }
                result.servers.retain(|s| s.id != server.id);
                result.servers.push(server);
            }
            ids.clear();
            for language in &input.languages {
                if !valid_id(&language.id)
                    || !ids.insert(language.id.clone())
                    || language.servers.is_empty()
                    || (language.extensions.is_empty() && language.filenames.is_empty())
                    || language
                        .extensions
                        .iter()
                        .chain(&language.filenames)
                        .chain(&language.roots)
                        .any(|s| {
                            s.is_empty()
                                || s.contains(['/', '\\', ':'])
                                || matches!(s.as_str(), "." | "..")
                        })
                {
                    return Err(format!("invalid or duplicate language: {}", language.id));
                }
            }
            result.languages.retain(|l| !ids.contains(&l.id));
            input.languages.append(&mut result.languages);
            result.languages = input.languages;
        }
        for language in &result.languages {
            for id in &language.servers {
                if !result.servers.iter().any(|s| s.id == *id) {
                    return Err(format!("unknown server {id} for {}", language.id));
                }
            }
        }
        let languages = LanguageIndex(result.languages.into());
        for server in &mut result.servers {
            server.languages = languages.clone();
        }
        Ok(Self {
            servers: result.servers,
            languages,
        })
    }
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ServerInfo {
    pub analysis: ServerStatus,
    pub languages: Vec<String>,
    pub package: Option<String>,
    pub command: String,
}

impl LspService {
    pub(super) fn server_for_path(&self, path: &Path) -> Option<&ServerConfig> {
        let language = self.catalog.languages.language(path)?;
        let mut candidates = language
            .servers
            .iter()
            .filter_map(|id| self.catalog.servers.iter().find(|s| s.id == *id));
        let first = candidates.next()?;
        if language.servers.len() > 1 && self.program(first).is_none() {
            return Some(
                candidates
                    .find(|s| self.program(s).is_some())
                    .unwrap_or(first),
            );
        }
        Some(first)
    }

    /// Host-wide discovery only. No project access or process launch.
    pub fn servers(&self) -> Vec<ServerInfo> {
        self.catalog
            .servers
            .iter()
            .filter_map(|server| {
                let languages = self.catalog.languages.for_server(&server.id);
                let language = languages.first()?.clone();
                let launch = self.program(server);
                Some(ServerInfo {
                    analysis: ServerStatus {
                        state: if launch.is_some() {
                            "not_started"
                        } else {
                            "server_missing"
                        },
                        language,
                        server: server.id.clone(),
                        installed: launch.is_some(),
                        source: launch.as_ref().map(|launch| launch.source),
                        version: launch.and_then(|launch| launch.version),
                        capabilities: None,
                    },
                    languages,
                    package: server.package.clone(),
                    command: Path::new(&server.command)
                        .file_name()?
                        .to_string_lossy()
                        .into_owned(),
                })
            })
            .collect()
    }
}

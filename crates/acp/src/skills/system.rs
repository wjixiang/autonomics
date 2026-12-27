//! Skill packages shipped with Autonomics.

use std::path::{Component, Path, PathBuf};

use serde::Serialize;

/// A single bundled text file inside a shipped system skill package.
pub struct SystemSkillFile {
    pub path: &'static str,
    pub content: &'static str,
}

/// How a bundled system skill talks to Autonomics.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum SystemSkillIntegration {
    /// Calls the daemon HTTP API directly without MCP.
    DaemonApi,
    /// Calls tools exposed over the built-in Research MCP surface.
    Mcp,
    /// Invokes the local `autonomics` CLI binary directly.
    Cli,
}

/// Whether a bundled system skill only reads state or can mutate it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum SystemSkillAccess {
    ReadOnly,
    ReadWrite,
}

#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SystemSkill {
    pub id: &'static str,
    pub version: &'static str,
    pub integration: SystemSkillIntegration,
    pub access: SystemSkillAccess,
    pub api_modules: &'static [&'static str],
    pub file_paths: &'static [&'static str],
    pub required_tools: &'static [&'static str],
    #[serde(skip)]
    pub(crate) files: &'static [SystemSkillFile],
}

pub const EVIDENCE_SKILL_ID: &str = "autonomics-evidence";
pub const ORCHESTRATION_SKILL_ID: &str = "autonomics-orchestration";
pub const BROWSER_SKILL_ID: &str = "autonomics-browser";

const BIBLIOGRAPHY_FILES: &[SystemSkillFile] = &[
    SystemSkillFile {
        path: "SKILL.md",
        content: include_str!("../../managed-skills/autonomics-bibliography/SKILL.md"),
    },
    SystemSkillFile {
        path: "references/endpoints.md",
        content: include_str!(
            "../../managed-skills/autonomics-bibliography/references/endpoints.md"
        ),
    },
    SystemSkillFile {
        path: "references/openapi.json",
        content: include_str!(
            "../../managed-skills/autonomics-bibliography/references/openapi.json"
        ),
    },
];

const WIKI_FILES: &[SystemSkillFile] = &[
    SystemSkillFile {
        path: "SKILL.md",
        content: include_str!("../../managed-skills/autonomics-wiki/SKILL.md"),
    },
    SystemSkillFile {
        path: "references/endpoints.md",
        content: include_str!("../../managed-skills/autonomics-wiki/references/endpoints.md"),
    },
    SystemSkillFile {
        path: "references/openapi.json",
        content: include_str!("../../managed-skills/autonomics-wiki/references/openapi.json"),
    },
];

const EVIDENCE_FILES: &[SystemSkillFile] = &[
    SystemSkillFile {
        path: "SKILL.md",
        content: include_str!("../../managed-skills/autonomics-evidence/SKILL.md"),
    },
    SystemSkillFile {
        path: "references/api-contract.md",
        content: include_str!(
            "../../managed-skills/autonomics-evidence/references/api-contract.md"
        ),
    },
];

const CURATION_FILES: &[SystemSkillFile] = &[
    SystemSkillFile {
        path: "SKILL.md",
        content: include_str!("../../managed-skills/autonomics-curation/SKILL.md"),
    },
    SystemSkillFile {
        path: "references/api-contract.md",
        content: include_str!(
            "../../managed-skills/autonomics-curation/references/api-contract.md"
        ),
    },
];

const WIKI_DEMO_FILES: &[SystemSkillFile] = &[
    SystemSkillFile {
        path: "SKILL.md",
        content: include_str!("../../managed-skills/wiki-demo/SKILL.md"),
    },
    SystemSkillFile {
        path: "references/api-contract.md",
        content: include_str!("../../managed-skills/wiki-demo/references/api-contract.md"),
    },
];

const ORCHESTRATION_FILES: &[SystemSkillFile] = &[
    SystemSkillFile {
        path: "SKILL.md",
        content: include_str!("../../managed-skills/autonomics-orchestration/SKILL.md"),
    },
    SystemSkillFile {
        path: "references/api-contract.md",
        content: include_str!(
            "../../managed-skills/autonomics-orchestration/references/api-contract.md"
        ),
    },
    SystemSkillFile {
        path: "references/patterns.md",
        content: include_str!(
            "../../managed-skills/autonomics-orchestration/references/patterns.md"
        ),
    },
];

const BROWSER_FILES: &[SystemSkillFile] = &[
    SystemSkillFile {
        path: "SKILL.md",
        content: include_str!("../../managed-skills/autonomics-browser/SKILL.md"),
    },
    SystemSkillFile {
        path: "references/commands.md",
        content: include_str!("../../managed-skills/autonomics-browser/references/commands.md"),
    },
    SystemSkillFile {
        path: "references/troubleshooting.md",
        content: include_str!(
            "../../managed-skills/autonomics-browser/references/troubleshooting.md"
        ),
    },
];

const EVIDENCE_1_0_0_FILES: &[SystemSkillFile] = &[SystemSkillFile {
    path: "SKILL.md",
    content: include_str!("../../managed-skills/autonomics-evidence/1.0.0.md"),
}];
const EVIDENCE_1_1_0_FILES: &[SystemSkillFile] = &[SystemSkillFile {
    path: "SKILL.md",
    content: include_str!("../../managed-skills/autonomics-evidence/1.1.0.md"),
}];
const EVIDENCE_1_2_0_FILES: &[SystemSkillFile] = &[SystemSkillFile {
    path: "SKILL.md",
    content: include_str!("../../managed-skills/autonomics-evidence/1.2.0.md"),
}];
const CURATION_1_0_0_FILES: &[SystemSkillFile] = &[SystemSkillFile {
    path: "SKILL.md",
    content: include_str!("../../managed-skills/autonomics-curation/1.0.0.md"),
}];
const CURATION_1_1_0_FILES: &[SystemSkillFile] = &[SystemSkillFile {
    path: "SKILL.md",
    content: include_str!("../../managed-skills/autonomics-curation/1.1.0.md"),
}];
const CURATION_1_2_0_FILES: &[SystemSkillFile] = &[SystemSkillFile {
    path: "SKILL.md",
    content: include_str!("../../managed-skills/autonomics-curation/1.2.0.md"),
}];
const WIKI_DEMO_1_0_0_FILES: &[SystemSkillFile] = &[SystemSkillFile {
    path: "SKILL.md",
    content: include_str!("../../managed-skills/wiki-demo/1.0.0.md"),
}];

pub static SYSTEM_SKILLS: &[SystemSkill] = &[
    SystemSkill {
        id: "autonomics-bibliography",
        version: "1.0.0",
        integration: SystemSkillIntegration::DaemonApi,
        access: SystemSkillAccess::ReadWrite,
        api_modules: &["bib"],
        file_paths: &[
            "SKILL.md",
            "references/endpoints.md",
            "references/openapi.json",
        ],
        required_tools: &[],
        files: BIBLIOGRAPHY_FILES,
    },
    SystemSkill {
        id: "autonomics-wiki",
        version: "1.0.0",
        integration: SystemSkillIntegration::DaemonApi,
        access: SystemSkillAccess::ReadWrite,
        api_modules: &["wiki"],
        file_paths: &[
            "SKILL.md",
            "references/endpoints.md",
            "references/openapi.json",
        ],
        required_tools: &[],
        files: WIKI_FILES,
    },
    SystemSkill {
        id: EVIDENCE_SKILL_ID,
        version: "2.0.0",
        integration: SystemSkillIntegration::DaemonApi,
        access: SystemSkillAccess::ReadOnly,
        api_modules: &["wiki", "bib"],
        file_paths: &["SKILL.md", "references/api-contract.md"],
        required_tools: &[],
        files: EVIDENCE_FILES,
    },
    SystemSkill {
        id: "autonomics-curation",
        version: "2.0.0",
        integration: SystemSkillIntegration::DaemonApi,
        access: SystemSkillAccess::ReadWrite,
        api_modules: &["bib", "wiki"],
        file_paths: &["SKILL.md", "references/api-contract.md"],
        required_tools: &[],
        files: CURATION_FILES,
    },
    SystemSkill {
        id: "wiki-demo",
        version: "2.0.0",
        integration: SystemSkillIntegration::DaemonApi,
        access: SystemSkillAccess::ReadWrite,
        api_modules: &["wiki"],
        file_paths: &["SKILL.md", "references/api-contract.md"],
        required_tools: &[],
        files: WIKI_DEMO_FILES,
    },
    SystemSkill {
        id: ORCHESTRATION_SKILL_ID,
        version: "1.0.0",
        integration: SystemSkillIntegration::DaemonApi,
        access: SystemSkillAccess::ReadWrite,
        api_modules: &["acp"],
        file_paths: &[
            "SKILL.md",
            "references/api-contract.md",
            "references/patterns.md",
        ],
        required_tools: &[],
        files: ORCHESTRATION_FILES,
    },
    SystemSkill {
        id: BROWSER_SKILL_ID,
        version: "1.0.0",
        integration: SystemSkillIntegration::Cli,
        access: SystemSkillAccess::ReadWrite,
        api_modules: &[],
        file_paths: &[
            "SKILL.md",
            "references/commands.md",
            "references/troubleshooting.md",
        ],
        required_tools: &[],
        files: BROWSER_FILES,
    },
];

/// Look up a bundled system skill by ID.
pub fn find_system_skill(id: &str) -> Option<&'static SystemSkill> {
    SYSTEM_SKILLS.iter().find(|skill| skill.id == id)
}

/// Export all files of a bundled system skill to `<dest_root>/<skill.id>/`.
pub fn export_system_skill(skill: &SystemSkill, dest_root: &Path) -> std::io::Result<PathBuf> {
    let target_dir = dest_root.join(skill.id);
    for entry in skill.files {
        let rel = Path::new(entry.path);
        if rel.is_absolute()
            || rel
                .components()
                .any(|component| !matches!(component, Component::Normal(_)))
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("unsafe bundled skill path: {}", entry.path),
            ));
        }
        let dest = target_dir.join(rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(dest, entry.content)?;
    }
    Ok(target_dir)
}

/// Request to change an installation's harness bindings or restore its last version.
#[derive(serde::Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SystemSkillChange {
    pub skill_id: String,
    pub harness_ids: Vec<String>,
    pub action: SystemSkillAction,
    pub version: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum SystemSkillAction {
    Set,
    Rollback,
}

#[derive(Clone, Debug, Default, Serialize, serde::Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SystemSkillState {
    pub skill_id: String,
    pub version: Option<String>,
    pub previous_version: Option<String>,
    pub revision: Option<String>,
    pub harness_ids: Vec<String>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SystemSkillPreview {
    pub current: SystemSkillState,
    pub version: Option<String>,
    pub placements: Vec<SystemSkillPlacement>,
    pub conflicts: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SystemSkillPlacement {
    pub provider: String,
    #[cfg_attr(feature = "schema", schema(value_type = String))]
    pub path: std::path::PathBuf,
    pub action: SystemPlacementAction,
    pub conflict: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum SystemPlacementAction {
    Install,
    Keep,
    Update,
    Remove,
}

pub fn package_files(id: &str, version: &str) -> Option<&'static [SystemSkillFile]> {
    SYSTEM_SKILLS
        .iter()
        .find(|skill| skill.id == id && skill.version == version)
        .map(|skill| skill.files)
        .or(match (id, version) {
            (EVIDENCE_SKILL_ID, "1.0.0") => Some(EVIDENCE_1_0_0_FILES),
            (EVIDENCE_SKILL_ID, "1.1.0") => Some(EVIDENCE_1_1_0_FILES),
            (EVIDENCE_SKILL_ID, "1.2.0") => Some(EVIDENCE_1_2_0_FILES),
            ("autonomics-curation", "1.0.0") => Some(CURATION_1_0_0_FILES),
            ("autonomics-curation", "1.1.0") => Some(CURATION_1_1_0_FILES),
            ("autonomics-curation", "1.2.0") => Some(CURATION_1_2_0_FILES),
            ("wiki-demo", "1.0.0") => Some(WIKI_DEMO_1_0_0_FILES),
            _ => None,
        })
}

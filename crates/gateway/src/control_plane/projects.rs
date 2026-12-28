//! Ordered projects shared by all clients of this gateway.
use super::{Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Default, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProjectCatalog {
    pub(super) revision: u64,
    projects: Vec<Project>,
}

#[derive(Debug, Default, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Project {
    id: String,
    name: String,
    #[serde(default)]
    archived: bool,
    #[serde(default)]
    show_all_acp: bool,
    #[serde(default)]
    workspace_ids: Vec<String>,
    #[serde(default)]
    goal_ids: Vec<String>,
    #[serde(default)]
    task_ids: Vec<String>,
}

impl ProjectCatalog {
    pub(super) fn validate_against(&self, current: &Self) -> Result<()> {
        if self.revision != current.revision {
            return Err(Error::Conflict("project catalog changed"));
        }
        let mut ids = HashSet::new();
        let mut names = HashSet::new();
        for project in &self.projects {
            if project.id.trim().is_empty() || project.id == "global" || !ids.insert(&project.id) {
                return Err(Error::Invalid("invalid or repeated project ID"));
            }
            if project.name.trim().is_empty()
                || project.name.trim() != project.name
                || !names.insert(project.name.to_lowercase())
            {
                return Err(Error::Invalid("invalid or repeated project name"));
            }
            for links in [&project.workspace_ids, &project.goal_ids, &project.task_ids] {
                let mut seen = HashSet::new();
                if links
                    .iter()
                    .any(|id| id.trim().is_empty() || !seen.insert(id))
                {
                    return Err(Error::Invalid("invalid or repeated project link"));
                }
            }
        }
        if current.projects.iter().any(|p| !ids.contains(&p.id)) {
            return Err(Error::Invalid("archive projects instead of removing them"));
        }
        Ok(())
    }
}

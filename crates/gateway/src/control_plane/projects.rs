//! Ordered projects shared by all clients of this gateway.
use super::{ControlPlane, Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Default, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProjectCatalog {
    pub(super) revision: u64,
    projects: Vec<Project>,
    /// Explicit opt-in. Omitting an archived project from a snapshot is insufficient.
    #[serde(default, skip_serializing)]
    delete_archived_ids: Vec<String>,
}

#[derive(Debug, Default, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct Project {
    id: String,
    name: String,
    #[serde(default)]
    archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace_id: Option<String>,
    /// Unresolved workspace conflicts do not grant ownership.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_workspace_ids: Option<Vec<String>>,
}

impl ProjectCatalog {
    pub(super) fn add_recovery_project(&mut self) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let mut name = "Recovered tasks".to_owned();
        let mut suffix = 2;
        while self
            .projects
            .iter()
            .any(|p| p.name.eq_ignore_ascii_case(&name))
        {
            name = format!("Recovered tasks {suffix}");
            suffix += 1;
        }
        // Legacy tasks had no project owner. Never grant them workspace access.
        self.projects.push(Project {
            id: id.clone(),
            name,
            archived: true,
            pending_workspace_ids: Some(vec![]),
            ..Project::default()
        });
        id
    }

    pub(super) fn owner(&self, workspace: &str) -> Option<(&str, &str)> {
        self.projects
            .iter()
            .find(|p| !p.archived && p.workspace_id.as_deref() == Some(workspace))
            .map(|p| (p.id.as_str(), p.name.as_str()))
    }

    pub(super) fn workspace(&self, id: &str) -> Result<&str> {
        let project = self
            .projects
            .iter()
            .find(|p| p.id == id)
            .ok_or(Error::Invalid("unknown project"))?;
        if project.archived {
            return Err(Error::Conflict("project is archived"));
        }
        project
            .workspace_id
            .as_deref()
            .ok_or(Error::Conflict("bind the project workspace first"))
    }

    pub(super) fn removes_project(&self, current: &Self) -> bool {
        current.projects.iter().any(|p| !self.contains(&p.id))
    }

    pub(super) fn contains(&self, id: &str) -> bool {
        self.projects.iter().any(|p| p.id == id)
    }

    pub(super) async fn validate_against(
        &self,
        current: &Self,
        acp: &acp::AcpManager,
    ) -> Result<()> {
        if self.revision != current.revision {
            return Err(Error::Conflict("project catalog changed"));
        }
        let mut ids = HashSet::new();
        let mut names = HashSet::new();
        let mut owners = HashSet::new();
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
            let old = current.projects.iter().find(|p| p.id == project.id);
            if let Some(id) = &project.workspace_id {
                if id.trim().is_empty()
                    || !owners.insert(id)
                    || project.pending_workspace_ids.is_some()
                {
                    return Err(Error::Invalid("invalid or repeated project workspace"));
                }
                if old.and_then(|p| p.workspace_id.as_ref()) != Some(id) {
                    if old.is_some_and(|p| p.workspace_id.is_some()) {
                        return Err(Error::Invalid("project workspace is fixed"));
                    }
                    if !acp.workspaces().get(id).await.is_ok_and(|w| !w.archived) {
                        return Err(Error::Invalid("project workspace is unavailable"));
                    }
                }
            } else if project.pending_workspace_ids.is_none()
                || old.is_some_and(|p| p.pending_workspace_ids != project.pending_workspace_ids)
            {
                return Err(Error::Invalid("project requires a workspace"));
            }
            if let Some(links) = &project.pending_workspace_ids {
                let mut seen = HashSet::new();
                if links
                    .iter()
                    .any(|id| id.trim().is_empty() || !seen.insert(id))
                {
                    return Err(Error::Invalid("invalid or repeated project link"));
                }
            }
        }
        if current.projects.iter().any(|p| {
            !(ids.contains(&p.id) || p.archived && self.delete_archived_ids.contains(&p.id))
        }) {
            return Err(Error::Invalid(
                "only explicitly selected archived projects may be removed",
            ));
        }
        Ok(())
    }
}

impl ControlPlane {
    pub(crate) async fn workspace_bound(&self, id: &str) -> Result<bool> {
        Ok(self
            .store
            .projects()
            .await?
            .projects
            .iter()
            .any(|p| p.workspace_id.as_deref() == Some(id)))
    }
}

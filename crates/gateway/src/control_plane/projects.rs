//! Ordered projects shared by all clients of this gateway.
use super::{ControlPlane, Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Project {
    id: String,
    name: String,
    #[serde(default)]
    archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace_id: Option<String>,
    /// Only for legacy projects awaiting the user's choice. These IDs confer no ownership.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_workspace_ids: Option<Vec<String>>,
    #[serde(default)]
    goal_ids: Vec<String>,
    #[serde(default)]
    task_ids: Vec<String>,
}

impl ProjectCatalog {
    pub(super) fn owner(&self, workspace: &str) -> Option<(&str, &str)> {
        self.projects
            .iter()
            .find(|p| !p.archived && p.workspace_id.as_deref() == Some(workspace))
            .map(|p| (p.id.as_str(), p.name.as_str()))
    }

    pub(super) fn bound_workspace(&self, id: &str) -> Option<&str> {
        self.projects
            .iter()
            .find(|p| p.id == id)?
            .workspace_id
            .as_deref()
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

    pub(super) fn legacy_owner(&self, goal: &str) -> Option<(&str, &str)> {
        let mut owners = self
            .projects
            .iter()
            .filter(|p| p.goal_ids.iter().any(|g| g == goal));
        let owner = owners.next()?;
        if owners.next().is_some() {
            return None;
        }
        Some((&owner.id, owner.workspace_id.as_deref()?))
    }

    // Read old snapshots without picking a winner for a shared workspace.
    pub(super) fn from_snapshot(raw: &str) -> Result<Self> {
        let mut data: serde_json::Value = serde_json::from_str(raw)?;
        if let Some(items) = data["projects"].as_array_mut() {
            let mut counts = HashMap::new();
            for item in items.iter() {
                if let Some(ids) = item["workspaceIds"].as_array() {
                    for id in ids.iter().filter_map(|id| id.as_str()) {
                        *counts.entry(id.to_owned()).or_insert(0) += 1;
                    }
                }
            }
            for item in items.iter_mut().filter_map(|item| item.as_object_mut()) {
                item.remove("showAllAcp");
                if item.contains_key("workspaceId") || item.contains_key("pendingWorkspaceIds") {
                    continue;
                }
                let ids = item
                    .remove("workspaceIds")
                    .unwrap_or_else(|| serde_json::json!([]));
                if ids.as_array().is_some_and(|v| v.len() == 1)
                    && ids[0].as_str().is_some_and(|id| counts.get(id) == Some(&1))
                {
                    item.insert("workspaceId".into(), ids[0].clone());
                } else {
                    item.insert("pendingWorkspaceIds".into(), ids);
                }
            }
        }
        Ok(serde_json::from_value(data)?)
    }

    pub(super) async fn read(raw: &str, acp: &acp::AcpManager) -> Result<Self> {
        let mut catalog = Self::from_snapshot(raw)?;
        // Old links could outlive the workspace. Never lock a project to a dead link.
        if raw.contains("\"workspaceIds\"") {
            for project in &mut catalog.projects {
                if let Some(id) = &project.workspace_id {
                    let unavailable = match acp.workspaces().get(id).await {
                        Ok(workspace) => workspace.archived,
                        Err(acp::AcpError::NotFound(_)) => true,
                        Err(_) => return Err(Error::Conflict("cannot check legacy workspace")),
                    };
                    if unavailable {
                        project.pending_workspace_ids = Some(vec![id.clone()]);
                        project.workspace_id = None;
                    }
                }
            }
        }
        Ok(catalog)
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
            for links in [&project.goal_ids, &project.task_ids]
                .into_iter()
                .chain(project.pending_workspace_ids.iter())
            {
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
            .projects(&self.acp)
            .await?
            .projects
            .iter()
            .any(|p| p.workspace_id.as_deref() == Some(id)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_keeps_ambiguous_links_pending() {
        let saved = serde_json::json!({"revision":5,"projects":[
            {"id":"a","name":"A","workspaceIds":["one"],"showAllAcp":true},
            {"id":"b","name":"B","workspaceIds":["two","three"],"goalIds":["g"]},
            {"id":"c","name":"C","workspaceIds":["two"]},
            {"id":"d","name":"D"}
        ]});
        let catalog = ProjectCatalog::from_snapshot(&saved.to_string()).unwrap();
        let projects = &catalog.projects;
        assert_eq!(projects[0].workspace_id.as_deref(), Some("one"));
        assert_eq!(projects[1].goal_ids, ["g"]);
        assert_eq!(
            projects[1].pending_workspace_ids.as_ref().unwrap(),
            &["two", "three"]
        );
        assert!(projects[2].workspace_id.is_none());
        assert_eq!(projects[3].pending_workspace_ids, Some(vec![]));
        let next = serde_json::to_string(&catalog).unwrap();
        assert_eq!(
            serde_json::to_string(&ProjectCatalog::from_snapshot(&next).unwrap()).unwrap(),
            next
        );
    }
}

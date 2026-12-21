//! Coordination between the skill ledger, workspaces, and recorded turns.
use super::*;
use crate::skills::install::{
    library::project::{
        BundleImport, CheckResult, Collection, ExportSelection, LockedSkill, Project, ProjectFile,
        RestoreRequest, SaveCollection, SkillLock, WriteLock,
    },
    sources::{self, SkillCandidate},
    studio::{Draft, DraftSummary, StudioRequest},
};

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| AcpError::Storage(e.to_string()))?
}

impl AcpManager {
    pub async fn skill_collections(&self) -> Result<Vec<Collection>> {
        let ctx = self.skill_management();
        blocking(move || ctx.collections()).await
    }

    pub async fn save_skill_collection(&self, req: SaveCollection) -> Result<Collection> {
        self.skill_management()
            .locked(move |ctx| ctx.save_collection(req))
            .await
    }

    pub async fn delete_skill_collection(&self, id: String, revision: String) -> Result<()> {
        self.skill_management()
            .locked(move |ctx| ctx.delete_collection(&id, &revision))
            .await
    }

    pub async fn export_skill_lock(&self, selection: ExportSelection) -> Result<SkillLock> {
        let (session_id, turn_id) = match (selection.names, selection.session_id, selection.turn_id)
        {
            (Some(names), None, None) => {
                let ctx = self.skill_management();
                return blocking(move || ctx.lock_selection(&names)).await;
            }
            (None, Some(id), turn) => (id, turn),
            _ => {
                return Err(AcpError::InvalidConfig(
                    "Select skills or a session.".into(),
                ));
            }
        };
        let mut skills = BTreeMap::new();
        for e in self.skill_history(None, Some(&session_id)).await? {
            if !e.read
                || turn_id.as_ref().is_some_and(|id| id != &e.turn_id)
                || matches!(&e.source, Some(SkillInstallSource::System { .. }))
                || crate::skills::system::SYSTEM_SKILLS
                    .iter()
                    .any(|system| system.id == e.name)
            {
                continue;
            }
            let (Some(digest), Some(executable), Some(source)) = (e.digest, e.executable, e.source)
            else {
                return Err(AcpError::Conflict(format!(
                    "{}: no verified version for this read in turn {}.",
                    e.name, e.turn_id
                )));
            };
            let skill = LockedSkill::from_version(
                e.name.clone(),
                digest,
                executable,
                e.version,
                &source,
                e.commit,
                e.tree,
            );
            if skills
                .get(&e.name)
                .is_some_and(|existing| existing != &skill)
            {
                return Err(AcpError::Conflict(format!(
                    "{}: multiple versions were read. Select a single turn.",
                    e.name
                )));
            }
            skills.insert(e.name, skill);
        }
        if skills.is_empty() {
            return Err(AcpError::InvalidConfig(
                "No verified skill reads in the selection.".into(),
            ));
        }
        SkillLock::new(skills.into_values().collect())
    }

    pub async fn export_skill_bundle(&self, selection: ExportSelection) -> Result<Vec<u8>> {
        let lock = self.export_skill_lock(selection).await?;
        let ctx = self.skill_management();
        blocking(move || ctx.export_bundle(lock)).await
    }

    pub async fn import_skill_bundle(&self, bytes: Vec<u8>) -> Result<BundleImport> {
        self.skill_plans.import_bundle(bytes).await
    }

    pub(super) async fn skill_project(&self, id: &str) -> Result<(Project, Workspace)> {
        let workspace = self.workspaces.get(id).await?;
        let root = PathBuf::from(&workspace.root_path);
        if workspace.archived
            || workspace.remote_root_path.is_some()
            || workspace.target_location_id.is_some()
        {
            return Err(AcpError::InvalidConfig(
                "Choose an active local project workspace.".into(),
            ));
        }
        let id = workspace.id.clone();
        let ctx = self.skill_library().await?;
        let project = blocking(move || Project::bind(id, root, &ctx)).await?;
        Ok((project, workspace))
    }

    pub async fn read_project_skill_lock(&self, id: &str) -> Result<ProjectFile> {
        let (project, _) = self.skill_project(id).await?;
        blocking(move || project.read()).await
    }

    pub async fn write_project_skill_lock(&self, req: WriteLock) -> Result<ProjectFile> {
        let (project, workspace) = self.skill_project(&req.workspace_id).await?;
        let file = self
            .skill_management()
            .locked(move |_| project.save(req))
            .await?;
        self.workspaces.announce_files_changed(&workspace);
        Ok(file)
    }

    pub async fn check_project_skills(&self, req: RestoreRequest) -> Result<Vec<CheckResult>> {
        let (project, _) = self.skill_project(&req.workspace_id).await?;
        let ctx = self.skill_management();
        blocking(move || ctx.check_project(project, req)).await
    }

    pub async fn preview_project_skills(
        &self,
        req: RestoreRequest,
    ) -> Result<library::PreviewResult> {
        let (project, _) = self.skill_project(&req.workspace_id).await?;
        self.skill_management()
            .preview_project(&self.skill_plans, project, req)
            .await
    }

    pub async fn skill_drafts(&self) -> Result<Vec<DraftSummary>> {
        let ctx = self.skill_management();
        blocking(move || ctx.studio_list()).await
    }

    pub async fn edit_skill_draft(&self, request: StudioRequest) -> Result<Draft> {
        self.skill_management()
            .locked(move |ctx| ctx.studio(request))
            .await
    }

    pub async fn delete_skill_draft(&self, name: String, revision: String) -> Result<()> {
        self.skill_management()
            .locked(move |ctx| ctx.studio_delete(&name, &revision))
            .await
    }

    pub async fn export_skill_draft(&self, name: String, revision: String) -> Result<Vec<u8>> {
        self.skill_management()
            .locked(move |ctx| ctx.studio_export(&name, &revision))
            .await
    }

    pub async fn package_skill_draft(
        &self,
        name: String,
        revision: String,
    ) -> Result<SkillCandidate> {
        let path = self
            .skill_management()
            .locked(move |ctx| ctx.studio_package(&name, &revision))
            .await?;
        sources::resolve(SkillInstallSource::Archive { path })
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| AcpError::InvalidConfig("No skill found in draft archive.".into()))
    }
}

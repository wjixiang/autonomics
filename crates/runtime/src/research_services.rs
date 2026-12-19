//! Shared stores and clients used by the gateway and ACP.

use agentik_core::TursoAgentStorage;
use agentik_core::storage::AgentStorage;
use local_fs::LocalStore;
use std::sync::Arc;
use wiki::service::WikiHandle;

use crate::config::RuntimeConfig;
use crate::error::{Error, Result};

use crate::storage_dirs::{
    ensure_runtime_dirs, literature_root, wiki_attachments_root, workspace_root,
};

/// Research services shared by the gateway and ACP.
#[derive(Clone)]
pub struct ResearchServices {
    pub workspace: Arc<LocalStore>,
    pub literature_files: Arc<bib_base::LiteratureFiles>,
    pub storage: Arc<dyn AgentStorage>,
    pub bib: Arc<bib_base::BibShared>,
    pub wiki: Arc<WikiHandle>,
    pub datalake: Arc<data_lake::DataLake>,
    pub opengwas: Arc<opengwas::OpengwasClient>,
    pub state_dir: std::path::PathBuf,
}

impl ResearchServices {
    /// Open the research stores and the archive used for existing Wiki agent cards.
    pub async fn open(config: &RuntimeConfig) -> Result<Self> {
        ensure_runtime_dirs(config)?;
        let workspace = Arc::new(LocalStore::new(workspace_root(config)));
        let literature_files = Arc::new(
            bib_base::LiteratureFiles::new(literature_root(config))
                .with_workspace(workspace_root(config)),
        );
        let storage: Arc<dyn AgentStorage> = open_agent_storage(config).await?;
        let opengwas = Arc::new(
            opengwas::OpengwasClient::with_dynamic_auth(
                config.opengwas_token.as_deref(),
                config.opengwas_cache_dir.clone(),
            )
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "invalid OpenGWAS token; starting without auth");
                opengwas::OpengwasClient::with_dynamic_auth(None, config.opengwas_cache_dir.clone())
                    .expect("default OpenGWAS client")
            }),
        );
        let bib = open_bibliography(config, &workspace, &literature_files).await?;
        bib.apply_external_credentials(&bib_external_credentials(&config.external_resources));
        let wiki = open_wiki(config, storage.clone()).await?;
        let datalake = Arc::new(
            data_lake::DataLake::open(config.state_dir.join("datalake.db"))
                .await
                .map_err(|error| Error::Other(format!("open data lake: {error}")))?,
        );

        Ok(Self {
            workspace,
            literature_files,
            storage,
            bib,
            wiki,
            datalake,
            opengwas,
            state_dir: config.state_dir.clone(),
        })
    }

    /// Apply updated `external.resources` credentials live across every shared
    /// literature client, and the OpenGWAS client.
    pub fn apply_external_resources(&self, ext: &autonomics_config::ExternalResourcesConfig) {
        self.bib
            .apply_external_credentials(&bib_external_credentials(ext));
        let cache_dir = ext
            .opengwas_cache_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(std::path::PathBuf::from);
        if let Err(error) = self
            .opengwas
            .update_credentials(ext.opengwas_token.as_deref(), cache_dir)
        {
            tracing::warn!(%error, "failed to update OpenGWAS credentials");
        }
    }
}

async fn open_agent_storage(config: &RuntimeConfig) -> Result<Arc<TursoAgentStorage>> {
    let agent_db = config.agent_db.clone();
    tracing::info!(
        "ResearchServices::open: opening agent storage at {}",
        agent_db.display()
    );
    let store = match TursoAgentStorage::open(&agent_db).await {
        Ok(s) => {
            tracing::info!(path = %agent_db.display(), "agent storage opened");
            s
        }
        Err(e) => {
            return Err(Error::Storage(e));
        }
    };
    Ok(Arc::new(store))
}

/// Open the wiki knowledge db + attachment blob backend and start the
/// wiki worker. Unconditional — the feature has no gate: the db lives at
/// `config.wiki_db_path`, blobs under the `/wiki-attachments` VFS mount
/// (rooted at `state_dir/wiki-attachments`, ensured by `vfs_setup`), every
/// agent gets the read tool group.
async fn open_wiki(
    config: &RuntimeConfig,
    agent_storage: Arc<dyn AgentStorage>,
) -> Result<Arc<WikiHandle>> {
    let wiki_db = config.wiki_db_path.clone();
    tracing::info!(
        path = %wiki_db.display(),
        "ResearchServices::open: opening wiki knowledge db"
    );
    let blobs = wiki::storage::local_blob::LocalBlobStore::new(wiki_attachments_root(config));
    let storage =
        wiki::storage::turso_wiki_storage::TursoWikiStorage::open(&wiki_db.to_string_lossy())
            .await
            .map_err(|error| Error::Other(format!("open wiki storage: {error}")))?
            .with_blob_store(blobs);
    let artifacts = storage
        .artifact_store()
        .await
        .map_err(|error| Error::Other(format!("open wiki artifact store: {error}")))?;
    Ok(Arc::new(
        wiki::service::start_with_agent_storage(Arc::new(storage), agent_storage)
            .with_artifact_store(artifacts),
    ))
}

/// Convert unified `external.resources` config to the bibliography client
/// credential bundle.
fn bib_external_credentials(
    ext: &autonomics_config::ExternalResourcesConfig,
) -> bib_base::ExternalResourceCredentials {
    bib_base::ExternalResourceCredentials {
        pubmed_api_key: ext.pubmed_api_key.clone(),
        pubmed_email: ext.pubmed_email.clone(),
        pubmed_tool: ext.pubmed_tool.clone(),
        openalex_api_key: ext.openalex_api_key.clone(),
        crossref_mailto: ext.crossref_mailto.clone(),
        crossref_plus_api_token: ext.crossref_plus_api_token.clone(),
        semantic_scholar_api_key: ext.semantic_scholar_api_key.clone(),
    }
}

/// Open the bibliography store + literature gateway once; every agent
/// that enables bibliography shares this handle and its connection pool.
async fn open_bibliography(
    config: &RuntimeConfig,
    workspace: &Arc<LocalStore>,
    files: &Arc<bib_base::LiteratureFiles>,
) -> Result<Arc<bib_base::BibShared>> {
    let bib_db_path = config.bib_db_path.clone();
    tracing::info!(
        "ResearchServices::open: opening bibliography db at {}",
        bib_db_path.display()
    );
    let bib = Arc::new(
        bib_base::BibShared::open_with_storage(
            &bib_db_path,
            config.bib_http.clone(),
            Some(workspace.clone()),
            Some(files.clone()),
        )
        .await?
        .with_file_storage(files.clone()),
    );
    Ok(bib)
}

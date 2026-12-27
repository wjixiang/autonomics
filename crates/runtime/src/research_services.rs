//! Shared stores and clients used by the gateway and ACP.

use embedding_runtime::EmbeddingManager;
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
    pub embeddings: Arc<EmbeddingManager>,
    pub workspace: Arc<LocalStore>,
    pub browser_downloads: Arc<LocalStore>,
    pub literature_files: Arc<bib_base::LiteratureFiles>,
    pub bib: Arc<bib_base::BibShared>,
    pub wiki: Arc<WikiHandle>,
    pub datalake: Arc<data_lake::DataLake>,
    pub state_dir: std::path::PathBuf,
}

impl ResearchServices {
    /// Open the shared research stores.
    pub async fn open(config: &RuntimeConfig) -> Result<Self> {
        let store = autonomics_config::ConfigStore::open(&config.app_db_path)
            .map_err(|e| Error::Other(e.to_string()))?;
        Self::open_with_store(config, Arc::new(store)).await
    }

    pub async fn open_with_store(
        config: &RuntimeConfig,
        store: Arc<autonomics_config::ConfigStore>,
    ) -> Result<Self> {
        Self::open_with_embeddings(
            config,
            Arc::new(EmbeddingManager::new(store).with_native(
                embedding_runtime::NativeRuntime::bundled(&config.state_dir).with_libraries(vec![
                    config.bib_db_path.clone(),
                    config.wiki_db_path.clone(),
                ]),
            )),
        )
        .await
    }

    pub async fn open_with_embeddings(
        config: &RuntimeConfig,
        embeddings: Arc<EmbeddingManager>,
    ) -> Result<Self> {
        ensure_runtime_dirs(config)?;
        let workspace = Arc::new(LocalStore::new(workspace_root(config)));
        let browser_downloads = Arc::new(LocalStore::new(
            crate::storage_dirs::browser_download_root(config),
        ));
        let literature_files = Arc::new(
            bib_base::LiteratureFiles::new(literature_root(config))
                .with_workspace(workspace_root(config)),
        );
        let bib = open_bibliography(config, &literature_files, embeddings.clone()).await?;
        bib.apply_external_credentials(&bib_external_credentials(&config.external_resources));
        let wiki = open_wiki(config, embeddings.clone()).await?;
        let datalake = Arc::new(
            data_lake::DataLake::open(config.state_dir.join("datalake.db"))
                .await
                .map_err(|error| Error::Other(format!("open data lake: {error}")))?,
        );

        Ok(Self {
            embeddings,
            workspace,
            browser_downloads,
            literature_files,
            bib,
            wiki,
            datalake,
            state_dir: config.state_dir.clone(),
        })
    }

    /// Apply updated `external.resources` credentials live across every shared
    /// literature client.
    pub fn apply_external_resources(&self, ext: &autonomics_config::ExternalResourcesConfig) {
        self.bib
            .apply_external_credentials(&bib_external_credentials(ext));
    }
}

/// Open the wiki knowledge db + attachment blob backend and start the
/// wiki worker. Unconditional — the feature has no gate: the db lives at
/// `config.wiki_db_path`, blobs under the `/wiki-attachments` VFS mount
/// (rooted at `state_dir/wiki-attachments`, ensured by `vfs_setup`), every
/// agent gets the read tool group.
async fn open_wiki(
    config: &RuntimeConfig,
    embeddings: Arc<EmbeddingManager>,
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
        wiki::service::start(Arc::new(storage))
            .with_artifact_store(artifacts)
            .with_embedding_resolver(embeddings),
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
    files: &Arc<bib_base::LiteratureFiles>,
    embeddings: Arc<EmbeddingManager>,
) -> Result<Arc<bib_base::BibShared>> {
    let bib_db_path = config.bib_db_path.clone();
    tracing::info!(
        "ResearchServices::open: opening bibliography db at {}",
        bib_db_path.display()
    );
    let bib = Arc::new(
        bib_base::BibShared::open_with_storage_and_embeddings(
            &bib_db_path,
            config.bib_http.clone(),
            Some(files.clone()),
            Some(embeddings),
        )
        .await?,
    );
    Ok(bib)
}

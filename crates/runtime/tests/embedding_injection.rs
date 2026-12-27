use async_trait::async_trait;
use runtime::{ResearchServices, RuntimeConfig, embedding_runtime::*};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use text_embedding::{
    EmbeddingGrant, EmbeddingInput, EmbeddingOutput, LibraryKind, Purpose, ResolveError,
    TextEmbedder,
};

#[derive(Default)]
struct Driver(AtomicUsize);

#[async_trait]
impl ManagedDriver for Driver {
    fn installed(&self, _: &EmbeddingPreset) -> bool {
        true
    }
    async fn connect(
        &self,
        profile: &EmbeddingProfile,
        _: &EmbeddingGrant,
        _: Purpose,
    ) -> Result<Arc<dyn TextEmbedder>, ResolveError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(Arc::new(Fake(profile.space_id.clone())))
    }
}

struct Fake(String);
#[async_trait]
impl TextEmbedder for Fake {
    fn signature(&self) -> String {
        self.0.clone()
    }
    async fn embed(
        &self,
        _: &EmbeddingInput,
    ) -> text_embedding::provider::error::Result<EmbeddingOutput> {
        Ok(EmbeddingOutput::new(self.signature(), vec![1. / 32.; 1024]))
    }
}

#[tokio::test]
async fn both_libraries_use_one_lazy_resolver_and_check_grants_before_connecting() {
    let tmp = tempfile::tempdir().unwrap();
    let state = tmp.path();
    let config = RuntimeConfig {
        state_dir: state.to_owned(),
        data_dir: state.join("data"),
        app_db_path: state.join("app.db"),
        wiki_db_path: state.join("wiki.db"),
        bib_db_path: state.join("bib.db"),
        acp_db_path: state.join("acp.db"),
        browser_download_dir: None,
        ..Default::default()
    };
    let driver = Arc::new(Driver::default());
    let store = autonomics_config::ConfigStore::open(&config.app_db_path).unwrap();
    let manager = EmbeddingManager::new(Arc::new(store)).with_driver(driver.clone());
    let host = ResearchServices::open_with_embeddings(&config, Arc::new(manager))
        .await
        .unwrap();
    let mut grant = EmbeddingGrant {
        library_id: "wiki-test".into(),
        kind: LibraryKind::Wiki,
        profile: host.embeddings.profiles().unwrap().default_profile,
        authorization_generation: 1,
        allow_query: true,
        allow_index: false,
    };
    let bib = &host.bib.bib;
    assert!(matches!(
        bib.resolve_embedding(&grant, Purpose::Query).await,
        Err(ResolveError::Denied)
    ));
    assert!(matches!(
        host.wiki.resolve_embedding(&grant, Purpose::Index).await,
        Err(ResolveError::Denied)
    ));
    assert_eq!(driver.0.load(Ordering::SeqCst), 0);
    let wiki = host
        .wiki
        .resolve_embedding(&grant, Purpose::Query)
        .await
        .unwrap();
    grant.kind = LibraryKind::Bibliography;
    grant.library_id = "bib-test".into();
    grant.allow_index = true;
    let index = bib.resolve_embedding(&grant, Purpose::Index).await.unwrap();
    assert_eq!(driver.0.load(Ordering::SeqCst), 2);
    let vector = wiki
        .provider
        .embed(&EmbeddingInput::new("q", "检索"))
        .await
        .unwrap();
    assert_eq!(vector.model_signature, index.provider.signature());
    assert_eq!(vector.vector.len(), index.dimensions);
    let duplicates = [
        EmbeddingInput::new("same", "a"),
        EmbeddingInput::new("same", "b"),
    ];
    assert!(index.provider.batch_embed(&duplicates).await.is_err());
}

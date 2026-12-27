//! Isolated loopback host for bibliography management integration tests.
//! Uses a temporary state directory for both the database and objects.
use axum::Router;
use bib_base::BibShared;
use std::sync::Arc;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let state = tempfile::tempdir()?;
    // Restart tests can reopen only a synthetic directory marked by their harness.
    let test_dir = std::env::var_os("BIB_TEST_FIXTURE_DIR").map(std::path::PathBuf::from);
    let root = test_dir.as_deref().unwrap_or(state.path());
    if test_dir.is_some() {
        assert!(root.join(".synthetic-fixture").is_file());
    }
    let wiki_store = wiki::storage::turso_wiki_storage::TursoWikiStorage::open(
        root.join("wiki.db").to_str().unwrap(),
    )
    .await?
    .with_blob_store(wiki::storage::blob::MemoryBlobStore::new());
    let wiki = Arc::new(wiki::service::start(Arc::new(wiki_store)));
    let storage = Arc::new(bib_base::LiteratureFiles::new(root.join("literature")));
    let shared = BibShared::open_with_storage(
        root.join("bib.db"),
        bib_base::BibHttpOptions::default(),
        Some(storage),
    )
    .await?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    println!("BIB_MANAGEMENT_ADDR={}", listener.local_addr()?);
    let app = Router::new()
        .merge(api_server::replica::admin(shared.clone()))
        .merge(api_server::replica::members(shared.clone()))
        .nest("/api/v1/wiki", api_server::wiki::router(wiki))
        .nest("/api/v1/bib", api_server::bib::router(shared));
    axum::serve(listener, app).await?;
    Ok(())
}

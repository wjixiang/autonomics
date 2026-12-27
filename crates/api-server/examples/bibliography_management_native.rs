//! Isolated loopback host for bibliography management integration tests.
//! Uses a temporary state directory for both the database and objects.
use axum::Router;
use bib_base::BibShared;
use std::sync::Arc;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let state = tempfile::tempdir()?;
    let storage = Arc::new(bib_base::LiteratureFiles::new(
        state.path().join("literature"),
    ));
    let shared = BibShared::open_with_storage(
        state.path().join("bib.db"),
        bib_base::BibHttpOptions::default(),
        Some(storage),
    )
    .await?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    println!("BIB_MANAGEMENT_ADDR={}", listener.local_addr()?);
    let app = Router::new().nest("/api/v1/bib", api_server::bib::router(shared));
    axum::serve(listener, app).await?;
    Ok(())
}

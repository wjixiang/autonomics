//! A trusted local publisher atomically replaces current.json. URL components
//! only select manifest entries, never filesystem paths.
use axum::{
    Json, Router,
    extract::{Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::PathBuf, sync::Arc};
use tokio::{fs, sync::Mutex};

#[derive(Deserialize)]
struct Manifest {
    api: u32,
    files: HashMap<String, (String, String)>,
}

#[derive(Default)]
struct Cache {
    versions: HashMap<String, Arc<Manifest>>,
}

#[derive(Clone)]
struct Store {
    root: PathBuf,
    cache: Arc<Mutex<Cache>>,
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

impl Store {
    async fn read(&self, id: &str) -> Option<Vec<u8>> {
        if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let path = self.root.join(id);
        if !fs::symlink_metadata(&path).await.ok()?.is_file() {
            return None;
        }
        let bytes = fs::read(path).await.ok()?;
        (digest(&bytes) == id).then_some(bytes)
    }

    async fn load(&self, key: &str) -> Option<(String, Arc<Manifest>)> {
        let ids: Vec<String> =
            serde_json::from_slice(&fs::read(self.root.join("current.json")).await.ok()?).ok()?;
        let mut cache = self.cache.lock().await;
        cache.versions.retain(|id, _| ids.contains(id));
        for (i, id) in ids.into_iter().take(2).enumerate() {
            if i > 0 && !super::hashed(key) {
                break;
            }
            if key == "/" || !cache.versions.contains_key(&id) {
                let manifest: Manifest = serde_json::from_slice(&self.read(&id).await?).ok()?;
                if manifest.api != 1 || !manifest.files.contains_key("/") {
                    return None;
                }
                cache.versions.insert(id.clone(), Arc::new(manifest));
            }
            let manifest = cache.versions.get(&id)?;
            if manifest.files.contains_key(key) {
                return Some((id, manifest.clone()));
            }
        }
        None
    }
}

async fn serve(State(store): State<Store>, req: Request) -> Response {
    let key = req.uri().path();
    let Some((_, manifest)) = store.load(key).await else {
        return if key == "/" {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::NOT_FOUND
        }
        .into_response();
    };
    let (id, mime) = &manifest.files[key];
    let Some(bytes) = store.read(id).await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    (
        [
            (header::CONTENT_TYPE, mime.as_str()),
            (header::CACHE_CONTROL, super::cache_policy(key)),
        ],
        bytes,
    )
        .into_response()
}

async fn version(State(store): State<Option<Store>>) -> Response {
    let gui = if let Some(store) = store {
        let Some((id, manifest)) = store.load("/").await else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        if store.read(&manifest.files["/"].0).await.is_none() {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        id
    } else {
        digest(super::GUI_INDEX.as_bytes())
    };
    Json(json!({
        "status": "ok",
        "version": env!("CARGO_PKG_VERSION"),
        "gui": gui,
        "api": 1,
        "commit": option_env!("SCIFLEET_BUILD_COMMIT")
    }))
    .into_response()
}

pub(super) fn router(embedded: Router) -> Router {
    let store = std::env::var_os("SCIFLEET_GUI_DIR")
        .filter(|v| !v.is_empty())
        .map(|root| Store {
            root: root.into(),
            cache: Default::default(),
        });
    let info = Router::new()
        .route("/api/version", get(version))
        .route("/api/ready", get(version))
        .with_state(store.clone());
    let gui = if let Some(store) = store {
        Router::new()
            .route("/", get(serve))
            .route("/assets/{*path}", get(serve))
            .route("/manifest.webmanifest", get(serve))
            .route("/icons/{name}", get(serve))
            .route("/excalidraw/fonts/{*path}", get(serve))
            .with_state(store)
    } else {
        embedded
    };
    gui.merge(info)
}

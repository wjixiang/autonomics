use axum::{
    Router,
    extract::Path,
    http::{StatusCode, header},
    response::{Html, IntoResponse},
    routing::get,
};

const GUI_INDEX: &str = include_str!("../../gui-dist/index.html");
const GUI_MANIFEST: &str = include_str!("../../gui-dist/manifest.webmanifest");

// The bundle build generates these tables. Inline modules let rustfmt inspect
// this source on a clean checkout before the bundle exists.
mod assets {
    include!("../../gui-dist/gui-assets.rs");
}

mod fonts {
    include!("../../gui-dist/gui-fonts.rs");
}

/// The browser frontend.
///
/// The page is a static shell: no credential is embedded in it. The
/// SPA authenticates with the `HttpOnly` session cookie it gets from
/// `POST /api/session`, so the daemon's bearer token never appears in
/// the HTML, in a JS global, or in the browser's devtools.
pub fn router() -> Router {
    external::router(embedded())
}

mod external;

fn hashed(path: &str) -> bool {
    let Some(name) = path.strip_prefix("/assets/") else {
        return false;
    };
    let Some((base, _)) = name.rsplit_once('.') else {
        return false;
    };
    let bytes = base.as_bytes();
    bytes.len() > 9
        && bytes[bytes.len() - 9] == b'-'
        && bytes[bytes.len() - 8..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn cache_policy(path: &str) -> &'static str {
    if hashed(path) {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

fn embedded() -> Router {
    Router::new()
        .route("/", get(gui_index))
        .route("/assets/{*path}", get(gui_asset))
        .route("/manifest.webmanifest", get(gui_manifest))
        .route("/icons/{name}", get(gui_icon))
        .route("/excalidraw/fonts/{*path}", get(excalidraw_font))
}

async fn gui_index() -> impl IntoResponse {
    ([(header::CACHE_CONTROL, "no-cache")], Html(GUI_INDEX))
}

async fn gui_asset(Path(path): Path<String>) -> axum::response::Response {
    let Ok(index) = assets::ASSETS.binary_search_by_key(&path.as_str(), |(name, _, _)| *name)
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (_, mime, bytes) = assets::ASSETS[index];
    (
        [
            (header::CONTENT_TYPE, mime),
            (
                header::CACHE_CONTROL,
                cache_policy(&format!("/assets/{path}")),
            ),
        ],
        bytes,
    )
        .into_response()
}

async fn gui_manifest() -> impl IntoResponse {
    (
        [
            (
                header::CONTENT_TYPE,
                "application/manifest+json; charset=utf-8",
            ),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        GUI_MANIFEST,
    )
}

async fn gui_icon(Path(name): Path<String>) -> axum::response::Response {
    let (mime, bytes): (_, &[u8]) = match name.as_str() {
        "scifleet.svg" => (
            "image/svg+xml",
            include_bytes!("../../gui-dist/icons/scifleet.svg"),
        ),
        "scifleet-180.png" => (
            "image/png",
            include_bytes!("../../gui-dist/icons/scifleet-180.png"),
        ),
        "scifleet-192.png" => (
            "image/png",
            include_bytes!("../../gui-dist/icons/scifleet-192.png"),
        ),
        "scifleet-512.png" => (
            "image/png",
            include_bytes!("../../gui-dist/icons/scifleet-512.png"),
        ),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    (
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        bytes,
    )
        .into_response()
}

/// A font Excalidraw resolves through `EXCALIDRAW_ASSET_PATH`. Only the
/// embedded files are served: the Gateway reads nothing from disk, and the
/// editor never falls back to its public CDN for what is listed here.
async fn excalidraw_font(Path(path): Path<String>) -> axum::response::Response {
    let Some((_, bytes)) = fonts::FONT_FILES.iter().find(|(name, _)| *name == path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    (
        [
            (header::CONTENT_TYPE, "font/woff2"),
            (header::CACHE_CONTROL, "public, max-age=86400"),
        ],
        *bytes,
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    #[tokio::test]
    async fn index_carries_no_credential() {
        let response = router()
            .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert!(response.status().is_success());
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = std::str::from_utf8(&body).unwrap();
        // No bootstrap script, no token placeholder: the page is a
        // static shell and the SPA authenticates with a cookie.
        assert!(!body.contains("__SCIFLEET_GATEWAY_TOKEN__"), "{body}");
        assert!(!body.to_lowercase().contains("token"), "{body}");
    }

    #[tokio::test]
    async fn serves_embedded_assets() {
        let app = router();
        for (uri, mime) in [
            (
                "/manifest.webmanifest",
                "application/manifest+json; charset=utf-8",
            ),
            ("/icons/scifleet.svg", "image/svg+xml"),
            ("/icons/scifleet-180.png", "image/png"),
            ("/icons/scifleet-192.png", "image/png"),
            ("/icons/scifleet-512.png", "image/png"),
        ] {
            let response = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert!(response.status().is_success(), "{uri}");
            assert_eq!(response.headers()[header::CONTENT_TYPE], mime);
        }
    }

    #[tokio::test]
    async fn serves_only_embedded_build_assets() {
        let app = router();
        assert!(assets::ASSETS.iter().any(|(name, _, _)| {
            GUI_INDEX.contains(&format!("/assets/{name}")) && name.ends_with(".js")
        }));
        assert!(assets::ASSETS.iter().any(|(name, _, _)| {
            !GUI_INDEX.contains(&format!("/assets/{name}")) && name.ends_with(".js")
        }));
        for &(name, mime, bytes) in assets::ASSETS {
            let uri = format!("/assets/{name}");
            let response = app
                .clone()
                .oneshot(Request::builder().uri(&uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{uri}");
            assert_eq!(response.headers()[header::CONTENT_TYPE], mime, "{uri}");
            assert_eq!(
                axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap()
                    .as_ref(),
                bytes,
                "{uri}"
            );
        }
        for uri in ["/assets/missing.js", "/assets/../index.html"] {
            let response = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{uri}");
        }
    }

    #[tokio::test]
    async fn serves_only_the_embedded_drawing_fonts() {
        let (name, bytes) = fonts::FONT_FILES
            .iter()
            .find(|(name, _)| name.starts_with("Excalifont/"))
            .expect("the bundle carries Excalifont");
        assert!(bytes.starts_with(b"wOF2"));
        assert!(
            fonts::FONT_FILES
                .iter()
                .all(|(name, _)| name.contains('/') && !name.contains("..")),
            "font names are family/file"
        );
        let response = router()
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/excalidraw/fonts/{name}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "font/woff2");
        assert_eq!(
            axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            *bytes
        );
        for path in [
            "/excalidraw/fonts/Excalifont/missing.woff2",
            "/excalidraw/fonts/../index.html",
            "/excalidraw/fonts/Excalifont/../../Cargo.toml",
        ] {
            let response = router()
                .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        }
    }
}

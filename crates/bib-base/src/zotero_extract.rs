//! SDT extraction, quote anchoring, and persistence.
//! The Rust extractor produces a text projection, SDT source maps, and
//! content-addressed PNGs stored alongside the attachment.

use async_trait::async_trait;
use bib_types::FileFormat;
use serde_json::Value;

use crate::stored_files::{
    attachment_figure_object_path, figure_object_path, sanitize_figure_name,
};
use crate::{Error, ExtractedText, LiteratureFiles, Result, TextExtractor};

mod anchor;
mod native;

#[derive(Default)]
pub struct RustPdfExtractor;

pub use RustPdfExtractor as ZoteroExtractor;

impl RustPdfExtractor {
    /// Extract an owned PDF on a bounded blocking worker.
    pub async fn extract_native(bytes: Vec<u8>) -> Result<ExtractedText> {
        // The blocking worker keeps its permit even if its caller is dropped.
        static RUNNERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
        let permit = RUNNERS
            .acquire()
            .await
            .map_err(|error| Error::Unknown(error.to_string()))?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            native::extract(bytes)
        })
        .await
        .map_err(|error| Error::Unknown(format!("Rust PDF worker failed: {error}")))?
    }
}

pub(crate) struct PdfQuoteGeometry {
    pub page: u32,
    pub rects: Vec<crate::types::AnnotationRect>,
}

/// Fail closed before inserting a note if its source PDF cannot be positioned.
pub(crate) async fn anchor_pdf_quote(
    storage: &LiteratureFiles,
    article_id: &str,
    attachment_key: Option<&str>,
    fulltext: &bib_types::FullText,
    quote: &str,
) -> Result<PdfQuoteGeometry> {
    let object = crate::stored_files::structured_object_path(article_id, attachment_key);
    let path = crate::stored_files::literature_address(&object).expect("SDT path");
    let bytes = match crate::extraction::read_full(storage, &path).await {
        Ok(bytes) => Ok(bytes),
        Err(error) if error.is_not_found() && attachment_key.is_some() => {
            let legacy = crate::stored_files::structured_object_path(article_id, None);
            crate::extraction::read_full(
                storage,
                &crate::stored_files::literature_address(&legacy).expect("SDT path"),
            )
            .await
        }
        Err(error) => Err(error),
    }
    .map_err(|error| {
        Error::Anchor(format!(
            "PDF source map unavailable: {error}; open Reading Mode to generate it, then retry"
        ))
    })?;
    let cache: StructuredCache = serde_json::from_slice(&bytes)?;
    if !cache.matches(fulltext) {
        return Err(Error::Anchor(
            "PDF source map is stale; re-extract the attachment before retrying".into(),
        ));
    }
    let quote = quote.to_owned();
    tokio::task::spawn_blocking(move || anchor::resolve(&cache.structure, &quote))
        .await
        .map_err(|error| Error::Anchor(format!("PDF quote resolver failed: {error}")))?
}

#[async_trait]
impl TextExtractor for RustPdfExtractor {
    fn name(&self) -> &'static str {
        native::NAME
    }

    async fn extract(&self, content: &[u8], format: FileFormat) -> Result<ExtractedText> {
        if format != FileFormat::Pdf {
            return Err(Error::Unknown("Rust PDF extraction expects a PDF".into()));
        }
        Self::extract_native(content.to_vec()).await
    }
}

pub(crate) fn remove_failed_figures(
    extracted: &mut ExtractedText,
    failed: &std::collections::HashSet<String>,
) {
    fn prune(node: &mut Value, failed: &std::collections::HashSet<String>) {
        if node["type"] == "image"
            && node["imageRef"]
                .as_str()
                .is_some_and(|name| failed.contains(name))
            && let Some(map) = node.as_object_mut()
        {
            map.remove("imageRef");
        }
        if let Some(children) = node.get_mut("content").and_then(Value::as_array_mut) {
            for child in children {
                prune(child, failed);
            }
        }
    }
    if let Some(structure) = extracted.structure.as_mut() {
        prune(structure, failed);
        extracted.text = extracted
            .text
            .split("\n\n")
            .filter(|paragraph| {
                !paragraph.starts_with("![PDF page ")
                    || !paragraph
                        .split_once("](images/")
                        .and_then(|(_, tail)| tail.strip_suffix(')'))
                        .is_some_and(|name| failed.contains(name))
            })
            .collect::<Vec<_>>()
            .join("\n\n");
    }
    extracted
        .images
        .retain(|image| !failed.contains(&image.name));
}

/// Collect the `imageRef` names a Zotero SDT structure carries, deduplicated,
/// in document order. These are the figure objects an extraction wrote next
/// to the sidecar; the entry-point cleanup paths use this as the Zotero-row
/// counterpart of `scan_image_refs` on extracted markdown.
pub fn scan_structure_image_refs(structure: &Value) -> Vec<String> {
    let mut refs: Vec<String> = Vec::new();
    collect_image_refs(structure, &mut refs);
    refs
}

fn collect_image_refs(node: &Value, refs: &mut Vec<String>) {
    match node {
        Value::Array(items) => {
            for item in items {
                collect_image_refs(item, refs);
            }
        }
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("image")
                && let Some(name) = map.get("imageRef").and_then(Value::as_str)
                // Strict match, as in `decode_output_images`: a name that
                // normalization would rewrite is not one the host wrote.
                && let Some(sanitized) = sanitize_figure_name(name)
                && sanitized == name
                && !refs.contains(&sanitized)
            {
                refs.push(sanitized);
            }
            for (_, child) in map {
                collect_image_refs(child, refs);
            }
        }
        _ => {}
    }
}

/// Cache envelope binds the semantic document to the exact original file and
/// records the upstream versions needed to invalidate old derived objects.
#[derive(serde::Serialize, serde::Deserialize)]
pub struct StructuredCache {
    pub file_path: String,
    pub file_hash: Option<String>,
    pub structure: Value,
}

impl StructuredCache {
    pub fn matches(&self, fulltext: &bib_types::FullText) -> bool {
        let supported_processor = Some(15)
            == self
                .structure
                .pointer("/metadata/processor/version")
                .and_then(Value::as_u64)
            || native::is_native(&self.structure);
        self.file_path == fulltext.file_path
            && self.file_hash == fulltext.file_hash
            && self.structure.get("schemaVersion").and_then(Value::as_str) == Some("1.2.0")
            && self.structure.get("content").is_some_and(Value::is_array)
            && self
                .structure
                .pointer("/catalog/pages")
                .is_some_and(Value::is_array)
            && supported_processor
            && self
                .structure
                .pointer("/metadata/processor/type")
                .and_then(Value::as_str)
                == Some("pdf")
    }
}

pub async fn store_structure(
    storage: &LiteratureFiles,
    article_id: &str,
    attachment_key: Option<&str>,
    fulltext: &bib_types::FullText,
    structure: Option<&Value>,
) -> std::result::Result<(), String> {
    let object = crate::stored_files::structured_object_path(article_id, attachment_key);
    let path = crate::stored_files::literature_address(&object).expect("SDT path is VFS");
    if let Some(structure) = structure {
        let cache = StructuredCache {
            file_path: fulltext.file_path.clone(),
            file_hash: fulltext.file_hash.clone(),
            structure: structure.clone(),
        };
        let bytes = serde_json::to_vec(&cache).map_err(|error| error.to_string())?;
        storage
            .write_bytes(&path, bytes)
            .await
            .map_err(|error| format!("storing Zotero structure: {error}"))
    } else {
        // An OCR/cloud fallback must not leave a previous run's source map
        // live — nor the Zotero-rendered figures only it still referenced.
        delete_structure_figures(storage, article_id, attachment_key, &path).await;
        storage
            .delete(&path)
            .await
            .map_err(|error| format!("removing stale Zotero structure: {error}"))
    }
}

/// Best-effort removal of the figure objects an existing SDT sidecar
/// references. Called right before the sidecar itself goes away, when no
/// other artifact can still name those files.
async fn delete_structure_figures(
    storage: &LiteratureFiles,
    article_id: &str,
    attachment_key: Option<&str>,
    sidecar_virtual_path: &str,
) {
    let Ok(bytes) = crate::extraction::read_full(storage, sidecar_virtual_path).await else {
        return;
    };
    let Ok(cache) = serde_json::from_slice::<StructuredCache>(&bytes) else {
        return;
    };
    for name in scan_structure_image_refs(&cache.structure) {
        let object = match attachment_key {
            Some(key) => attachment_figure_object_path(article_id, key, &name),
            None => figure_object_path(article_id, &name),
        };
        let Some(path) = crate::stored_files::literature_address(&object) else {
            continue;
        };
        if let Err(error) = storage.delete(&path).await {
            tracing::warn!(path = %path, error = %error, "failed to remove Zotero figure");
        }
    }
}

/// Read a validated cache or generate SDT on demand. Existing plaintext remains
/// available if the structured extractor fails. All callers share the normal
/// extraction semaphore; the gate also coalesces repeated Reading Mode opens.
pub async fn structured_fulltext(
    shared: &crate::BibShared,
    article_id: &str,
    attachment_key: Option<&str>,
    generate: bool,
) -> Result<Option<Value>> {
    static GENERATION: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    let _generation = if generate {
        Some(
            GENERATION
                .get_or_init(|| tokio::sync::Mutex::new(()))
                .lock()
                .await,
        )
    } else {
        None
    };
    let key = if let Some(key) = attachment_key {
        Some(key.to_owned())
    } else {
        shared
            .bib
            .zotero_attachment(article_id)
            .await?
            .map(|attachment| attachment.key)
    };
    let fulltext = match key.as_deref() {
        Some(key) => shared.bib.get_attachment_fulltext(article_id, key).await?,
        None => shared.bib.get_fulltext(article_id).await?,
    }
    .ok_or_else(|| Error::Unknown("PDF attachment was not found".into()))?;
    if fulltext.file_format != FileFormat::Pdf {
        return Err(Error::Unknown(
            "Reading Mode requires a PDF attachment".into(),
        ));
    }
    let storage = shared
        .file_storage
        .as_ref()
        .ok_or_else(|| Error::Unknown("bibliography VFS storage is not configured".into()))?;
    let object = crate::stored_files::structured_object_path(article_id, key.as_deref());
    let path = crate::stored_files::literature_address(&object).expect("SDT VFS path");
    match crate::extraction::read_full(storage, &path).await {
        Ok(bytes) => {
            if let Ok(cache) = serde_json::from_slice::<StructuredCache>(&bytes) {
                if cache.matches(&fulltext) {
                    return Ok(Some(cache.structure));
                }
            }
        }
        Err(error) if error.is_not_found() => {}
        Err(error) => return Err(Error::Unknown(format!("reading Zotero structure: {error}"))),
    }
    if !generate {
        return Ok(None);
    }
    let _permit = shared
        .extraction_permits
        .acquire()
        .await
        .map_err(|error| Error::Unknown(error.to_string()))?;
    let original = crate::stored_files::literature_address(&fulltext.file_path)
        .ok_or_else(|| Error::Unknown("PDF original is not stored in the VFS".into()))?;
    let bytes = crate::extraction::read_full(storage, &original)
        .await
        .map_err(|error| Error::Unknown(format!("reading PDF original: {error}")))?;
    let mut extracted = RustPdfExtractor.extract(&bytes, FileFormat::Pdf).await?;
    // A replacement during extraction must not receive the old PDF's source map.
    let current = match key.as_deref() {
        Some(key) => shared.bib.get_attachment_fulltext(article_id, key).await?,
        None => shared.bib.get_fulltext(article_id).await?,
    }
    .ok_or_else(|| Error::Unknown("PDF attachment was removed during extraction".into()))?;
    if current.file_hash != fulltext.file_hash || current.file_path != fulltext.file_path {
        return Err(Error::Unknown(
            "PDF changed during extraction; reopen Reading Mode".into(),
        ));
    }
    // The sidecar's imageRef nodes point at VFS figure objects — persist the
    // rendered PNGs next to it (best-effort, same as the pipeline worker).
    match key.as_deref() {
        Some(key) => {
            crate::extraction::store_attachment_figures(storage, article_id, key, &mut extracted)
                .await
        }
        None => crate::extraction::store_figures(storage, article_id, &mut extracted).await,
    }
    store_structure(
        storage,
        article_id,
        key.as_deref(),
        &fulltext,
        extracted.structure.as_ref(),
    )
    .await
    .map_err(Error::Unknown)?;
    // Upgrade the old flattened fulltext projection without clearing it first.
    // A background extraction already in flight owns its own status transition.
    if current.extract_status != Some(bib_types::ExtractStatus::Running)
        && !extracted.text.trim().is_empty()
    {
        // The object written here and the recorded text must both be the
        // canonical normalized text (see `normalize_extracted_text`).
        extracted.text = crate::fulltext::normalize_extracted_text(&extracted.text);
        let object = if let Some(key) = key.as_deref() {
            crate::stored_files::extracted_attachment_object_path(article_id, key, extracted.format)
        } else {
            crate::stored_files::extracted_object_path(article_id, extracted.format)
        };
        let path = crate::stored_files::literature_address(&object).expect("extracted VFS path");
        storage
            .write_bytes(&path, extracted.text.clone().into_bytes())
            .await
            .map_err(|error| Error::Unknown(format!("storing Zotero fulltext: {error}")))?;
        if let Some(key) = key.as_deref() {
            shared
                .bib
                .record_attachment_extraction_success(
                    key,
                    &extracted.text,
                    extracted.format,
                    extracted.extractor,
                    &object,
                )
                .await?;
        } else {
            shared
                .bib
                .record_extraction_success(
                    article_id,
                    &extracted.text,
                    extracted.format,
                    extracted.extractor,
                )
                .await?;
        }
    }
    Ok(extracted.structure)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rust_extractor_preserves_paragraphs_and_pdf_anchors() {
        let bytes = include_bytes!(
            "../../../tools/zotero-extractor/test/fixtures/synthetic-list-links.pdf"
        );
        let result = RustPdfExtractor
            .extract(bytes, FileFormat::Pdf)
            .await
            .unwrap();
        assert_eq!(result.extractor, "rust-sdt");
        assert!(
            result
                .text
                .contains("Synthetic reference links\n\nThe invented sources")
        );
        let structure = result.structure.unwrap();
        assert_eq!(structure["schemaVersion"], "1.2.0");
        assert_eq!(
            structure["metadata"]["processor"]["version"],
            native::VERSION
        );
        assert!(structure["content"][1]["anchor"]["pageRects"].is_array());
        assert!(structure["content"][1]["content"][0]["anchor"]["textMap"].is_string());
    }

    #[tokio::test]
    async fn rust_extractor_exports_figure_images_for_image_blocks() {
        let bytes = include_bytes!(
            "../../../tools/zotero-extractor/test/fixtures/paint-scene-pathologies.pdf"
        );
        let result = RustPdfExtractor
            .extract(bytes, FileFormat::Pdf)
            .await
            .unwrap();
        assert!(!result.images.is_empty());
        assert!(result.images.len() <= crate::extract::MAX_EXTRACTED_IMAGES);
        let structure = result.structure.unwrap();
        let image_blocks: Vec<&str> = structure["content"]
            .as_array()
            .expect("content array")
            .iter()
            .filter(|block| block["type"] == "image")
            .filter_map(|block| block["imageRef"].as_str())
            .collect();
        assert!(!image_blocks.is_empty(), "image blocks carry imageRef");
        for name in &image_blocks {
            assert!(result.text.contains(&format!("](images/{name})")));
            assert!(name.starts_with("z-"), "host names figures z-<hash>.png");
            assert!(
                result.images.iter().any(|image| &image.name == name),
                "imageRef {name} resolves to a returned payload"
            );
        }
        for image in &result.images {
            assert!(image.name.ends_with(".png"));
            assert_eq!(
                &image.data[..8],
                &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
                "PNG magic"
            );
        }
    }

    #[tokio::test]
    async fn rust_extractor_reports_malformed_pdf() {
        let error = RustPdfExtractor
            .extract(b"not a PDF", FileFormat::Pdf)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("Rust PDF extraction failed"));
    }

    #[test]
    fn scan_structure_image_refs_walks_dedupes_and_filters() {
        let structure = serde_json::json!({
            "content": [
                { "type": "image", "imageRef": "z-one.png", "content": [
                    { "type": "caption", "imageRef": "z-nested.png" }
                ]},
                { "type": "image", "imageRef": "z-one.png" },
                { "type": "paragraph", "imageRef": "z-not-an-image.png" },
                { "type": "image", "imageRef": "../traversal.png" },
                { "type": "table", "content": [
                    { "type": "image", "imageRef": "z-two.png" }
                ]}
            ]
        });
        assert_eq!(
            scan_structure_image_refs(&structure),
            ["z-one.png".to_owned(), "z-two.png".to_owned()]
        );
        assert_eq!(
            scan_structure_image_refs(&serde_json::json!({})),
            Vec::<String>::new()
        );
    }
}

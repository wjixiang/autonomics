//! Session media capture, Orca-aligned local image security, turn workspace image
//! discovery, and inline HTML visual resolution with server-side local image inlining.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::error::{AcpError, Result};

/// Maximum size for a single persisted or locally-served chat image (16 MiB).
pub const MAX_CHAT_IMAGE_BYTES: usize = 16 * 1024 * 1024;
/// Maximum size for a single image inlined into an HTML visual (8 MiB, matching Orca).
pub const MAX_VISUAL_IMAGE_BYTES: usize = 8 * 1024 * 1024;
/// Maximum cumulative bytes of inlined images in a single HTML visual (16 MiB).
pub const MAX_VISUAL_TOTAL_IMAGE_BYTES: usize = 16 * 1024 * 1024;
/// Maximum distinct local images inlined per HTML visual.
pub const MAX_VISUAL_IMAGES_PER_PAGE: usize = 32;
/// Maximum HTML file size for an inline visual (512 KiB).
pub const MAX_VISUAL_HTML_BYTES: usize = 512 * 1024;
/// Maximum number of images extracted from a single tool call payload.
pub const MAX_IMAGES_PER_TOOL_CALL: usize = 20;
/// Maximum cumulative decoded bytes extracted from a single tool call payload (64 MiB).
pub const MAX_BYTES_PER_TOOL_CALL: usize = 64 * 1024 * 1024;
/// Maximum workspace images scanned during a turn snapshot to keep turns snappy.
const MAX_SNAPSHOT_ENTRIES: usize = 2_500;
/// Maximum directory depth scanned during a turn image snapshot.
const MAX_SNAPSHOT_DEPTH: usize = 6;
/// Maximum newly created/modified images reported in a single turn summary.
const MAX_TURN_DISK_IMAGES: usize = 24;

/// Primary environment variable naming the per-session scratch folder for inline visuals.
pub const SCRATCH_DIR_ENV: &str = "SCIFLEET_CHAT_SCRATCH_DIR";
/// Compatibility alias recognized by skills written for Orca's inline visual convention.
pub const ORCA_SCRATCH_DIR_ENV: &str = "ORCA_CHAT_SCRATCH_DIR";

/// Sniffed image metadata verified from file header magic bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SniffedImage {
    pub mime_type: &'static str,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

/// Binary media extracted from an ACP tool call or message chunk for SQLite persistence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedSessionMedia {
    pub media_id: String,
    pub mime_type: String,
    pub byte_size: usize,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub data: Vec<u8>,
}

/// A locally resolved & magic-byte verified image ready to serve over HTTP.
#[derive(Debug, Clone)]
pub struct LocalImagePayload {
    pub bytes: Vec<u8>,
    pub mime_type: String,
    pub etag: String,
    pub canonical_path: PathBuf,
}

/// A newly created or updated image discovered on disk during a turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct TurnDiskImage {
    /// Path relative to the session working directory (POSIX separators).
    pub rel_path: String,
    /// Absolute host path on disk.
    pub host_path: String,
    pub mime_type: String,
    pub size: u64,
    pub modified_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

/// A resolved inline HTML visual with local images already inlined as `data:` URIs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ResolvedSessionVisual {
    pub file: String,
    pub path: String,
    pub html: String,
    pub revision: String,
    pub has_local_images: bool,
    pub static_links: Vec<String>,
}

/// Deterministic per-session scratch directory (`<state_dir>/chat-scratch/<sha256(session_id)[:32]>`).
pub fn session_scratch_dir(state_dir: &Path, session_id: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(session_id.as_bytes());
    let digest = hex_lower(&hasher.finalize())[..32].to_string();
    state_dir.join("chat-scratch").join(digest)
}

/// Ensure the per-session scratch directory exists with user-private permissions on Unix.
pub fn ensure_session_scratch_dir(state_dir: &Path, session_id: &str) -> Result<PathBuf> {
    let dir = session_scratch_dir(state_dir, session_id);
    std::fs::create_dir_all(&dir)
        .map_err(|err| AcpError::Storage(format!("Failed to prepare scratch dir: {err}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

/// Concise standing instruction explaining inline HTML visuals to the agent.
pub fn inline_visuals_instruction(scratch_dir: &Path) -> String {
    format!(
        "## Inline visuals\n\n\
         SciFleet can display an interactive HTML visual (chart, diagram, table, report, or image collage) \
         inline inside your reply.\n\
         - Save a single self-contained `.html` file (<= 512 KB, bare filename using letters, digits, `.`, `_`, `-`) \
         directly inside `{dir}` (also available in `${env}` / `${compat}`).\n\
         - For local images (PNG, JPEG, GIF, WebP, AVIF, BMP, SVG), reference them by relative path in that folder, \
         absolute path, or `file://` URL — SciFleet inlines the bytes safely when rendering; never base64-encode \
         images yourself. Pages referencing local images run without external CDN scripts.\n\
         - Pages without local images may load libraries from cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com, \
         esm.sh, fonts.googleapis.com, or fonts.gstatic.com.\n\
         - Use theme variables (`var(--background,#fff)`, `var(--foreground,#171717)`, `var(--border,#e5e7eb)`, \
         `var(--chart-1,#2563eb)`..`--chart-5`) and avoid `100vh` so the frame auto-fits your content.\n\
         - After saving the file, output on its own line (outside any code block):\n\n\
         ::scifleet-visual{{file=\"example.html\" title=\"Optional title\"}}",
        dir = scratch_dir.display(),
        env = SCRATCH_DIR_ENV,
        compat = ORCA_SCRATCH_DIR_ENV,
    )
}

/// Map a filename's extension to an image MIME type if recognized.
pub fn image_mime_from_extension(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "avif" => Some("image/avif"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

/// Sniff image format and dimensions directly from file header bytes.
pub fn sniff_image(bytes: &[u8]) -> Option<SniffedImage> {
    if bytes.is_empty() {
        return None;
    }
    // PNG: 8-byte signature + IHDR width/height at offsets 16..24.
    if bytes.len() >= 24 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return Some(SniffedImage {
            mime_type: "image/png",
            width: (width > 0).then_some(width),
            height: (height > 0).then_some(height),
        });
    }
    // JPEG: FF D8 FF ... scan SOF markers for dimensions.
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        let (width, height) = parse_jpeg_dimensions(bytes);
        return Some(SniffedImage {
            mime_type: "image/jpeg",
            width,
            height,
        });
    }
    // GIF87a / GIF89a
    if bytes.len() >= 10 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        let width = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let height = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        return Some(SniffedImage {
            mime_type: "image/gif",
            width: (width > 0).then_some(width),
            height: (height > 0).then_some(height),
        });
    }
    // WebP: RIFF....WEBP
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        let (width, height) = parse_webp_dimensions(bytes);
        return Some(SniffedImage {
            mime_type: "image/webp",
            width,
            height,
        });
    }
    // BMP: BM + DIB header
    if bytes.len() >= 26 && &bytes[..2] == b"BM" {
        let width = i32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]).unsigned_abs();
        let height =
            i32::from_le_bytes([bytes[22], bytes[23], bytes[24], bytes[25]]).unsigned_abs();
        return Some(SniffedImage {
            mime_type: "image/bmp",
            width: (width > 0).then_some(width),
            height: (height > 0).then_some(height),
        });
    }
    // AVIF: ISO BMFF `ftypavif` / `ftypavis`
    if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis" || &bytes[8..12] == b"mif1")
    {
        return Some(SniffedImage {
            mime_type: "image/avif",
            width: None,
            height: None,
        });
    }
    // ICO: 00 00 01 00
    if bytes.len() >= 6 && bytes[..4] == [0x00, 0x00, 0x01, 0x00] {
        return Some(SniffedImage {
            mime_type: "image/x-icon",
            width: None,
            height: None,
        });
    }
    // SVG: UTF-8 text beginning with optional BOM/whitespace/comments/<?xml ...?> then <svg
    let probe_len = bytes.len().min(4096);
    if !bytes[..probe_len].contains(&0)
        && let Ok(head) = std::str::from_utf8(&bytes[..probe_len])
    {
        let trimmed = head.trim_start_matches('\u{feff}').trim_start();
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("<svg")
            || ((lower.starts_with("<?xml")
                || lower.starts_with("<!doctype svg")
                || lower.starts_with("<!--"))
                && lower.contains("<svg"))
        {
            return Some(SniffedImage {
                mime_type: "image/svg+xml",
                width: None,
                height: None,
            });
        }
    }
    None
}

fn parse_jpeg_dimensions(bytes: &[u8]) -> (Option<u32>, Option<u32>) {
    let mut i = 2usize;
    while i + 4 <= bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i] == 0xFF {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        // Standalone markers without length
        if marker == 0xD8 || marker == 0xD9 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > bytes.len() {
            break;
        }
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof && seg_len >= 7 {
            let height = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
            let width = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            return ((width > 0).then_some(width), (height > 0).then_some(height));
        }
        i += seg_len;
    }
    (None, None)
}

fn parse_webp_dimensions(bytes: &[u8]) -> (Option<u32>, Option<u32>) {
    if bytes.len() < 30 {
        return (None, None);
    }
    match &bytes[12..16] {
        b"VP8X" => {
            let w = 1 + u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]);
            let h = 1 + u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]);
            (Some(w), Some(h))
        }
        b"VP8 " if bytes[23] == 0x9D && bytes[24] == 0x01 && bytes[25] == 0x2A => {
            let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF) as u32;
            let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF) as u32;
            ((w > 0).then_some(w), (h > 0).then_some(h))
        }
        b"VP8L" if bytes[20] == 0x2F => {
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let w = (bits & 0x3FFF) + 1;
            let h = ((bits >> 14) & 0x3FFF) + 1;
            (Some(w), Some(h))
        }
        _ => (None, None),
    }
}

/// Extract & slim binary images from an ACP `tool_call` / `tool_call_update` payload.
///
/// Any base64 image block in `content` is validated by magic bytes, converted into an
/// [`ExtractedSessionMedia`] entry, and replaced in-place with a compact
/// `scifleet_media_ref` object so `acp_events` stays small.
pub fn extract_tool_call_images(raw: &mut Value) -> Vec<ExtractedSessionMedia> {
    let mut extracted = Vec::new();
    let mut total_bytes = 0usize;

    let Some(content) = raw.get_mut("content").and_then(Value::as_array_mut) else {
        return extracted;
    };

    for item in content.iter_mut() {
        if extracted.len() >= MAX_IMAGES_PER_TOOL_CALL {
            break;
        }
        let Some(obj) = item.as_object_mut() else {
            continue;
        };

        // Shape 1: ACP tool content wrapper: `{ "type": "content", "content": { "type": "image", "data": "...", "mimeType": "..." } }`
        // Shape 2: Direct image block: `{ "type": "image", "data": "...", "mimeType": "..." }`
        let nested_image = obj.get("type").and_then(Value::as_str) == Some("content")
            && obj
                .get("content")
                .and_then(|c| c.get("type"))
                .and_then(Value::as_str)
                == Some("image");
        let direct_image = obj.get("type").and_then(Value::as_str) == Some("image");

        if !nested_image && !direct_image {
            continue;
        }

        let image_obj = if nested_image {
            obj.get("content").and_then(Value::as_object)
        } else {
            Some(&*obj)
        };
        let Some(image_obj) = image_obj else {
            continue;
        };
        let Some(data_b64) = image_obj.get("data").and_then(Value::as_str) else {
            continue;
        };
        let alt = image_obj
            .get("alt")
            .or_else(|| image_obj.get("title"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let Some(media) = decode_and_verify_base64_image(data_b64, MAX_CHAT_IMAGE_BYTES) else {
            continue;
        };
        if total_bytes.saturating_add(media.byte_size) > MAX_BYTES_PER_TOOL_CALL {
            break;
        }
        total_bytes += media.byte_size;

        let mut ref_obj = json!({
            "type": "scifleet_media_ref",
            "media_id": media.media_id,
            "mime_type": media.mime_type,
            "byte_size": media.byte_size,
            "origin": "tool_output",
        });
        if let Some(w) = media.width {
            ref_obj["width"] = json!(w);
        }
        if let Some(h) = media.height {
            ref_obj["height"] = json!(h);
        }
        if let Some(alt) = alt {
            ref_obj["alt"] = json!(alt);
        }
        *item = ref_obj;
        extracted.push(media);
    }

    extracted
}

/// Extract a binary image from an `agent_message_chunk` update whose `content` is an image block.
pub fn extract_agent_image_chunk(
    update: &Value,
) -> Option<(ExtractedSessionMedia, Option<String>)> {
    let content = update.get("content")?.as_object()?;
    if content.get("type").and_then(Value::as_str) != Some("image") {
        return None;
    }
    let data_b64 = content.get("data").and_then(Value::as_str)?;
    let alt = content
        .get("alt")
        .or_else(|| content.get("title"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let media = decode_and_verify_base64_image(data_b64, MAX_CHAT_IMAGE_BYTES)?;
    Some((media, alt))
}

fn decode_and_verify_base64_image(
    raw_data: &str,
    max_bytes: usize,
) -> Option<ExtractedSessionMedia> {
    let trimmed = raw_data.trim();
    let payload = if let Some((_, after)) = trimmed.split_once(";base64,") {
        after
    } else {
        trimmed
    };
    let compact: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() || (compact.len() / 4) * 3 > max_bytes + 4 {
        return None;
    }
    let bytes = BASE64.decode(compact.as_bytes()).ok()?;
    if bytes.is_empty() || bytes.len() > max_bytes {
        return None;
    }
    let sniffed = sniff_image(&bytes)?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let media_id = hex_lower(&hasher.finalize())[..32].to_string();
    Some(ExtractedSessionMedia {
        media_id,
        mime_type: sniffed.mime_type.to_string(),
        byte_size: bytes.len(),
        width: sniffed.width,
        height: sniffed.height,
        data: bytes,
    })
}

/// Orca-aligned sensitive-path denylist (defense in depth alongside magic-byte verification).
fn is_sensitive_or_unc_path(raw: &str, path: &Path) -> bool {
    // Reject UNC network paths (\\server\share or //server/share).
    if raw.starts_with("\\\\") || raw.starts_with("//") {
        return true;
    }
    let sensitive_segments = [
        ".ssh",
        ".aws",
        ".gnupg",
        ".kube",
        ".docker",
        "keychains",
        ".config/gcloud",
    ];
    let normalized = path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    for seg in sensitive_segments {
        let needle = format!("/{seg}/");
        if normalized.contains(&needle) || normalized.ends_with(&format!("/{seg}")) {
            return true;
        }
    }
    false
}

fn parse_candidate_path(raw: &str, cwd: &Path, scratch_dir: Option<&Path>) -> Vec<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Vec::new();
    }
    if trimmed.starts_with("file://") || trimmed.starts_with("FILE://") {
        if let Ok(url) = url::Url::parse(trimmed)
            && let Ok(p) = url.to_file_path()
        {
            return vec![p];
        }
        return Vec::new();
    }
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        return vec![candidate.to_path_buf()];
    }
    let mut out = Vec::new();
    // Relative paths: check cwd first, then scratch_dir (for visuals / scratch artifacts).
    out.push(cwd.join(candidate));
    if let Some(scratch) = scratch_dir {
        out.push(scratch.join(candidate));
    }
    out
}

/// Resolve and read a local chat image following Orca's security policy:
/// - Relative paths resolve against `cwd` (and optionally `scratch_dir`);
/// - Absolute / `file://` paths are allowed anywhere on disk except UNC & sensitive dirs,
///   canonicalized, size-bounded, and **must** pass magic-byte verification as a real image.
pub fn resolve_and_read_chat_image(
    raw_path: &str,
    cwd: &Path,
    scratch_dir: Option<&Path>,
    max_bytes: usize,
) -> Result<LocalImagePayload> {
    resolve_and_read_chat_image_with_policy(raw_path, cwd, scratch_dir, max_bytes, false)
}

/// Same as [`resolve_and_read_chat_image`], with an optional `restrict_to_workspace` gate
/// that confines resolved canonical paths to `cwd` or `scratch_dir`.
pub fn resolve_and_read_chat_image_with_policy(
    raw_path: &str,
    cwd: &Path,
    scratch_dir: Option<&Path>,
    max_bytes: usize,
    restrict_to_workspace: bool,
) -> Result<LocalImagePayload> {
    if raw_path.contains('\0') || raw_path.trim().is_empty() {
        return Err(AcpError::InvalidConfig("Invalid image path".into()));
    }
    let candidates = parse_candidate_path(raw_path, cwd, scratch_dir);
    if candidates.is_empty() {
        return Err(AcpError::InvalidConfig("Invalid image path".into()));
    }
    let allowed_roots: Vec<PathBuf> = if restrict_to_workspace {
        let mut roots = Vec::new();
        if let Ok(c) = std::fs::canonicalize(cwd) {
            roots.push(c);
        }
        if let Some(s) = scratch_dir
            && let Ok(cs) = std::fs::canonicalize(s)
        {
            roots.push(cs);
        }
        roots
    } else {
        Vec::new()
    };

    let mut last_not_found = false;
    for candidate in candidates {
        if is_sensitive_or_unc_path(raw_path, &candidate) {
            return Err(AcpError::InvalidConfig(
                "Access denied: sensitive or network image path".into(),
            ));
        }
        let canonical = match std::fs::canonicalize(&candidate) {
            Ok(p) => p,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                last_not_found = true;
                continue;
            }
            Err(err) => {
                return Err(AcpError::NotFound(format!(
                    "Image unreadable ({}): {err}",
                    candidate.display()
                )));
            }
        };
        if is_sensitive_or_unc_path(raw_path, &canonical) {
            return Err(AcpError::InvalidConfig(
                "Access denied: sensitive or network image path".into(),
            ));
        }
        if restrict_to_workspace && !allowed_roots.iter().any(|root| canonical.starts_with(root)) {
            return Err(AcpError::InvalidConfig(
                "Access denied: local images are restricted to the workspace".into(),
            ));
        }
        let meta = std::fs::metadata(&canonical)
            .map_err(|err| AcpError::NotFound(format!("Image stat failed: {err}")))?;
        if !meta.is_file() {
            return Err(AcpError::InvalidConfig("Path is not a regular file".into()));
        }
        let size = meta.len() as usize;
        if size == 0 || size > max_bytes {
            return Err(AcpError::InvalidConfig(format!(
                "Image exceeds maximum size ({max_bytes} bytes)"
            )));
        }

        let mut file = File::open(&canonical)
            .map_err(|err| AcpError::NotFound(format!("Image open failed: {err}")))?;
        let mut bytes = Vec::with_capacity(size.min(max_bytes));
        file.by_ref()
            .take((max_bytes + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|err| AcpError::Storage(format!("Image read failed: {err}")))?;
        if bytes.len() > max_bytes {
            return Err(AcpError::InvalidConfig(format!(
                "Image exceeds maximum size ({max_bytes} bytes)"
            )));
        }

        let sniffed = sniff_image(&bytes).ok_or_else(|| {
            AcpError::InvalidConfig("Access denied: file is not a recognized image".into())
        })?;

        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0u128, |d| d.as_nanos());
        let mut etag_hasher = Sha256::new();
        etag_hasher.update(canonical.to_string_lossy().as_bytes());
        etag_hasher.update(b":");
        etag_hasher.update(bytes.len().to_le_bytes());
        etag_hasher.update(b":");
        etag_hasher.update(mtime_ns.to_le_bytes());
        let etag = format!("\"{}\"", &hex_lower(&etag_hasher.finalize())[..24]);

        return Ok(LocalImagePayload {
            bytes,
            mime_type: sniffed.mime_type.to_string(),
            etag,
            canonical_path: canonical,
        });
    }

    if last_not_found {
        Err(AcpError::NotFound("Image not found".into()))
    } else {
        Err(AcpError::NotFound("Image unavailable".into()))
    }
}

/// Snapshot `(size, mtime_ns)` of image files under `root` before a turn starts.
///
/// Bounded to keep turn startup/finish fast even on large repositories.
pub fn snapshot_workspace_images(root: &Path) -> BTreeMap<String, (u64, u128)> {
    let mut map = BTreeMap::new();
    if !root.is_dir() {
        return map;
    }
    let mut visited = 0usize;
    let walker = WalkDir::new(root)
        .max_depth(MAX_SNAPSHOT_DEPTH)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().is_dir() {
                let name = entry.file_name().to_string_lossy();
                return !matches!(
                    name.as_ref(),
                    ".git"
                        | "node_modules"
                        | "target"
                        | ".venv"
                        | "venv"
                        | "__pycache__"
                        | ".next"
                        | ".cache"
                        | "dist"
                        | "build"
                        | ".cargo"
                        | ".scifleet"
                        | ".autonomics"
                );
            }
            true
        });

    for entry in walker.flatten() {
        visited += 1;
        if visited > MAX_SNAPSHOT_ENTRIES {
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if image_mime_from_extension(path).is_none() {
            continue;
        }
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0u128, |d| d.as_nanos());
        let rel_posix = rel
            .components()
            .filter_map(|c| match c {
                Component::Normal(s) => Some(s.to_string_lossy()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("/");
        if !rel_posix.is_empty() {
            map.insert(rel_posix, (meta.len(), mtime_ns));
        }
    }
    map
}

/// A newly created or modified workspace image with canonical identity and nanosecond mtime
/// for cross-session turn attribution before emitting `TurnDiskImage`.
#[derive(Debug, Clone)]
pub struct DiscoveredDiskImage {
    pub image: TurnDiskImage,
    pub canonical_path: PathBuf,
    pub mtime_ns: u128,
}

/// Compute newly created or modified image files under `root` between `before` and `after`,
/// retaining canonical paths and nanosecond timestamps for multi-session attribution.
pub fn diff_workspace_images_detailed(
    root: &Path,
    before: &BTreeMap<String, (u64, u128)>,
    after: &BTreeMap<String, (u64, u128)>,
) -> Vec<DiscoveredDiskImage> {
    let mut changed: Vec<(u128, String, u64)> = Vec::new();
    for (rel, &(size, mtime_ns)) in after {
        if size == 0 || size as usize > MAX_CHAT_IMAGE_BYTES {
            continue;
        }
        let unchanged = before
            .get(rel)
            .is_some_and(|&(prev_size, prev_mtime)| prev_size == size && prev_mtime == mtime_ns);
        if !unchanged {
            changed.push((mtime_ns, rel.clone(), size));
        }
    }
    // Newest first, deterministic tie-break by path.
    changed.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    // Keep headroom before per-turn attribution so another session's batch writes do not
    // crowd out this session's images prior to filtering.
    changed.truncate(MAX_TURN_DISK_IMAGES * 4);

    let canonical_root = canonicalize_or_normalize(root);
    let mut out = Vec::with_capacity(changed.len());
    for (mtime_ns, rel_path, size) in changed {
        let host_path = root.join(&rel_path);
        // Sniff the first 4KB to confirm it's a valid image and grab dimensions.
        let mut head = [0u8; 4096];
        let sniffed = File::open(&host_path).ok().and_then(|mut f| {
            let n = f.read(&mut head).ok()?;
            sniff_image(&head[..n])
        });
        let Some(sniffed) = sniffed else {
            continue;
        };
        let canonical_path = std::fs::canonicalize(&host_path)
            .unwrap_or_else(|_| normalize_lexical_path(&canonical_root.join(&rel_path)));
        out.push(DiscoveredDiskImage {
            image: TurnDiskImage {
                rel_path,
                host_path: host_path.display().to_string(),
                mime_type: sniffed.mime_type.to_string(),
                size,
                modified_at: (mtime_ns / 1_000_000) as i64,
                width: sniffed.width,
                height: sniffed.height,
            },
            canonical_path,
            mtime_ns,
        });
    }
    out
}

/// Compute newly created or modified image files under `root` between `before` and `after`.
pub fn diff_workspace_images(
    root: &Path,
    before: &BTreeMap<String, (u64, u128)>,
    after: &BTreeMap<String, (u64, u128)>,
) -> Vec<TurnDiskImage> {
    let mut images: Vec<TurnDiskImage> = diff_workspace_images_detailed(root, before, after)
        .into_iter()
        .map(|d| d.image)
        .collect();
    images.truncate(MAX_TURN_DISK_IMAGES);
    images
}

/// Maximum number of claimed file revisions retained in memory.
const MAX_CLAIMED_REVISIONS: usize = 2_048;
/// Maximum text bytes kept per tool call for image mention matching.
const MAX_TOOL_TEXT_BYTES: usize = 32 * 1024;
/// Maximum assistant text bytes scanned for image mention matching.
const MAX_ASSISTANT_TEXT_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct TurnKey {
    session_id: String,
    turn_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum AttributionLevel {
    None = 0,
    Opaque = 1,
    OutputOrAssistantMention = 2,
    ToolInputMention = 3,
    DirectTarget = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct AttributionScore {
    level: AttributionLevel,
    /// `2` = full/relative path match, `1` = basename match, `0` = unmentioned.
    specificity: u8,
}

impl AttributionScore {
    const NONE: Self = Self {
        level: AttributionLevel::None,
        specificity: 0,
    };
}

#[derive(Debug, Clone)]
struct ClaimedImageRevision {
    size: u64,
    mtime_ns: u128,
    owner: TurnKey,
    claimed_at_ns: u128,
}

#[derive(Debug, Clone)]
struct TrackedToolCall {
    started_at_ns: u128,
    finished_at_ns: Option<u128>,
    executed: bool,
    non_mutating: bool,
    opaque_mutating: bool,
    direct_targets: Vec<PathBuf>,
    input_texts: Vec<String>,
    output_texts: Vec<String>,
}

#[derive(Debug, Clone)]
struct TrackedTurn {
    cwd: PathBuf,
    started_at_ns: u128,
    active: bool,
    overlapping_peers: HashSet<TurnKey>,
    tool_calls: HashMap<String, TrackedToolCall>,
    read_image_paths: Vec<PathBuf>,
    assistant_text: String,
}

#[derive(Default)]
struct CoordinatorInner {
    turns: HashMap<TurnKey, TrackedTurn>,
    claimed_revisions: HashMap<PathBuf, ClaimedImageRevision>,
}

/// Coordinates workspace disk-image attribution across concurrent ACP sessions
/// sharing the same (or overlapping) working directory so one agent's image edits
/// are not spuriously captured and rendered by sibling agents running in parallel.
#[derive(Default)]
pub struct WorkspaceImageCoordinator {
    inner: Mutex<CoordinatorInner>,
}

/// RAII registration handle for an active turn inside [`WorkspaceImageCoordinator`].
///
/// Dropping the guard without calling [`TurnMediaGuard::finalize`] marks the turn
/// inactive and prunes stale peer records.
pub struct TurnMediaGuard {
    coordinator: Arc<WorkspaceImageCoordinator>,
    key: TurnKey,
    finalized: bool,
}

impl WorkspaceImageCoordinator {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Register a newly starting turn and record any currently active turns with
    /// overlapping workspace directories.
    pub fn begin_turn(
        self: &Arc<Self>,
        session_id: impl Into<String>,
        turn_id: impl Into<String>,
        cwd: &Path,
    ) -> TurnMediaGuard {
        let key = TurnKey {
            session_id: session_id.into(),
            turn_id: turn_id.into(),
        };
        let canonical_cwd = canonicalize_or_normalize(cwd);
        let now_ns = now_unix_ns();

        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let mut overlapping = HashSet::new();
            for (peer_key, peer_turn) in inner.turns.iter_mut() {
                if peer_turn.active
                    && peer_key.session_id != key.session_id
                    && paths_overlap(&peer_turn.cwd, &canonical_cwd)
                {
                    overlapping.insert(peer_key.clone());
                    peer_turn.overlapping_peers.insert(key.clone());
                }
            }
            inner.turns.insert(
                key.clone(),
                TrackedTurn {
                    cwd: canonical_cwd,
                    started_at_ns: now_ns,
                    active: true,
                    overlapping_peers: overlapping,
                    tool_calls: HashMap::new(),
                    read_image_paths: Vec::new(),
                    assistant_text: String::new(),
                },
            );
        }

        TurnMediaGuard {
            coordinator: Arc::clone(self),
            key,
            finalized: false,
        }
    }

    /// Record a merged ACP `tool_call` / `tool_call_update` payload for an active turn.
    pub fn observe_tool_call(&self, session_id: &str, turn_id: &str, raw_tool_call: &Value) {
        let now_ns = now_unix_ns();
        self.observe_tool_call_at(session_id, turn_id, raw_tool_call, now_ns);
    }

    fn observe_tool_call_at(
        &self,
        session_id: &str,
        turn_id: &str,
        raw_tool_call: &Value,
        now_ns: u128,
    ) {
        let key = TurnKey {
            session_id: session_id.to_string(),
            turn_id: turn_id.to_string(),
        };
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(turn) = inner.turns.get_mut(&key) else {
            return;
        };

        let tc_id = raw_tool_call
            .get("toolCallId")
            .or_else(|| raw_tool_call.get("tool_call_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("anon-{}", turn.tool_calls.len()));

        let analyzed = analyze_tool_call(raw_tool_call, &turn.cwd);
        for path in analyzed.read_image_paths {
            if !turn.read_image_paths.contains(&path) {
                turn.read_image_paths.push(path);
            }
        }

        let status = raw_tool_call
            .get("status")
            .and_then(Value::as_str)
            .map(|s| s.to_ascii_lowercase());
        let is_pending = matches!(status.as_deref(), Some("pending"));
        let is_cancelled = matches!(status.as_deref(), Some("cancelled" | "canceled"));
        let is_failed = matches!(status.as_deref(), Some("failed" | "error"));
        let is_terminal = matches!(
            status.as_deref(),
            Some("completed" | "done" | "finished" | "failed" | "error" | "cancelled" | "canceled")
        );
        let has_output = !analyzed.output_texts.is_empty()
            || raw_tool_call
                .get("rawOutput")
                .or_else(|| raw_tool_call.get("raw_output"))
                .is_some_and(|v| !v.is_null())
            || raw_tool_call
                .get("content")
                .and_then(Value::as_array)
                .is_some_and(|arr| !arr.is_empty());

        match turn.tool_calls.get_mut(&tc_id) {
            Some(existing) => {
                let ran_now = (!is_pending && !is_cancelled && !is_failed)
                    || (is_failed && (existing.executed || has_output));
                if ran_now {
                    if !existing.executed {
                        // Tool transitioned out of `pending`: it could have started right
                        // after the pending notice arrived (or now if running).
                        existing.started_at_ns = existing.started_at_ns.min(now_ns);
                    }
                    existing.executed = true;
                }
                if is_terminal && existing.finished_at_ns.is_none() {
                    existing.finished_at_ns = Some(now_ns);
                }
                existing.non_mutating = analyzed.non_mutating;
                existing.opaque_mutating = analyzed.opaque_mutating;
                existing.direct_targets = analyzed.direct_targets;
                existing.input_texts = analyzed.input_texts;
                existing.output_texts = analyzed.output_texts;
            }
            None => {
                // If a harness emits a single already-completed tool_call event without a
                // prior in_progress event, the file write may have happened earlier in the
                // turn, so anchor `started_at_ns` to `turn.started_at_ns`.
                let executed =
                    (!is_pending && !is_cancelled && !is_failed) || (is_failed && has_output);
                let started_at_ns = if is_terminal {
                    turn.started_at_ns
                } else {
                    now_ns
                };
                turn.tool_calls.insert(
                    tc_id,
                    TrackedToolCall {
                        started_at_ns,
                        finished_at_ns: is_terminal.then_some(now_ns),
                        executed,
                        non_mutating: analyzed.non_mutating,
                        opaque_mutating: analyzed.opaque_mutating,
                        direct_targets: analyzed.direct_targets,
                        input_texts: analyzed.input_texts,
                        output_texts: analyzed.output_texts,
                    },
                );
            }
        }
    }

    fn finalize_turn_at(
        &self,
        key: &TurnKey,
        assistant_text: &str,
        discovered: Vec<DiscoveredDiskImage>,
        now_ns: u128,
    ) -> Vec<TurnDiskImage> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(turn) = inner.turns.get_mut(key) else {
            return Vec::new();
        };
        turn.active = false;
        turn.assistant_text = truncate_str_bytes(assistant_text, MAX_ASSISTANT_TEXT_BYTES);
        for tc in turn.tool_calls.values_mut() {
            if tc.executed && tc.finished_at_ns.is_none() {
                tc.finished_at_ns = Some(now_ns);
            }
        }
        let my_turn = turn.clone();

        let mut accepted = Vec::new();
        for item in discovered {
            if accepted.len() >= MAX_TURN_DISK_IMAGES {
                break;
            }
            // 1. Skip if another turn already claimed this exact file revision.
            if let Some(claimed) = inner.claimed_revisions.get(&item.canonical_path)
                && claimed.size == item.image.size
                && claimed.mtime_ns == item.mtime_ns
                && claimed.owner != *key
            {
                continue;
            }

            // 2. Evaluate this turn's attribution evidence.
            let my_score = evaluate_attribution(&my_turn, &item);
            if my_score.level == AttributionLevel::None {
                continue;
            }

            // 3. Compare against all overlapping peer turns from other sessions.
            let max_peer_score = my_turn
                .overlapping_peers
                .iter()
                .filter_map(|peer_key| inner.turns.get(peer_key))
                .map(|peer| evaluate_attribution(peer, &item))
                .max()
                .unwrap_or(AttributionScore::NONE);

            let should_accept = if my_score.level >= AttributionLevel::OutputOrAssistantMention {
                // Explicit attribution wins unless an overlapping peer has strictly stronger evidence.
                my_score >= max_peer_score
            } else {
                // Unmentioned opaque tool: accept only when no overlapping peer could also
                // have produced this image (either read-only, bounded elsewhere, or outside
                // its mutating tool window).
                max_peer_score.level == AttributionLevel::None
            };

            if should_accept {
                inner.claimed_revisions.insert(
                    item.canonical_path.clone(),
                    ClaimedImageRevision {
                        size: item.image.size,
                        mtime_ns: item.mtime_ns,
                        owner: key.clone(),
                        claimed_at_ns: now_ns,
                    },
                );
                accepted.push(item.image);
            }
        }

        prune_coordinator_inner(&mut inner);
        accepted
    }

    fn cancel_turn(&self, key: &TurnKey) {
        let now_ns = now_unix_ns();
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(turn) = inner.turns.get_mut(key) {
            turn.active = false;
            for tc in turn.tool_calls.values_mut() {
                if tc.executed && tc.finished_at_ns.is_none() {
                    tc.finished_at_ns = Some(now_ns);
                }
            }
        }
        prune_coordinator_inner(&mut inner);
    }
}

impl TurnMediaGuard {
    /// Complete the turn and filter `discovered` disk images down to those attributable
    /// to this turn without cross-talking with concurrent sibling turns.
    pub fn finalize(
        mut self,
        assistant_text: &str,
        discovered: Vec<DiscoveredDiskImage>,
    ) -> Vec<TurnDiskImage> {
        self.finalized = true;
        self.coordinator
            .finalize_turn_at(&self.key, assistant_text, discovered, now_unix_ns())
    }
}

impl Drop for TurnMediaGuard {
    fn drop(&mut self) {
        if !self.finalized {
            self.coordinator.cancel_turn(&self.key);
        }
    }
}

fn prune_coordinator_inner(inner: &mut CoordinatorInner) {
    let mut retained: HashSet<TurnKey> = HashSet::new();
    for (key, turn) in &inner.turns {
        if turn.active {
            retained.insert(key.clone());
            retained.extend(turn.overlapping_peers.iter().cloned());
        }
    }
    inner.turns.retain(|key, _| retained.contains(key));

    if inner.claimed_revisions.len() > MAX_CLAIMED_REVISIONS {
        let mut by_age: Vec<(u128, PathBuf)> = inner
            .claimed_revisions
            .iter()
            .map(|(path, claim)| (claim.claimed_at_ns, path.clone()))
            .collect();
        by_age.sort_by_key(|(ts, _)| *ts);
        let remove_count = inner.claimed_revisions.len() - MAX_CLAIMED_REVISIONS / 2;
        for (_, path) in by_age.into_iter().take(remove_count) {
            inner.claimed_revisions.remove(&path);
        }
    }
}

fn now_unix_ns() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos())
}

fn paths_overlap(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn canonicalize_or_normalize(path: &Path) -> PathBuf {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return canon;
    }
    let normalized = normalize_lexical_path(path);
    let mut existing = normalized.as_path();
    let mut tail = Vec::new();
    while std::fs::symlink_metadata(existing).is_err() {
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                tail.push(name.to_os_string());
                existing = parent;
            }
            _ => break,
        }
    }
    let mut resolved = std::fs::canonicalize(existing).unwrap_or_else(|_| existing.to_path_buf());
    for part in tail.into_iter().rev() {
        resolved.push(part);
    }
    resolved
}

fn resolve_path_for_matching(raw: &str, canonical_cwd: &Path) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_matches(|c| matches!(c, '"' | '\'' | '`'));
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let candidate = if trimmed.starts_with("file://") || trimmed.starts_with("FILE://") {
        url::Url::parse(trimmed).ok()?.to_file_path().ok()?
    } else {
        let p = Path::new(trimmed);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            canonical_cwd.join(p)
        }
    };
    Some(canonicalize_or_normalize(&candidate))
}

struct AnalyzedToolCall {
    non_mutating: bool,
    opaque_mutating: bool,
    direct_targets: Vec<PathBuf>,
    read_image_paths: Vec<PathBuf>,
    input_texts: Vec<String>,
    output_texts: Vec<String>,
}

const READ_ONLY_TOOL_NAMES: &[&str] = &[
    "read",
    "read_file",
    "view_file",
    "view_image",
    "inspect_image",
    "glob",
    "grep",
    "grep_search",
    "find_by_name",
    "list_dir",
    "ls",
    "search",
    "web_search",
    "webfetch",
    "web_fetch",
    "think",
];

const DIRECT_EDIT_TOOL_NAMES: &[&str] = &[
    "edit",
    "edit_file",
    "str_replace",
    "replace_file_content",
    "multi_replace_file_content",
    "write",
    "write_file",
    "write_to_file",
    "create_file",
    "multiedit",
    "multi_edit",
    "apply_patch",
    "patch",
    "move_file",
    "rename_file",
];

const TARGET_PATH_KEYS: &[&str] = &[
    "path",
    "file_path",
    "filePath",
    "Path",
    "TargetFile",
    "target_file",
    "target",
    "destination",
    "dest",
    "new_path",
    "newPath",
    "to",
    "output_path",
    "outputPath",
    "output",
    "save_path",
    "savePath",
    "filename",
    "file",
];

fn analyze_tool_call(raw: &Value, canonical_cwd: &Path) -> AnalyzedToolCall {
    let kind = raw
        .get("kind")
        .and_then(Value::as_str)
        .map(|s| s.to_ascii_lowercase());
    let name = raw
        .get("name")
        .and_then(Value::as_str)
        .map(|s| s.to_ascii_lowercase());
    let raw_input = raw.get("rawInput").or_else(|| raw.get("raw_input"));
    let raw_output = raw.get("rawOutput").or_else(|| raw.get("raw_output"));

    let mut read_image_paths = Vec::new();
    let is_read_kind = matches!(
        kind.as_deref(),
        Some("read" | "search" | "think" | "fetch" | "switch_mode" | "delete")
    );
    let is_read_name = name
        .as_deref()
        .is_some_and(|n| READ_ONLY_TOOL_NAMES.contains(&n));

    if is_read_kind || (kind.as_deref().is_none_or(|k| k == "other") && is_read_name) {
        if matches!(kind.as_deref(), Some("read"))
            || matches!(
                name.as_deref(),
                Some("read" | "read_file" | "view_file" | "view_image" | "inspect_image")
            )
        {
            for path in extract_structured_paths(raw, raw_input, canonical_cwd) {
                if image_mime_from_extension(&path).is_some() && !read_image_paths.contains(&path) {
                    read_image_paths.push(path);
                }
            }
        }
        return AnalyzedToolCall {
            non_mutating: true,
            opaque_mutating: false,
            direct_targets: Vec::new(),
            read_image_paths,
            input_texts: Vec::new(),
            output_texts: Vec::new(),
        };
    }

    // Check if an `execute` tool call is a strictly non-redirecting read-only shell command
    // (e.g. `ls figures/`, `git status`) so listing a directory never claims a peer's image.
    if matches!(kind.as_deref(), Some("execute"))
        && let Some(cmd) = extract_shell_command(raw_input)
        && is_read_only_shell_command(cmd)
    {
        return AnalyzedToolCall {
            non_mutating: true,
            opaque_mutating: false,
            direct_targets: Vec::new(),
            read_image_paths,
            input_texts: Vec::new(),
            output_texts: Vec::new(),
        };
    }

    let direct_targets = extract_structured_paths(raw, raw_input, canonical_cwd);
    let is_direct_edit = matches!(kind.as_deref(), Some("edit" | "move"))
        || (kind.as_deref().is_none_or(|k| k == "other")
            && name
                .as_deref()
                .is_some_and(|n| DIRECT_EDIT_TOOL_NAMES.contains(&n)));

    let mut input_texts = Vec::new();
    let mut input_budget = MAX_TOOL_TEXT_BYTES;
    if let Some(title) = raw.get("title").and_then(Value::as_str) {
        push_bounded_text(&mut input_texts, title, &mut input_budget);
    }
    if let Some(input) = raw_input {
        collect_json_strings(input, &mut input_texts, &mut input_budget, false);
    }

    let mut output_texts = Vec::new();
    let mut output_budget = MAX_TOOL_TEXT_BYTES;
    if let Some(output) = raw_output {
        collect_json_strings(output, &mut output_texts, &mut output_budget, true);
    }
    if let Some(content) = raw.get("content").and_then(Value::as_array) {
        for block in content {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                push_image_lines(&mut output_texts, text, &mut output_budget);
            } else if let Some(text) = block
                .get("content")
                .and_then(|c| c.get("text"))
                .and_then(Value::as_str)
            {
                push_image_lines(&mut output_texts, text, &mut output_budget);
            }
        }
    }

    // Bounded direct file edits (e.g. `edit_file("src/main.rs")`) cannot create arbitrary
    // unrelated images in the workspace, so only mark `opaque_mutating` when the tool is
    // not bounded by explicit target paths.
    let opaque_mutating = !is_direct_edit || direct_targets.is_empty();

    AnalyzedToolCall {
        non_mutating: false,
        opaque_mutating,
        direct_targets,
        read_image_paths,
        input_texts,
        output_texts,
    }
}

fn extract_shell_command(raw_input: Option<&Value>) -> Option<&str> {
    let val = raw_input?;
    if let Some(s) = val.as_str() {
        return Some(s);
    }
    let obj = val.as_object()?;
    for key in ["command", "cmd", "CommandLine", "script"] {
        if let Some(s) = obj.get(key).and_then(Value::as_str) {
            return Some(s);
        }
    }
    None
}

fn is_read_only_shell_command(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
        return false;
    }
    // Any redirection, piping, chaining, or subshell could mutate files.
    if trimmed.contains('>')
        || trimmed.contains('|')
        || trimmed.contains(';')
        || trimmed.contains('&')
        || trimmed.contains('`')
        || trimmed.contains("$(")
    {
        return false;
    }
    let mut parts = trimmed.split_whitespace();
    let Some(first) = parts.next() else {
        return false;
    };
    let bin = first.rsplit('/').next().unwrap_or(first);
    match bin {
        "ls" | "pwd" | "cat" | "head" | "tail" | "wc" | "stat" | "file" | "rg" | "grep"
        | "tree" | "du" | "df" | "echo" | "printf" | "which" | "whoami" | "date" => true,
        "find" => !parts.any(|arg| {
            matches!(
                arg,
                "-exec"
                    | "-execdir"
                    | "-ok"
                    | "-okdir"
                    | "-delete"
                    | "-fprint"
                    | "-fprintf"
                    | "-fls"
            )
        }),
        "git" => matches!(
            parts.next(),
            Some("status" | "log" | "diff" | "show" | "branch" | "rev-parse" | "ls-files")
        ),
        _ => false,
    }
}

fn extract_structured_paths(
    raw: &Value,
    raw_input: Option<&Value>,
    canonical_cwd: &Path,
) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut push = |raw_path: &str| {
        if let Some(resolved) = resolve_path_for_matching(raw_path, canonical_cwd)
            && !paths.contains(&resolved)
        {
            paths.push(resolved);
        }
    };

    if let Some(arr) = raw.get("locations").and_then(Value::as_array) {
        for loc in arr {
            if let Some(p) = loc.get("path").and_then(Value::as_str) {
                push(p);
            } else if let Some(p) = loc.as_str() {
                push(p);
            }
        }
    }
    if let Some(arr) = raw.get("content").and_then(Value::as_array) {
        for item in arr {
            if item.get("type").and_then(Value::as_str) == Some("diff")
                && let Some(p) = item.get("path").and_then(Value::as_str)
            {
                push(p);
            }
        }
    }
    if let Some(obj) = raw_input.and_then(Value::as_object) {
        for key in TARGET_PATH_KEYS {
            if let Some(val) = obj.get(*key) {
                if let Some(s) = val.as_str() {
                    push(s);
                } else if let Some(arr) = val.as_array() {
                    for entry in arr {
                        if let Some(s) = entry.as_str() {
                            push(s);
                        }
                    }
                }
            }
        }
        // Extract target paths from patch inputs (`apply_patch` / unified diffs).
        for key in ["patch", "input", "diff"] {
            if let Some(text) = obj.get(key).and_then(Value::as_str) {
                for line in text.lines() {
                    let trimmed = line.trim();
                    if let Some(rest) = trimmed
                        .strip_prefix("*** Add File:")
                        .or_else(|| trimmed.strip_prefix("*** Update File:"))
                        .or_else(|| trimmed.strip_prefix("*** Move to:"))
                        .or_else(|| trimmed.strip_prefix("+++ b/"))
                    {
                        push(rest.trim());
                    }
                }
            }
        }
    }
    paths
}

fn contains_image_extension(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".avif", ".svg", ".ico",
    ]
    .iter()
    .any(|ext| lower.contains(ext))
}

fn push_bounded_text(out: &mut Vec<String>, text: &str, budget: &mut usize) {
    let trimmed = text.trim();
    if trimmed.is_empty() || *budget == 0 {
        return;
    }
    let slice = truncate_str_bytes(trimmed, *budget);
    *budget = budget.saturating_sub(slice.len());
    out.push(slice);
}

fn push_image_lines(out: &mut Vec<String>, text: &str, budget: &mut usize) {
    if *budget == 0 || !contains_image_extension(text) {
        return;
    }
    for line in text.lines() {
        if *budget == 0 {
            break;
        }
        if contains_image_extension(line) {
            push_bounded_text(out, line, budget);
        }
    }
}

fn collect_json_strings(
    value: &Value,
    out: &mut Vec<String>,
    budget: &mut usize,
    image_lines_only: bool,
) {
    if *budget == 0 {
        return;
    }
    match value {
        Value::String(s) => {
            if image_lines_only {
                push_image_lines(out, s, budget);
            } else {
                push_bounded_text(out, s, budget);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_json_strings(item, out, budget, image_lines_only);
                if *budget == 0 {
                    break;
                }
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                collect_json_strings(v, out, budget, image_lines_only);
                if *budget == 0 {
                    break;
                }
            }
        }
        _ => {}
    }
}

fn truncate_str_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn is_path_word_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
}

/// Check if `haystack` contains a path-bounded occurrence of `needle`, optionally verifying
/// that when `needle` is a bare basename preceded by a directory separator, the parent
/// segment in `haystack` does not contradict `expected_parent` (so `dir_a/plot.png` never
/// matches `dir_b/plot.png`).
fn contains_bounded_image_ref(
    haystack_norm: &str,
    needle_norm: &str,
    expected_parent: Option<&str>,
) -> bool {
    if needle_norm.is_empty() || haystack_norm.len() < needle_norm.len() {
        return false;
    }
    let hay_bytes = haystack_norm.as_bytes();
    let mut offset = 0usize;
    while let Some(rel_idx) = haystack_norm[offset..].find(needle_norm) {
        let start = offset + rel_idx;
        let end = start + needle_norm.len();

        let left_ok = if start == 0 {
            true
        } else {
            let prev = hay_bytes[start - 1];
            !is_path_word_char(prev)
        };
        let right_ok = if end >= hay_bytes.len() {
            true
        } else {
            let next = hay_bytes[end];
            !is_path_word_char(next)
        };

        if left_ok && right_ok {
            if let Some(expected_dir) = expected_parent
                && start > 0
                && hay_bytes[start - 1] == b'/'
            {
                // Extract the directory segment immediately before `/`.
                let mut seg_start = start - 1;
                while seg_start > 0 {
                    let b = hay_bytes[seg_start - 1];
                    if b == b'/'
                        || b.is_ascii_whitespace()
                        || matches!(b, b'"' | b'\'' | b'`' | b'(' | b'[' | b'=' | b':')
                    {
                        break;
                    }
                    seg_start -= 1;
                }
                let prev_seg = &haystack_norm[seg_start..start - 1];
                if !prev_seg.is_empty()
                    && prev_seg != "."
                    && prev_seg != ".."
                    && prev_seg != expected_dir
                {
                    offset = start
                        + haystack_norm[start..]
                            .chars()
                            .next()
                            .map_or(1, char::len_utf8);
                    continue;
                }
            }
            return true;
        }
        offset = start
            + haystack_norm[start..]
                .chars()
                .next()
                .map_or(1, char::len_utf8);
    }
    false
}

/// Returns `2` for a full/relative path mention, `1` for a conflict-free basename mention,
/// or `0` if `text` does not mention `img`.
fn match_image_mention(text: &str, img: &DiscoveredDiskImage, turn_cwd: &Path) -> u8 {
    if text.is_empty() || !contains_image_extension(text) {
        return 0;
    }
    let norm_text = text.replace('\\', "/").to_ascii_lowercase();
    let decoded_text = norm_text.replace("%20", " ");

    let canonical_norm = img
        .canonical_path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    let turn_rel = img
        .canonical_path
        .strip_prefix(turn_cwd)
        .ok()
        .map(|p| {
            p.components()
                .filter_map(|c| match c {
                    Component::Normal(s) => Some(s.to_string_lossy()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("/")
                .to_ascii_lowercase()
        })
        .filter(|s| !s.is_empty());
    let img_rel = img.image.rel_path.replace('\\', "/").to_ascii_lowercase();

    for candidate_text in [&norm_text, &decoded_text] {
        if contains_bounded_image_ref(candidate_text, &canonical_norm, None) {
            return 2;
        }
        if let Some(rel) = &turn_rel
            && rel.contains('/')
            && contains_bounded_image_ref(candidate_text, rel, None)
        {
            return 2;
        }
        if img_rel.contains('/') && contains_bounded_image_ref(candidate_text, &img_rel, None) {
            return 2;
        }
    }

    // Basename match (with parent-directory conflict guard when preceded by `/`).
    let Some(basename) = img
        .canonical_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_ascii_lowercase)
    else {
        return 0;
    };
    let expected_parent = img
        .canonical_path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .map(str::to_ascii_lowercase);

    for candidate_text in [&norm_text, &decoded_text] {
        if contains_bounded_image_ref(candidate_text, &basename, expected_parent.as_deref()) {
            // If the image sits directly at `turn_cwd/<basename>`, basename IS its full relative path.
            let is_top_level = turn_rel
                .as_deref()
                .is_some_and(|rel| !rel.contains('/') && rel == basename);
            return if is_top_level { 2 } else { 1 };
        }
    }

    0
}

fn window_covers_mtime(started_at_ns: u128, finished_at_ns: Option<u128>, mtime_ns: u128) -> bool {
    if mtime_ns == 0 {
        return true;
    }
    // Allow small tolerance for coarse kernel filesystem timestamps (Linux
    // CLOCK_REALTIME_COARSE can lag SystemTime::now() by ~10-20ms). If the filesystem
    // stores whole-second mtimes (`subsec == 0`), allow 1s below.
    let lower_pad_ns: u128 = if mtime_ns % 1_000_000_000 == 0 {
        1_050_000_000
    } else {
        150_000_000
    };
    let upper_pad_ns: u128 = 150_000_000;
    if mtime_ns < started_at_ns.saturating_sub(lower_pad_ns) {
        return false;
    }
    if let Some(end) = finished_at_ns
        && mtime_ns > end.saturating_add(upper_pad_ns)
    {
        return false;
    }
    true
}

fn evaluate_attribution(turn: &TrackedTurn, img: &DiscoveredDiskImage) -> AttributionScore {
    let mut best = AttributionScore::NONE;
    let mut had_executed_opaque_tool = false;

    for tc in turn.tool_calls.values() {
        if !tc.executed || tc.non_mutating {
            continue;
        }
        if tc.direct_targets.iter().any(|p| p == &img.canonical_path) {
            best = best.max(AttributionScore {
                level: AttributionLevel::DirectTarget,
                specificity: 2,
            });
        }
        if tc.opaque_mutating {
            had_executed_opaque_tool = true;
            for text in &tc.input_texts {
                let spec = match_image_mention(text, img, &turn.cwd);
                if spec > 0 {
                    best = best.max(AttributionScore {
                        level: AttributionLevel::ToolInputMention,
                        specificity: spec,
                    });
                }
            }
            for text in &tc.output_texts {
                let spec = match_image_mention(text, img, &turn.cwd);
                if spec > 0 {
                    best = best.max(AttributionScore {
                        level: AttributionLevel::OutputOrAssistantMention,
                        specificity: spec,
                    });
                }
            }
            if img.canonical_path.starts_with(&turn.cwd)
                && window_covers_mtime(tc.started_at_ns, tc.finished_at_ns, img.mtime_ns)
            {
                best = best.max(AttributionScore {
                    level: AttributionLevel::Opaque,
                    specificity: 0,
                });
            }
        }
    }

    if had_executed_opaque_tool
        && !turn.assistant_text.is_empty()
        && !turn.read_image_paths.contains(&img.canonical_path)
    {
        let spec = match_image_mention(&turn.assistant_text, img, &turn.cwd);
        if spec > 0 {
            best = best.max(AttributionScore {
                level: AttributionLevel::OutputOrAssistantMention,
                specificity: spec,
            });
        }
    }

    best
}

/// Validate a bare visual HTML filename (matching Orca's strict `^[A-Za-z0-9._-]+\.html$` rule).
pub fn is_valid_visual_filename(file: &str) -> bool {
    if file.is_empty() || file.len() > 128 || !file.ends_with(".html") {
        return false;
    }
    if file.starts_with('.') || file.contains("..") {
        return false;
    }
    file.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Read an inline HTML visual from `scratch_dir`, inline any referenced local images as
/// `data:` URIs (up to 8 MiB each / 16 MiB total / 32 distinct images), extract static
/// external links, and compute a content revision.
pub fn read_session_visual(
    scratch_dir: &Path,
    cwd: &Path,
    file: &str,
) -> Result<ResolvedSessionVisual> {
    read_session_visual_with_policy(scratch_dir, cwd, file, false)
}

/// Same as [`read_session_visual`], optionally restricting inlined local images to
/// `scratch_dir` and `cwd`.
pub fn read_session_visual_with_policy(
    scratch_dir: &Path,
    cwd: &Path,
    file: &str,
    restrict_to_workspace: bool,
) -> Result<ResolvedSessionVisual> {
    if !is_valid_visual_filename(file) {
        return Err(AcpError::InvalidConfig("Invalid visual file name".into()));
    }
    let canonical_scratch = std::fs::canonicalize(scratch_dir)
        .map_err(|_| AcpError::NotFound("Visual scratch folder not found".into()))?;
    let target = canonical_scratch.join(file);
    let canonical_target = std::fs::canonicalize(&target)
        .map_err(|_| AcpError::NotFound(format!("Visual `{file}` not found")))?;
    if !canonical_target.starts_with(&canonical_scratch) {
        return Err(AcpError::InvalidConfig(
            "Visual file escapes scratch directory".into(),
        ));
    }
    let meta = std::fs::metadata(&canonical_target)
        .map_err(|_| AcpError::NotFound(format!("Visual `{file}` not found")))?;
    if !meta.is_file() {
        return Err(AcpError::InvalidConfig(
            "Visual target is not a file".into(),
        ));
    }
    if meta.len() as usize > MAX_VISUAL_HTML_BYTES {
        return Err(AcpError::InvalidConfig(
            "Visual HTML exceeds 512 KiB limit".into(),
        ));
    }

    let raw_bytes = std::fs::read(&canonical_target)
        .map_err(|err| AcpError::Storage(format!("Failed to read visual: {err}")))?;
    if raw_bytes.len() > MAX_VISUAL_HTML_BYTES || raw_bytes.contains(&0) {
        return Err(AcpError::InvalidConfig(
            "Visual file is not valid UTF-8 text within limit".into(),
        ));
    }
    let raw_html = String::from_utf8(raw_bytes)
        .map_err(|_| AcpError::InvalidConfig("Visual file is not valid UTF-8".into()))?;

    let static_links = extract_static_http_links(&raw_html);
    let refs = scan_html_local_image_refs(&raw_html);
    let has_local_images = !refs.is_empty();

    let mut resolved_cache: HashMap<String, String> = HashMap::new();
    let mut total_inlined_bytes = 0usize;
    let mut unique_count = 0usize;

    for r in &refs {
        if resolved_cache.contains_key(&r.src) {
            continue;
        }
        unique_count += 1;
        if unique_count > MAX_VISUAL_IMAGES_PER_PAGE {
            resolved_cache.insert(
                r.src.clone(),
                placeholder_svg_data_uri(&r.src, "Image limit reached"),
            );
            continue;
        }
        let remaining = MAX_VISUAL_TOTAL_IMAGE_BYTES.saturating_sub(total_inlined_bytes);
        let budget = MAX_VISUAL_IMAGE_BYTES.min(remaining);
        if budget == 0 {
            resolved_cache.insert(
                r.src.clone(),
                placeholder_svg_data_uri(&r.src, "Image too large"),
            );
            continue;
        }
        // Visual relative paths resolve in scratch_dir first, then cwd.
        let replacement = match resolve_and_read_chat_image_with_policy(
            &r.src,
            &canonical_scratch,
            Some(cwd),
            budget,
            restrict_to_workspace,
        ) {
            Ok(payload) => {
                total_inlined_bytes += payload.bytes.len();
                format!(
                    "data:{};base64,{}",
                    payload.mime_type,
                    BASE64.encode(&payload.bytes)
                )
            }
            Err(AcpError::NotFound(_)) => placeholder_svg_data_uri(&r.src, "Image not found"),
            Err(_) => placeholder_svg_data_uri(&r.src, "Image unavailable"),
        };
        resolved_cache.insert(r.src.clone(), replacement);
    }

    let final_html = if refs.is_empty() {
        raw_html
    } else {
        let mut out = String::with_capacity(raw_html.len() + total_inlined_bytes / 2);
        let mut cursor = 0usize;
        for r in &refs {
            if r.start < cursor || r.end > raw_html.len() {
                continue;
            }
            out.push_str(&raw_html[cursor..r.start]);
            if let Some(uri) = resolved_cache.get(&r.src) {
                out.push_str(uri);
            } else {
                out.push_str(&raw_html[r.start..r.end]);
            }
            cursor = r.end;
        }
        out.push_str(&raw_html[cursor..]);
        out
    };

    let mut rev_hasher = Sha256::new();
    rev_hasher.update(final_html.as_bytes());
    let revision = hex_lower(&rev_hasher.finalize())[..32].to_string();

    Ok(ResolvedSessionVisual {
        file: file.to_string(),
        path: canonical_target.display().to_string(),
        html: final_html,
        revision,
        has_local_images,
        static_links,
    })
}

#[derive(Debug, Clone)]
struct HtmlImageSpan {
    start: usize,
    end: usize,
    src: String,
}

fn looks_like_local_image_ref(s: &str) -> bool {
    if s.is_empty() || s.len() > 1024 {
        return false;
    }
    let lower = s.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower.starts_with("//")
    {
        return false;
    }
    let has_img_ext = [
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".svg",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext));
    if !has_img_ext {
        return false;
    }
    if lower.starts_with("file://") {
        return true;
    }
    if s.starts_with('/') {
        return true;
    }
    let bytes = s.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return true;
    }
    // Relative path without query/hash/colon
    !s.contains(':') && !s.contains('?') && !s.contains('#') && !s.contains("..")
}

fn find_tag_end(html: &str, start: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'>' => return Some(i),
            b'"' | b'\'' => {
                let q = bytes[i];
                i += 1;
                while i < bytes.len() && bytes[i] != q {
                    i += 1;
                }
                if i >= bytes.len() {
                    return None;
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

fn scan_css_urls(css: &str, base_offset: usize, out: &mut Vec<HtmlImageSpan>) {
    let lower = css.to_ascii_lowercase();
    let mut pos = 0usize;
    while let Some(rel) = lower[pos..].find("url(") {
        let open = pos + rel + 4;
        let bytes = css.as_bytes();
        let mut i = open;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let (val_start, val_end, next_pos) = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            let vs = i + 1;
            let Some(ve_rel) = css[vs..].find(q as char) else {
                break;
            };
            let ve = vs + ve_rel;
            (vs, ve, ve + 1)
        } else {
            let vs = i;
            let Some(ve_rel) = css[vs..].find(')') else {
                break;
            };
            let mut ve = vs + ve_rel;
            while ve > vs && bytes[ve - 1].is_ascii_whitespace() {
                ve -= 1;
            }
            (vs, ve, vs + ve_rel + 1)
        };
        let raw = &css[val_start..val_end];
        if looks_like_local_image_ref(raw) {
            out.push(HtmlImageSpan {
                start: base_offset + val_start,
                end: base_offset + val_end,
                src: raw.to_string(),
            });
        }
        pos = next_pos;
    }
}

fn scan_script_file_urls(script: &str, base_offset: usize, out: &mut Vec<HtmlImageSpan>) {
    let bytes = script.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' || b == b'\'' || b == b'`' {
            let q = b;
            let vs = i + 1;
            i = vs;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    break;
                }
                i += 1;
            }
            if i <= bytes.len() {
                let candidate = &script[vs..i.min(bytes.len())];
                if candidate.to_ascii_lowercase().starts_with("file://")
                    && looks_like_local_image_ref(candidate)
                {
                    out.push(HtmlImageSpan {
                        start: base_offset + vs,
                        end: base_offset + i.min(bytes.len()),
                        src: candidate.to_string(),
                    });
                }
            }
        }
        i += 1;
    }
}

fn scan_tag_attributes(tag: &str, tag_offset: usize, out: &mut Vec<HtmlImageSpan>) {
    let bytes = tag.as_bytes();
    let mut i = 1usize;
    let name_start = i;
    while i < bytes.len()
        && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b':')
    {
        i += 1;
    }
    let tag_name = tag[name_start..i].to_ascii_lowercase();

    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b'>' {
            break;
        }
        let attr_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let attr_name = tag[attr_start..i].to_ascii_lowercase();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let (val_start, val_end) = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            let vs = i + 1;
            i = vs;
            while i < bytes.len() && bytes[i] != q {
                i += 1;
            }
            let ve = i;
            if i < bytes.len() {
                i += 1;
            }
            (vs, ve)
        } else {
            let vs = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                i += 1;
            }
            (vs, i)
        };
        let val = &tag[val_start..val_end];
        if attr_name == "style" {
            scan_css_urls(val, tag_offset + val_start, out);
        } else if matches!(
            attr_name.as_str(),
            "src" | "poster" | "background" | "data-src" | "href" | "xlink:href"
        ) {
            let is_link_tag = matches!(tag_name.as_str(), "a" | "link" | "area");
            if (attr_name != "href" && attr_name != "xlink:href" || !is_link_tag)
                && looks_like_local_image_ref(val)
            {
                out.push(HtmlImageSpan {
                    start: tag_offset + val_start,
                    end: tag_offset + val_end,
                    src: val.to_string(),
                });
            }
        }
    }
}

fn scan_html_local_image_refs(html: &str) -> Vec<HtmlImageSpan> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while let Some(rel) = html[pos..].find('<') {
        let lt = pos + rel;
        if html[lt..].starts_with("<!--") {
            pos = match html[lt + 4..].find("-->") {
                Some(end) => lt + 4 + end + 3,
                None => break,
            };
            continue;
        }
        let Some(next_byte) = html.as_bytes().get(lt + 1).copied() else {
            break;
        };
        if !next_byte.is_ascii_alphabetic() {
            pos = lt + 1;
            continue;
        }
        let Some(gt) = find_tag_end(html, lt) else {
            break;
        };
        let tag = &html[lt..=gt];
        scan_tag_attributes(tag, lt, &mut out);

        let name_end = tag[1..]
            .find(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != ':')
            .map_or(tag.len(), |idx| idx + 1);
        let tag_name = tag[1..name_end].to_ascii_lowercase();
        let body_start = gt + 1;
        if matches!(tag_name.as_str(), "style" | "script") {
            let close_needle = format!("</{tag_name}");
            let lower_rest = html[body_start..].to_ascii_lowercase();
            let (body_end, next_pos) = match lower_rest.find(&close_needle) {
                Some(rel_end) => {
                    let close_lt = body_start + rel_end;
                    let after_close = html[close_lt..]
                        .find('>')
                        .map_or(html.len(), |off| close_lt + off + 1);
                    (close_lt, after_close)
                }
                None => (html.len(), html.len()),
            };
            let body = &html[body_start..body_end];
            if tag_name == "style" {
                scan_css_urls(body, body_start, &mut out);
            } else {
                scan_script_file_urls(body, body_start, &mut out);
            }
            pos = next_pos;
        } else {
            pos = body_start;
        }
        if out.len() >= 256 {
            break;
        }
    }
    out.sort_by_key(|s| s.start);
    out
}

fn extract_static_http_links(html: &str) -> Vec<String> {
    let mut links = BTreeSet::new();
    let mut pos = 0usize;
    while let Some(rel) = html[pos..].find('<') {
        let lt = pos + rel;
        if html[lt..].starts_with("<!--") {
            pos = match html[lt + 4..].find("-->") {
                Some(end) => lt + 4 + end + 3,
                None => break,
            };
            continue;
        }
        let Some(gt) = find_tag_end(html, lt) else {
            break;
        };
        let tag = &html[lt..=gt];
        let lower = tag.to_ascii_lowercase();
        if lower.starts_with("<a ") || lower.starts_with("<a\t") || lower.starts_with("<a\n") {
            if let Some(href_pos) = lower.find("href=") {
                let after = tag[href_pos + 5..].trim_start();
                let raw = if let Some(rest) = after.strip_prefix('"') {
                    rest.split('"').next().unwrap_or("")
                } else if let Some(rest) = after.strip_prefix('\'') {
                    rest.split('\'').next().unwrap_or("")
                } else {
                    after
                        .split(|c: char| c.is_ascii_whitespace() || c == '>')
                        .next()
                        .unwrap_or("")
                };
                if let Ok(url) = url::Url::parse(raw.trim())
                    && matches!(url.scheme(), "http" | "https")
                {
                    links.insert(url.to_string());
                }
            }
        }
        pos = gt + 1;
    }
    links.into_iter().collect()
}

fn placeholder_svg_data_uri(src: &str, message: &str) -> String {
    let label = src.rsplit(['/', '\\']).next().unwrap_or(src);
    let label_short: String = if label.chars().count() > 40 {
        let head: String = label.chars().take(18).collect();
        let tail: String = label
            .chars()
            .rev()
            .take(18)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        format!("{head}…{tail}")
    } else {
        label.to_string()
    };
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120" viewBox="0 0 320 120" font-family="system-ui,-apple-system,sans-serif" font-size="13"><rect x="0.5" y="0.5" width="319" height="119" rx="8" fill="#8881" stroke="#8888" stroke-dasharray="4 3"/><text x="160" y="58" text-anchor="middle" fill="#888" font-weight="600">{}</text><text x="160" y="80" text-anchor="middle" fill="#888">{}</text></svg>"##,
        escape_xml(message),
        escape_xml(&label_short),
    );
    format!(
        "data:image/svg+xml;base64,{}",
        BASE64.encode(svg.as_bytes())
    )
}

fn escape_xml(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    const TINY_PNG: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R', 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03, 0x08, 0x02, 0x00, 0x00, 0x00,
    ];

    #[test]
    fn sniffs_png_and_rejects_plain_text() {
        let info = sniff_image(TINY_PNG).expect("png detected");
        assert_eq!(info.mime_type, "image/png");
        assert_eq!(info.width, Some(2));
        assert_eq!(info.height, Some(3));
        assert!(sniff_image(b"hello world secret token").is_none());
        let svg = sniff_image(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>").expect("svg");
        assert_eq!(svg.mime_type, "image/svg+xml");
    }

    #[test]
    fn extracts_and_slims_tool_call_images() {
        let b64 = BASE64.encode(TINY_PNG);
        let mut payload = json!({
            "toolCallId": "tc-1",
            "status": "completed",
            "content": [
                { "type": "content", "content": { "type": "text", "text": "rendered" } },
                { "type": "content", "content": { "type": "image", "data": b64, "mimeType": "image/png" } }
            ]
        });
        let extracted = extract_tool_call_images(&mut payload);
        assert_eq!(extracted.len(), 1);
        assert_eq!(extracted[0].mime_type, "image/png");
        assert_eq!(extracted[0].width, Some(2));
        assert_eq!(extracted[0].height, Some(3));
        assert_eq!(
            payload["content"][1]["type"],
            Value::String("scifleet_media_ref".into())
        );
        assert_eq!(
            payload["content"][1]["media_id"],
            Value::String(extracted[0].media_id.clone())
        );
    }

    #[test]
    fn chat_image_security_allows_valid_image_outside_cwd_and_blocks_non_image() {
        let cwd = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let img = outside.path().join("plot.png");
        let txt = outside.path().join("notes.png");
        std::fs::write(&img, TINY_PNG).unwrap();
        std::fs::write(&txt, b"not actually a png").unwrap();

        let ok = resolve_and_read_chat_image(
            img.to_str().unwrap(),
            cwd.path(),
            None,
            MAX_CHAT_IMAGE_BYTES,
        )
        .expect("valid outside image allowed");
        assert_eq!(ok.mime_type, "image/png");
        assert_eq!(ok.bytes, TINY_PNG);

        let err = resolve_and_read_chat_image(
            txt.to_str().unwrap(),
            cwd.path(),
            None,
            MAX_CHAT_IMAGE_BYTES,
        );
        assert!(err.is_err(), "fake png must be rejected by magic bytes");

        // Workspace-only mode blocks outside images while still allowing in-workspace images.
        let denied = resolve_and_read_chat_image_with_policy(
            img.to_str().unwrap(),
            cwd.path(),
            None,
            MAX_CHAT_IMAGE_BYTES,
            true,
        );
        assert!(
            denied.is_err(),
            "outside image must be rejected when restrict_to_workspace is enabled"
        );
        let inside = cwd.path().join("inside.png");
        std::fs::write(&inside, TINY_PNG).unwrap();
        let allowed = resolve_and_read_chat_image_with_policy(
            "inside.png",
            cwd.path(),
            None,
            MAX_CHAT_IMAGE_BYTES,
            true,
        )
        .expect("workspace image allowed under restriction");
        assert_eq!(allowed.bytes, TINY_PNG);
    }

    #[test]
    fn visual_inlines_local_images_and_marks_has_local_images() {
        let scratch = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        std::fs::write(scratch.path().join("shot.png"), TINY_PNG).unwrap();
        std::fs::write(
            scratch.path().join("report.html"),
            r#"<!doctype html><html><body><img src="shot.png"><a href="https://example.com">ref</a></body></html>"#,
        )
        .unwrap();

        let resolved = read_session_visual(scratch.path(), cwd.path(), "report.html").unwrap();
        assert!(resolved.has_local_images);
        assert!(resolved.html.contains("data:image/png;base64,"));
        assert!(!resolved.html.contains("src=\"shot.png\""));
        assert_eq!(resolved.static_links, vec!["https://example.com/"]);
    }

    #[test]
    fn workspace_image_diff_detects_new_and_updated_images() {
        let dir = tempfile::tempdir().unwrap();
        let before = snapshot_workspace_images(dir.path());
        assert!(before.is_empty());

        std::fs::create_dir_all(dir.path().join("figures")).unwrap();
        std::fs::write(dir.path().join("figures/km.png"), TINY_PNG).unwrap();
        std::fs::write(dir.path().join("figures/fake.png"), b"plain text").unwrap();

        let after = snapshot_workspace_images(dir.path());
        let diff = diff_workspace_images(dir.path(), &before, &after);
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].rel_path, "figures/km.png");
        assert_eq!(diff[0].width, Some(2));
        assert_eq!(diff[0].height, Some(3));
    }

    fn make_discovered(root: &Path, rel: &str, size: u64, mtime_ns: u128) -> DiscoveredDiskImage {
        let host_path = root.join(rel);
        let canonical_path = canonicalize_or_normalize(&host_path);
        DiscoveredDiskImage {
            image: TurnDiskImage {
                rel_path: rel.to_string(),
                host_path: host_path.display().to_string(),
                mime_type: "image/png".to_string(),
                size,
                modified_at: (mtime_ns / 1_000_000) as i64,
                width: Some(2),
                height: Some(3),
            },
            canonical_path,
            mtime_ns,
        }
    }

    #[test]
    fn image_mention_matcher_respects_boundaries_and_parent_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = canonicalize_or_normalize(dir.path());
        let img = make_discovered(&cwd, "dir_b/plot.png", 128, 1_000);

        assert_eq!(
            match_image_mention("Saved chart to dir_b/plot.png!", &img, &cwd),
            2
        );
        assert_eq!(
            match_image_mention("plt.savefig('plot.png')", &img, &cwd),
            1
        );
        assert_eq!(
            match_image_mention("plt.savefig('./plot.png')", &img, &cwd),
            1
        );
        // Must not match substrings or different sibling directories.
        assert_eq!(
            match_image_mention("Saved subplot.png and plot.png.bak", &img, &cwd),
            0
        );
        assert_eq!(match_image_mention("Edited dir_a/plot.png", &img, &cwd), 0);

        // Multi-byte UTF-8 filenames and surrounding CJK prose must match without panicking.
        let cjk_img = make_discovered(&cwd, "dir_b/图表.png", 128, 1_000);
        assert_eq!(
            match_image_mention("已编辑 dir_a/图表.png，未修改其他文件", &cjk_img, &cwd),
            0
        );
        assert_eq!(match_image_mention("已保存图表.png文件", &cjk_img, &cwd), 1);
        assert_eq!(
            match_image_mention("已保存 dir_b/图表.png 文件", &cjk_img, &cwd),
            2
        );
    }

    #[test]
    fn coordinator_blocks_read_only_and_unrelated_edit_turns() {
        let dir = tempfile::tempdir().unwrap();
        let coord = WorkspaceImageCoordinator::new();
        let img_a = make_discovered(dir.path(), "figures/a.png", 100, now_unix_ns());

        // Solo read-only turn must not claim an external disk image.
        let solo_ro = coord.begin_turn("s-ro", "t-1", dir.path());
        coord.observe_tool_call(
            "s-ro",
            "t-1",
            &json!({
                "toolCallId": "tc-1",
                "kind": "read",
                "status": "completed",
                "rawInput": { "path": "README.md" }
            }),
        );
        assert!(
            solo_ro
                .finalize("Read README.md", vec![img_a.clone()])
                .is_empty()
        );

        // Solo turn with bounded edit on non-image file must not claim unrelated image.
        let solo_edit = coord.begin_turn("s-edit", "t-1", dir.path());
        coord.observe_tool_call(
            "s-edit",
            "t-1",
            &json!({
                "toolCallId": "tc-2",
                "kind": "edit",
                "status": "completed",
                "locations": [{ "path": "src/main.rs" }]
            }),
        );
        assert!(
            solo_edit
                .finalize("Updated main.rs", vec![img_a])
                .is_empty()
        );
    }

    #[test]
    fn coordinator_isolates_concurrent_turns_regardless_of_finish_order() {
        let dir = tempfile::tempdir().unwrap();
        let coord = WorkspaceImageCoordinator::new();

        // Agent A writes figures/a.png via opaque python command and mentions it only in reply.
        // Agent B runs `cargo test` concurrently and finishes FIRST.
        let guard_a = coord.begin_turn("agent-a", "t-a", dir.path());
        let guard_b = coord.begin_turn("agent-b", "t-b", dir.path());

        let t0 = now_unix_ns();
        coord.observe_tool_call_at(
            "agent-a",
            "t-a",
            &json!({
                "toolCallId": "tc-a",
                "kind": "execute",
                "status": "in_progress",
                "rawInput": { "command": "python run_pipeline.py" }
            }),
            t0,
        );
        coord.observe_tool_call_at(
            "agent-b",
            "t-b",
            &json!({
                "toolCallId": "tc-b",
                "kind": "execute",
                "status": "completed",
                "rawInput": { "command": "cargo test" }
            }),
            t0 + 10_000_000,
        );

        let img_a = make_discovered(dir.path(), "figures/a.png", 256, t0 + 5_000_000);

        // Agent B finishes FIRST while Agent A is still active: B must NOT steal a.png.
        let b_out = guard_b.finalize("All tests passed.", vec![img_a.clone()]);
        assert!(
            b_out.is_empty(),
            "concurrent sibling must not steal unattributed image"
        );

        // Agent A finishes and mentions figures/a.png: A captures a.png cleanly.
        let a_out = guard_a.finalize("Generated figures/a.png successfully.", vec![img_a]);
        assert_eq!(a_out.len(), 1);
        assert_eq!(a_out[0].rel_path, "figures/a.png");
    }

    #[test]
    fn coordinator_separates_non_overlapping_opaque_tool_windows() {
        let dir = tempfile::tempdir().unwrap();
        let coord = WorkspaceImageCoordinator::new();

        let guard_a = coord.begin_turn("agent-a", "t-a", dir.path());
        let guard_b = coord.begin_turn("agent-b", "t-b", dir.path());

        let base = 1_700_000_000_000_000_000u128;
        // Agent B ran a short command at t=0..0.1s.
        coord.observe_tool_call_at(
            "agent-b",
            "t-b",
            &json!({
                "toolCallId": "tc-b",
                "kind": "execute",
                "status": "in_progress",
                "rawInput": { "command": "cargo check" }
            }),
            base,
        );
        coord.observe_tool_call_at(
            "agent-b",
            "t-b",
            &json!({
                "toolCallId": "tc-b",
                "kind": "execute",
                "status": "completed",
                "rawInput": { "command": "cargo check" }
            }),
            base + 100_000_000,
        );

        // Agent A ran an opaque plotting script much later at t=5.0s..6.0s and wrote img at t=5.5s.
        coord.observe_tool_call_at(
            "agent-a",
            "t-a",
            &json!({
                "toolCallId": "tc-a",
                "kind": "execute",
                "status": "in_progress",
                "rawInput": { "command": "python plot.py" }
            }),
            base + 5_000_000_000,
        );
        coord.observe_tool_call_at(
            "agent-a",
            "t-a",
            &json!({
                "toolCallId": "tc-a",
                "kind": "execute",
                "status": "completed",
                "rawInput": { "command": "python plot.py" }
            }),
            base + 6_000_000_000,
        );

        let img = make_discovered(dir.path(), "figures/curve.png", 512, base + 5_500_000_000);

        let a_out = coord.finalize_turn_at(
            &guard_a.key,
            "Done.",
            vec![img.clone()],
            base + 6_100_000_000,
        );
        drop(guard_a);
        assert_eq!(a_out.len(), 1);
        assert_eq!(a_out[0].rel_path, "figures/curve.png");

        let b_out = coord.finalize_turn_at(
            &guard_b.key,
            "Check passed.",
            vec![img],
            base + 6_200_000_000,
        );
        drop(guard_b);
        assert!(b_out.is_empty());
    }

    #[test]
    fn coordinator_refuses_ambiguous_simultaneous_unmentioned_images() {
        let dir = tempfile::tempdir().unwrap();
        let coord = WorkspaceImageCoordinator::new();

        let guard_a = coord.begin_turn("agent-a", "t-a", dir.path());
        let guard_b = coord.begin_turn("agent-b", "t-b", dir.path());

        let t0 = now_unix_ns();
        coord.observe_tool_call_at(
            "agent-a",
            "t-a",
            &json!({
                "toolCallId": "tc-a",
                "kind": "execute",
                "status": "completed",
                "rawInput": { "command": "./script_a.sh" }
            }),
            t0,
        );
        coord.observe_tool_call_at(
            "agent-b",
            "t-b",
            &json!({
                "toolCallId": "tc-b",
                "kind": "execute",
                "status": "completed",
                "rawInput": { "command": "./script_b.sh" }
            }),
            t0,
        );

        let img = make_discovered(dir.path(), "figures/mystery.png", 333, t0);
        assert!(guard_a.finalize("Done.", vec![img.clone()]).is_empty());
        assert!(guard_b.finalize("Done.", vec![img]).is_empty());
    }

    #[test]
    fn coordinator_reads_shell_ls_as_non_mutating() {
        assert!(is_read_only_shell_command("ls -la figures/"));
        assert!(is_read_only_shell_command("git status"));
        assert!(is_read_only_shell_command("find figures -name '*.png'"));
        assert!(!is_read_only_shell_command("ls > out.txt"));
        assert!(!is_read_only_shell_command("python plot.py"));
        assert!(!is_read_only_shell_command("find . -delete"));
        assert!(!is_read_only_shell_command("cp a.png b.png"));
    }
}

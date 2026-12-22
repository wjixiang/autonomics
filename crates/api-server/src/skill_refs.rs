//! Deterministic generator for Daemon-API skill reference snapshots
//! (`references/openapi.json` and `references/endpoints.md`).
//!
//! Run `UPDATE_SKILL_REFS=1 cargo test --locked -p api-server skill_refs` after
//! changing any bibliography or wiki HTTP route/schema to refresh the bundled
//! skill reference files in `crates/acp/managed-skills/`.

use std::collections::BTreeMap;

use serde_json::Value;
use utoipa::OpenApi;

const HTTP_METHODS: &[&str] = &[
    "get", "post", "put", "patch", "delete", "head", "options", "trace",
];

/// Render the cropped bibliography OpenAPI 3.1 document as deterministic pretty JSON.
pub fn render_bib_openapi_json() -> String {
    let mut doc = serde_json::to_value(crate::bib_openapi::BibliographyApiDoc::openapi())
        .expect("serialize BibliographyApiDoc");
    annotate_metadata(&mut doc, "Autonomics Bibliography HTTP API");
    serde_json::to_string_pretty(&doc).expect("format bibliography OpenAPI JSON") + "\n"
}

/// Render the bibliography endpoint index table grouped by tag.
pub fn render_bib_endpoints_md() -> String {
    let doc = serde_json::to_value(crate::bib_openapi::BibliographyApiDoc::openapi())
        .expect("serialize BibliographyApiDoc");
    render_endpoints_markdown(
        &doc,
        "Bibliography API Endpoint Index",
        "/api/v1/bib",
        "autonomics-bibliography",
    )
}

/// Render the cropped wiki OpenAPI 3.1 document as deterministic pretty JSON.
pub fn render_wiki_openapi_json() -> String {
    let mut doc = serde_json::to_value(crate::wiki_openapi::WikiApiDoc::openapi())
        .expect("serialize WikiApiDoc");
    annotate_metadata(&mut doc, "Autonomics Wiki HTTP API");
    serde_json::to_string_pretty(&doc).expect("format wiki OpenAPI JSON") + "\n"
}

/// Render the wiki endpoint index table grouped by tag.
pub fn render_wiki_endpoints_md() -> String {
    let doc = serde_json::to_value(crate::wiki_openapi::WikiApiDoc::openapi())
        .expect("serialize WikiApiDoc");
    render_endpoints_markdown(
        &doc,
        "Wiki API Endpoint Index",
        "/api/v1/wiki",
        "autonomics-wiki",
    )
}

fn annotate_metadata(doc: &mut Value, title: &str) {
    if let Some(obj) = doc.as_object_mut() {
        let info = obj
            .entry("info")
            .or_insert_with(|| Value::Object(Default::default()));
        if let Some(info_obj) = info.as_object_mut() {
            info_obj.insert("title".into(), Value::String(title.into()));
            info_obj.insert(
                "version".into(),
                Value::String(env!("CARGO_PKG_VERSION").into()),
            );
        }
    }
}

fn schema_label(content: &Value) -> String {
    let Some(obj) = content.as_object() else {
        return "—".into();
    };
    let mut parts = Vec::new();
    for (media, spec) in obj {
        let schema = spec.get("schema");
        let name = schema
            .and_then(|s| s.get("$ref"))
            .and_then(Value::as_str)
            .and_then(|r| r.rsplit('/').next())
            .or_else(|| schema.and_then(|s| s.get("type")).and_then(Value::as_str))
            .unwrap_or("object");
        parts.push(format!("{media} → {name}"));
    }
    if parts.is_empty() {
        "—".into()
    } else {
        parts.join("; ")
    }
}

fn escape_md_cell(raw: &str) -> String {
    raw.replace('|', "\\|").replace('\n', " ").trim().to_owned()
}

fn render_endpoints_markdown(doc: &Value, heading: &str, prefix: &str, skill_id: &str) -> String {
    let mut by_tag: BTreeMap<String, Vec<(String, String, String, String)>> = BTreeMap::new();
    let mut path_count = 0usize;
    let mut op_count = 0usize;

    if let Some(paths) = doc.get("paths").and_then(Value::as_object) {
        path_count = paths.len();
        for (path, item) in paths {
            let Some(item_obj) = item.as_object() else {
                continue;
            };
            for method in HTTP_METHODS {
                let Some(op) = item_obj.get(*method) else {
                    continue;
                };
                op_count += 1;
                let tag = op
                    .get("tags")
                    .and_then(Value::as_array)
                    .and_then(|tags| tags.first())
                    .and_then(Value::as_str)
                    .unwrap_or("general")
                    .to_owned();
                let summary = op
                    .get("summary")
                    .or_else(|| op.get("operationId"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let req_body = op
                    .get("requestBody")
                    .and_then(|rb| rb.get("content"))
                    .map(schema_label)
                    .unwrap_or_else(|| "—".into());
                by_tag.entry(tag).or_default().push((
                    method.to_ascii_uppercase(),
                    path.clone(),
                    escape_md_cell(summary),
                    escape_md_cell(&req_body),
                ));
            }
        }
    }

    let schema_count = doc
        .pointer("/components/schemas")
        .and_then(Value::as_object)
        .map_or(0, serde_json::Map::len);

    let mut out = String::new();
    out.push_str(&format!("# {heading}\n\n"));
    out.push_str(&format!(
        "Generated from `{skill_id}` OpenAPI contract (`{prefix}/*`).\n"
    ));
    out.push_str(&format!(
        "Scope: {path_count} paths, {op_count} operations, {schema_count} schemas.\n\n"
    ));
    out.push_str(
        "Follow `$ref` pointers in [openapi.json](openapi.json) under `components.schemas` for exact parameter, request, and response schemas. When the live gateway at `GET /api/v1/api-docs/openapi.json` differs from this snapshot, treat the live document as authoritative.\n",
    );

    for (tag, mut ops) in by_tag {
        ops.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        out.push_str(&format!("\n## {tag}\n\n"));
        out.push_str("| Method | Path | Summary | Request Body |\n");
        out.push_str("| --- | --- | --- | --- |\n");
        for (method, path, summary, req_body) in ops {
            out.push_str(&format!(
                "| {method} | `{path}` | {summary} | {req_body} |\n"
            ));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn managed_skills_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("acp")
            .join("managed-skills")
    }

    #[test]
    fn bundled_skill_refs_match_openapi_docs() {
        let update = std::env::var_os("UPDATE_SKILL_REFS").is_some();
        let root = managed_skills_dir();
        let files = [
            (
                root.join("autonomics-bibliography/references/openapi.json"),
                render_bib_openapi_json(),
            ),
            (
                root.join("autonomics-bibliography/references/endpoints.md"),
                render_bib_endpoints_md(),
            ),
            (
                root.join("autonomics-wiki/references/openapi.json"),
                render_wiki_openapi_json(),
            ),
            (
                root.join("autonomics-wiki/references/endpoints.md"),
                render_wiki_endpoints_md(),
            ),
        ];

        for (path, expected) in files {
            if update {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent).unwrap();
                }
                std::fs::write(&path, expected.as_bytes()).unwrap();
            } else {
                let actual = std::fs::read_to_string(&path).unwrap_or_else(|err| {
                    panic!(
                        "missing {}: {err}. Refresh with UPDATE_SKILL_REFS=1 cargo test --locked -p api-server skill_refs",
                        path.display()
                    )
                });
                assert_eq!(
                    actual,
                    expected,
                    "{} is out of date. Refresh with UPDATE_SKILL_REFS=1 cargo test --locked -p api-server skill_refs",
                    path.display()
                );
            }
        }
    }
}

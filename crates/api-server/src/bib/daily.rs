use super::*;
use bib_base::management::Action;
use bib_types::discovery::{DiscoveryImportRecord, DiscoveryRecord, DiscoveryRequest};
use sha2::{Digest, Sha256};

pub(crate) async fn capture(
    shared: &BibShared,
    mut article: Article,
    channel: &str,
    key: String,
    collection: Option<String>,
) -> Result<Article, bib_base::Error> {
    article.id = key.clone();
    article.created_at = None;
    article.updated_at = None;
    let selected = DiscoveryRecord {
        source: channel.into(),
        article,
        source_rank: 1,
        query_fingerprint: key.clone(),
        retrieved_at: String::new(),
        executed_parameters: Default::default(),
        query_translation: None,
    };
    let records = vec![selected.clone()];
    // The import table timestamps the first receipt. Replaying the same payload
    // must not mint another provenance row after a lost HTTP response.
    let record = DiscoveryImportRecord {
        schema_version: 1,
        session_id: channel.into(),
        candidate_id: key.clone(),
        fingerprint: format!("{:x}", Sha256::digest(serde_json::to_vec(&records)?)),
        selected,
        records,
        request: DiscoveryRequest {
            query: key,
            ..Default::default()
        },
        plans: vec![],
    };
    let outcome = shared
        .bib
        .import_discovery(vec![record], None, collection)
        .await?
        .remove(0);
    outcome
        .article
        .ok_or_else(|| bib_base::Error::MetadataConflict(outcome.error.unwrap_or_default()))
}

#[utoipa::path(post,path="/api/v1/bib/inbox",tag="bibliography",operation_id="bib_daily_inbox",summary="Preview an identifier or archive a reviewed capture",request_body=Value,responses((status=200,body=Value),(status=400,description="Invalid capture"),(status=409,description="Conflicting identity")))]
pub(super) async fn inbox(
    State(shared): State<Arc<BibShared>>,
    Json(input): Json<Value>,
) -> ApiResult {
    if let Some(article) = input.get("article") {
        if !article.is_object() {
            return Err(error(StatusCode::BAD_REQUEST, "article must be an object"));
        }
        let mut article = article.clone();
        let channel = field(&input, "channel")?;
        if !matches!(channel, "pdf" | "identifier" | "connector") {
            return Err(error(StatusCode::BAD_REQUEST, "unknown channel"));
        }
        let key = field(&input, "key")?.to_owned();
        article["id"] = json!("");
        let mut article: Article = serde_json::from_value(article)
            .map_err(|e| error(StatusCode::BAD_REQUEST, e.to_string()))?;
        validate_edited_article(&mut article)?;
        let article = capture(
            &shared,
            article,
            channel,
            key,
            input["collection"].as_str().map(String::from),
        )
        .await
        .map_err(reliability_error)?;
        return Ok(Json(json!({"article":article})));
    }
    let kind = field(&input, "kind")?;
    let value = field(&input, "value")?;
    let id = if kind == "isbn" {
        Identifier::new(IdKind::Other, format!("ISBN:{value}"))
    } else {
        Identifier::new(
            parse_id_kind(kind)
                .ok_or_else(|| error(StatusCode::BAD_REQUEST, "unknown identifier"))?,
            value,
        )
    };
    if let Some(article) = shared
        .bib
        .find_by_identifier(id.kind, &id.value)
        .await
        .map_err(internal)?
    {
        return Ok(Json(json!({"local":true,"article":article})));
    }
    let mut failures = vec![];
    for source in input["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        match shared.gateway.fetch_from(source, &id).await {
            Ok(Some(article)) => return Ok(Json(json!({"source":source,"article":article}))),
            Ok(None) => (),
            Err(_) => failures.push(source),
        }
    }
    Ok(Json(json!({"failed_sources":failures})))
}

fn field<'a>(input: &'a Value, name: &str) -> Result<&'a str, (StatusCode, Json<ApiError>)> {
    input[name]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 2048)
        .ok_or_else(|| error(StatusCode::BAD_REQUEST, format!("invalid {name}")))
}

#[utoipa::path(post,path="/api/v1/bib/collections/membership",tag="bibliography",operation_id="bib_daily_membership",summary="Preview or conditionally apply a collection change",request_body=Value,responses((status=200,body=Value),(status=409,description="Membership changed")))]
pub(super) async fn membership(
    State(shared): State<Arc<BibShared>>,
    Json(input): Json<Value>,
) -> ApiResult {
    shared
        .bib
        .manage(Action::Membership {
            id: field(&input, "id")?.into(),
            collection: field(&input, "collection")?.into(),
            expected: input["expected"].as_str().map(String::from),
            value: input.get("value").cloned(),
        })
        .await
        .map(Json)
        .map_err(reliability_error)
}

#[utoipa::path(post,path="/api/v1/bib/maintenance/attachments",tag="bibliography-attachments",operation_id="bib_daily_attachments",summary="Inspect attachments, repair missing bytes by hash or rename display titles",request_body=Value,responses((status=200,body=Value),(status=404,description="No matching file")))]
pub(super) async fn attachments(
    State(shared): State<Arc<BibShared>>,
    Json(input): Json<Value>,
) -> ApiResult {
    if input.get("title").is_some() {
        return shared
            .bib
            .manage(Action::Rename {
                id: field(&input, "id")?.into(),
                key: field(&input, "key")?.into(),
                title: field(&input, "title")?.into(),
            })
            .await
            .map(Json)
            .map_err(reliability_error);
    }
    let mut report = shared
        .bib
        .manage(Action::Inventory)
        .await
        .map_err(internal)?;
    let reserved = report["reserved"].take();
    if input["scan"] != true {
        return Ok(Json(report));
    }
    let store = file_storage(&shared)?;
    let mut known = std::collections::HashSet::new();
    for path in reserved
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter_map(literature_address)
    {
        known.insert(store.host_path(&path).map_err(storage_error)?);
    }
    let mut repair = None;
    for f in report["files"].as_array_mut().unwrap() {
        let Some(path) = f["path"].as_str().and_then(literature_address) else {
            continue;
        };
        let host = store.host_path(&path).map_err(storage_error)?;
        let missing = !tokio::fs::try_exists(&host).await.map_err(internal)?;
        known.insert(host);
        f["missing"] = json!(missing);
        if missing && input["key"] == f["key"] && input["id"] == f["id"] {
            repair = Some((path, field(f, "hash")?.to_owned()));
        }
    }
    let root = store.root();
    let mut stack = vec![root.to_owned()];
    let mut orphans = vec![];
    while let Some(dir) = stack.pop() {
        let mut entries = match tokio::fs::read_dir(dir).await {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(internal(e)),
        };
        while let Some(entry) = entries.next_entry().await.map_err(internal)? {
            let kind = entry.file_type().await.map_err(internal)?;
            let path = entry.path();
            if kind.is_dir() {
                if !matches!(
                    entry.file_name().to_str(),
                    Some("images" | "extracted" | "structured" | "migration")
                ) {
                    stack.push(path);
                }
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            let Some(name) = path.strip_prefix(root).ok().and_then(|p| p.to_str()) else {
                continue;
            };
            let name = name.replace(std::path::MAIN_SEPARATOR, "/");
            if !known.contains(&path) {
                orphans.push(name.clone());
            }
            if let Some((target, hash)) = &repair {
                let address = format!("local://literature/{}", local_fs::uri::encode_path(&name));
                if store.sha256(&address).await.map_err(storage_error)?.1 == *hash {
                    let bytes = store.read_bytes(&address).await.map_err(storage_error)?;
                    if format!("{:x}", Sha256::digest(&bytes)) == *hash {
                        store
                            .write_bytes_if_absent(target, bytes)
                            .await
                            .map_err(storage_error)?;
                        return Ok(Json(json!({"restored":true})));
                    }
                }
            }
        }
    }
    if input.get("key").is_some() {
        return Err(error(StatusCode::NOT_FOUND, "no matching missing file"));
    }
    report["orphans"] = json!(orphans);
    Ok(Json(report))
}

#[utoipa::path(get,path="/api/v1/bib/research-notes",tag="bibliography",operation_id="bib_research_notes",summary="List research notes with evidence snapshots",responses((status=200,body=Value)))]
pub(super) async fn notes(State(shared): State<Arc<BibShared>>) -> ApiResult {
    shared
        .bib
        .manage(Action::ResearchNotes)
        .await
        .map(Json)
        .map_err(reliability_error)
}

#[utoipa::path(put,path="/api/v1/bib/research-notes",tag="bibliography",operation_id="bib_save_research_note",summary="Save a research note at the expected revision",request_body=Value,responses((status=200,body=Value),(status=409,description="Concurrent edit")))]
pub(super) async fn save_note(
    State(shared): State<Arc<BibShared>>,
    Json(body): Json<Value>,
) -> ApiResult {
    let id = field(&body, "id")?.to_owned();
    field(&body, "title")?;
    let revision = body["revision"]
        .as_i64()
        .filter(|n| *n >= 0 && *n < i64::MAX)
        .ok_or_else(|| error(StatusCode::BAD_REQUEST, "invalid note revision"))?;
    if !body["paragraphs"].is_array()
        || !body["matrix"].is_object()
        || !body["relations"].is_array()
    {
        return Err(error(StatusCode::BAD_REQUEST, "invalid note"));
    }
    shared
        .bib
        .manage(Action::SaveResearchNote { id, revision, body })
        .await
        .map(Json)
        .map_err(reliability_error)
}

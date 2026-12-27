use super::*;
use crate::storage::types::{SearchFilter, SearchHit};
use std::collections::HashMap;

#[derive(Default, Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticMode))]
pub enum Mode {
    #[default]
    Lexical,
    Hybrid,
}
#[derive(Default, Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticFallback))]
pub enum Fallback {
    #[default]
    Error,
    Lexical,
}
fn limit() -> usize {
    10
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticSearch))]
pub struct Search {
    pub query: String,
    #[serde(default)]
    pub mode: Mode,
    #[serde(default)]
    pub fallback: Fallback,
    #[serde(default)]
    pub tags: Vec<String>,
    pub since: Option<i64>,
    pub until: Option<i64>,
    #[serde(default = "limit")]
    pub limit: usize,
}
#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticPage))]
pub struct Page {
    pub requested_mode: Mode,
    pub effective_mode: Mode,
    pub reason: Option<String>,
    pub index_generation: Option<String>,
    pub retrieval_version: &'static str,
    pub hits: Vec<Hit>,
}
#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticHit))]
pub struct Hit {
    pub entry_id: String,
    pub rank: usize,
    pub score: f64,
    pub lexical_rank: Option<usize>,
    pub semantic_rank: Option<usize>,
    pub evidence: Option<Evidence>,
}
#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiSemanticEvidence))]
pub struct Evidence {
    pub cell_id: Option<String>,
    pub position: i64,
    pub start: usize,
    pub end: usize,
    pub source_hash: String,
    pub snippet: String,
}
fn fuse(
    lex: Vec<SearchHit>,
    semantic: Vec<(String, Evidence)>,
    limit: usize,
    hybrid: bool,
) -> Vec<Hit> {
    let mut hits = HashMap::new();
    for (i, l) in lex.into_iter().enumerate() {
        hits.insert(
            l.entry_id.clone(),
            Hit {
                entry_id: l.entry_id,
                rank: i + 1,
                score: if hybrid {
                    1. / (61 + i) as f64
                } else {
                    l.score
                },
                lexical_rank: Some(i + 1),
                semantic_rank: None,
                evidence: None,
            },
        );
    }
    for (i, (entry_id, evidence)) in semantic.into_iter().enumerate() {
        let hit = hits.entry(entry_id.clone()).or_insert(Hit {
            entry_id,
            rank: 0,
            score: 0.,
            lexical_rank: None,
            semantic_rank: None,
            evidence: None,
        });
        hit.score += 1. / (61 + i) as f64;
        hit.semantic_rank = Some(i + 1);
        hit.evidence = Some(evidence);
    }
    let mut hits: Vec<_> = hits.into_values().collect();
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then(
                a.lexical_rank
                    .unwrap_or(usize::MAX)
                    .cmp(&b.lexical_rank.unwrap_or(usize::MAX)),
            )
            .then(a.entry_id.cmp(&b.entry_id))
    });
    hits.truncate(limit);
    for (i, x) in hits.iter_mut().enumerate() {
        x.rank = i + 1;
    }
    hits
}
impl WikiHandle {
    pub async fn search_v2(&self, req: Search) -> Result<Page> {
        if req.query.trim().is_empty()
            || req.query.len() > 16384
            || req.tags.len() > 64
            || req.tags.iter().any(|t| t.trim().is_empty())
            || !(1..=50).contains(&req.limit)
            || matches!((req.since,req.until),(Some(a),Some(b)) if a>b)
        {
            return Err(invalid("invalid Wiki search query or filters"));
        }
        let filter = SearchFilter {
            tags: req.tags.iter().map(|t| t.trim().to_owned()).collect(),
            mtime_since: req.since,
            mtime_until: req.until,
        };
        let mut reason = None;
        if req.mode == Mode::Hybrid {
            match self.hybrid(&req, &filter).await {
                Ok(page) => return Ok(page),
                Err(Error::Unknown(e))
                    if req.fallback == Fallback::Lexical && e != "authorization_required" =>
                {
                    reason = Some(e)
                }
                Err(e) => return Err(e),
            }
        }
        let lex = self
            .search_filtered(&req.query, req.limit, &filter)
            .await
            .map_err(unavailable)?;
        Ok(Page {
            requested_mode: req.mode,
            effective_mode: Mode::Lexical,
            reason,
            index_generation: None,
            retrieval_version: "wiki-bm25-v1",
            hits: fuse(lex, vec![], req.limit, false),
        })
    }
    async fn hybrid(&self, req: &Search, filter: &SearchFilter) -> Result<Page> {
        let managed = self
            .semantic
            .as_ref()
            .ok_or_else(|| unavailable("not_configured"))?;
        let mut cancel = managed.cancel.subscribe();
        let h = &managed.host;
        let c = h.conn().await?;
        let b = read(&c)
            .await?
            .ok_or_else(|| unavailable("not_configured"))?;
        h.check(&b)?;
        if !b.enabled {
            return Err(denied());
        }
        let slot = b
            .active
            .as_ref()
            .ok_or_else(|| unavailable("index_building"))?;
        // Capture the fence before reading the queue. A write between
        // these reads must either be pending or fail the final fence.
        let seq = state(&c).await?;
        if pending(&c, slot).await? > 0 {
            return Err(unavailable("index_stale"));
        }
        h.current(&c, &b).await?;
        let embed = async {
            let model = h.provider(&b, slot, Purpose::Query).await?;
            let text = format!(
                "Instruct: Given a question, retrieve relevant knowledge base passages that answer it.\nQuery: {}",
                req.query.trim()
            );
            let output = model
                .embed(&EmbeddingInput::new(hash(&text), text))
                .await
                .map_err(|e| {
                    if e.to_string().contains("input_too_long") {
                        invalid("query_too_long (512 tokens)")
                    } else {
                        unavailable("runtime_failed")
                    }
                })?;
            if output.model_signature != slot.space_id {
                return Err(unavailable("model_identity_mismatch"));
            }
            chunks::normalize(output.vector)
        };
        let vector = tokio::select! {biased; _=cancel.changed()=>return Err(Error::Stale), result=embed=>result?};
        let lex = self
            .search_filtered(&req.query, 100, filter)
            .await
            .map_err(unavailable)?;
        let tx = Transaction::new_unchecked(&c, TransactionBehavior::Deferred).await?;
        if state(&c).await? != seq {
            return Err(Error::Stale);
        }
        let semantic = tokio::select! {biased; _=cancel.changed()=>return Err(Error::Stale), result=rank(&c,slot,filter,&vector)=>result?};
        tx.commit().await?;
        h.current(&c, &b).await?;
        if state(&c).await? != seq {
            return Err(Error::Stale);
        }
        Ok(Page {
            requested_mode: req.mode,
            effective_mode: Mode::Hybrid,
            reason: None,
            index_generation: Some(slot.generation.clone()),
            retrieval_version: "wiki-rrf-100-k60-v1",
            hits: fuse(lex, semantic, req.limit, true),
        })
    }
}
async fn rank(
    c: &Connection,
    s: &Slot,
    f: &SearchFilter,
    q: &[f32],
) -> Result<Vec<(String, Evidence)>> {
    let mut sql = String::from(
        "SELECT x.entry,x.cell,x.pos,x.start,x.end_byte,x.source,v.data,v.checksum
        FROM wiki_sem_chunks x JOIN entries e ON x.entry=e.id
        LEFT JOIN wiki_sem_vectors v ON v.hash=x.hash AND v.space=x.space
        WHERE e.deleted_at IS NULL AND x.gen=?1 AND x.space=?2 AND e.mtime>=?3 AND e.mtime<=?4",
    );
    let mut args = vec![
        turso::Value::Text(s.generation.clone()),
        turso::Value::Text(s.space_id.clone()),
        turso::Value::Integer(f.mtime_since.unwrap_or(i64::MIN)),
        turso::Value::Integer(f.mtime_until.unwrap_or(i64::MAX)),
    ];
    for tag in &f.tags {
        args.push(turso::Value::Text(tag.clone()));
        sql.push_str(&format!(
            " AND EXISTS(SELECT 1 FROM tags t WHERE t.entry_id=e.id AND t.tag=?{})",
            args.len()
        ));
    }
    let mut rows = c.query(&sql, turso::params_from_iter(args)).await?;
    let mut scanned = 0usize;
    let mut best = HashMap::<String, (f32, Evidence)>::new();
    while let Some(r) = rows.next().await? {
        scanned += 1;
        if scanned.is_multiple_of(128) {
            tokio::task::yield_now().await;
        }
        let entry: String = r.get(0)?;
        let cell: String = r.get(1)?;
        let data = r
            .get::<Option<Vec<u8>>>(6)?
            .ok_or_else(|| unavailable("missing_vector"))?;
        let v = chunks::decode(&data, &r.get::<String>(7)?)?;
        let score = v.iter().zip(q).map(|(a, b)| a * b).sum::<f32>();
        let evidence = Evidence {
            cell_id: (!cell.is_empty()).then_some(cell),
            position: r.get(2)?,
            start: r.get::<i64>(3)? as usize,
            end: r.get::<i64>(4)? as usize,
            source_hash: r.get(5)?,
            snippet: String::new(),
        };
        if best.get(&entry).is_none_or(|(prev, x)| {
            score > *prev
                || (score == *prev && (evidence.position, evidence.start) < (x.position, x.start))
        }) {
            best.insert(entry, (score, evidence));
        }
    }
    drop(rows);
    let mut ranked: Vec<_> = best.into_iter().collect();
    ranked.sort_by(|(a, (sa, _)), (b, (sb, _))| sb.total_cmp(sa).then(a.cmp(b)));
    let mut out = vec![];
    for (entry, (_, mut ev)) in ranked.into_iter().take(100) {
        let doc = chunks::documents(c, &entry, s)
            .await?
            .into_iter()
            .find(|d| {
                Some(&d.cell) == ev.cell_id.as_ref() || (d.cell.is_empty() && ev.cell_id.is_none())
            })
            .ok_or(Error::Stale)?;
        if hash(&doc.body) != ev.source_hash || doc.pos != ev.position {
            return Err(Error::Stale);
        }
        ev.snippet = doc
            .body
            .get(ev.start..ev.end)
            .ok_or(Error::Stale)?
            .chars()
            .take(240)
            .collect();
        out.push((entry, ev));
    }
    Ok(out)
}

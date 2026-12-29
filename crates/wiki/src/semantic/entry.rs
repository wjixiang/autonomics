use super::*;
use std::collections::HashMap;

#[derive(Serialize, Default)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiEntryIndex))]
pub struct EntryIndex {
    pub revision: i64,
    pub phase: &'static str,
    pub last_error: Option<String>,
    pub slot: Option<Slot>,
    pub pending: bool,
    pub chunks: Vec<IndexedChunk>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[cfg_attr(feature="schema",schema(as=WikiIndexedChunk))]
pub struct IndexedChunk {
    pub cell_id: Option<String>,
    pub position: i64,
    pub start: usize,
    pub end: usize,
    pub text: Option<String>,
    pub valid_vector: bool,
}

async fn ensure_entry(c: &Connection, entry: &str) -> Result<()> {
    if count(
        c,
        "SELECT count(*) FROM entries WHERE deleted_at IS NULL AND id=?1",
        entry,
    )
    .await?
        == 0
    {
        return Err(Error::NotFound(entry.into()));
    }
    Ok(())
}

impl WikiHandle {
    pub async fn entry_index(&self, id: uuid::Uuid) -> Result<EntryIndex> {
        let entry = id.to_string();
        let h = &self.managed()?.host;
        let c = h.conn().await?;
        let tx = Transaction::new_unchecked(&c, TransactionBehavior::Deferred).await?;
        ensure_entry(&c, &entry).await?;
        let revision = state(&c).await?.1;
        let mut out = EntryIndex {
            revision,
            phase: "unbound",
            ..Default::default()
        };
        if let Some(b) = read(&c).await? {
            let authorized = b.revision == revision && h.check(&b).is_ok();
            if authorized && b.enabled {
                // Match the sidebar's generation during initial builds and rebuilds.
                let slot = b.slot()?;
                let mut rows = c
                    .query(
                        "SELECT 1 FROM wiki_sem_dirty WHERE gen=?1 AND entry=?2",
                        params![slot.generation.as_str(), entry.as_str()],
                    )
                    .await?;
                out.pending = rows.next().await?.is_some();
                drop(rows);
                if !out.pending {
                    out.chunks = indexed_chunks(&c, &entry, slot).await?;
                }
                out.slot = Some(slot.clone());
            }
            (out.phase, out.last_error) = h.phase(&b, authorized, out.pending);
        }
        tx.commit().await?;
        Ok(out)
    }

    pub async fn reindex_entry(&self, id: uuid::Uuid, revision: i64) -> Result<()> {
        let entry = id.to_string();
        let h = &self.managed()?.host;
        let _lock = h.write.lock().await;
        let c = h.conn().await?;
        let tx = Transaction::new_unchecked(&c, TransactionBehavior::Immediate).await?;
        ensure_entry(&c, &entry).await?;
        let b = read(&c).await?.ok_or(Error::Stale)?;
        if b.revision != revision || b.paused || h.last_error(revision).is_some() {
            return Err(Error::Stale);
        }
        h.current(&c, &b).await?;
        // Invalidate concurrent searches that already checked the pending queue.
        c.execute("UPDATE wiki_sem_state SET seq=seq+1 WHERE id=1", ())
            .await?;
        // Keep existing claims intact. The worker re-splits the saved content,
        // reuses verified vectors and repairs missing or corrupt ones.
        for slot in b.active.iter().chain(&b.target) {
            c.execute(
                "INSERT OR IGNORE INTO wiki_sem_dirty(gen,entry,seq)
                SELECT ?1,?2,seq FROM wiki_sem_state WHERE id=1",
                params![slot.generation.as_str(), entry.as_str()],
            )
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

async fn indexed_chunks(c: &Connection, entry: &str, slot: &Slot) -> Result<Vec<IndexedChunk>> {
    let sources: HashMap<_, _> = chunks::documents(c, entry, slot)
        .await?
        .into_iter()
        .map(|d| (d.cell, (hash(&d.body), d.body)))
        .collect();
    let mut rows = c
        .query(
            "SELECT x.cell,x.pos,x.start,x.end_byte,x.source,v.data,v.checksum
        FROM wiki_sem_chunks x LEFT JOIN wiki_sem_vectors v ON v.space=x.space AND v.hash=x.hash
        WHERE x.gen=?1 AND x.entry=?2 ORDER BY x.pos,x.cell,x.start",
            params![slot.generation.as_str(), entry],
        )
        .await?;
    let mut result = Vec::new();
    while let Some(row) = rows.next().await? {
        let cell: String = row.get(0)?;
        let start = row.get::<i64>(2)? as usize;
        let end = row.get::<i64>(3)? as usize;
        let source: String = row.get(4)?;
        let text = sources
            .get(&cell)
            .filter(|(digest, _)| *digest == source)
            .and_then(|(_, body)| body.get(start..end))
            .map(str::to_owned);
        let valid_vector = match (
            row.get::<Option<Vec<u8>>>(5)?,
            row.get::<Option<String>>(6)?,
        ) {
            (Some(data), Some(checksum)) => chunks::decode(&data, &checksum).is_ok(),
            _ => false,
        };
        result.push(IndexedChunk {
            cell_id: (!cell.is_empty()).then_some(cell),
            position: row.get(1)?,
            start,
            end,
            text,
            valid_vector,
        });
    }
    Ok(result)
}

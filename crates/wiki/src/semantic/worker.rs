use super::*;
use crate::service::WikiChange;

impl Managed {
    pub(crate) fn start(
        source: Source,
        resolver: Arc<dyn EmbeddingResolver>,
        mut edits: broadcast::Receiver<WikiChange>,
    ) -> Arc<Self> {
        let host = Arc::new(Host {
            source,
            resolver,
            plan: Mutex::default(),
            error: Mutex::default(),
            write: tokio::sync::Mutex::default(),
        });
        let (cancel, mut rx) = watch::channel(());
        let worker = host.clone();
        tokio::spawn(async move {
            loop {
                rx.borrow_and_update();
                let result = tokio::select! {
                    biased;
                    change=rx.changed()=>{if change.is_err(){break;}continue;}
                    result=worker.tick()=>result,
                };
                match result {
                    Ok(true) => {
                        tokio::task::yield_now().await;
                        continue;
                    }
                    Ok(false) | Err(Error::Stale) => {}
                    Err(e) => tracing::warn!(%e,"wiki semantic worker"),
                }
                tokio::select! {
                    change=rx.changed()=>if change.is_err(){break;},
                    change=edits.recv()=>if matches!(change,Err(broadcast::error::RecvError::Closed)){break;},
                    _=tokio::time::sleep(Duration::from_secs(2))=>{}
                }
            }
        });
        Arc::new(Self { host, cancel })
    }
}
struct Job {
    entry: String,
    seq: i64,
    claim: String,
}
impl Host {
    async fn tick(&self) -> Result<bool> {
        let c = self.conn().await?;
        let Some(b) = read(&c).await? else {
            return Ok(false);
        };
        if !b.enabled || b.paused || self.check(&b).is_err() {
            return Ok(false);
        }
        if self
            .error
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|(rev, _)| *rev == b.revision)
        {
            return Ok(false);
        }
        let result = self.advance(&c, &b).await;
        if let Err(e) = &result
            && !matches!(e, Error::Stale)
        {
            *self.error.lock().unwrap() = Some((b.revision, e.to_string()));
        }
        result
    }
    async fn advance(&self, c: &Connection, b: &Binding) -> Result<bool> {
        for slot in b.active.iter().chain(&b.target) {
            // Initial imports share a sequence number. Use the (gen, seq)
            // index directly instead of sorting every remaining entry per claim.
            let mut rows = c
                .query(
                    "SELECT entry,seq FROM wiki_sem_dirty WHERE gen=?1 AND
                (claim IS NULL OR expires<?2) ORDER BY seq LIMIT 1",
                    params![slot.generation.as_str(), now()],
                )
                .await?;
            let Some(row) = rows.next().await? else {
                continue;
            };
            let job = Job {
                entry: row.get(0)?,
                seq: row.get(1)?,
                claim: id(),
            };
            drop(rows);
            let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate).await?;
            self.current(c, b).await?;
            if c.execute("UPDATE wiki_sem_dirty SET claim=?1,expires=?2 WHERE gen=?3 AND entry=?4 AND seq=?5 AND (claim IS NULL OR expires<?6)",
                params![job.claim.as_str(),now()+30000,slot.generation.as_str(),job.entry.as_str(),job.seq,now()]).await?!=1{return Err(Error::Stale);}
            tx.commit().await?;
            let docs = chunks::documents(c, &job.entry, slot).await?;
            let batch = if docs.is_empty() {
                chunks::Batch::default()
            } else {
                let model = self.provider(b, slot, Purpose::Index).await?;
                let tokenizer = model.clone();
                let batch =
                    tokio::task::spawn_blocking(move || chunks::split(docs, tokenizer.as_ref()))
                        .await
                        .map_err(unavailable)??;
                self.encode(c, b, slot, &job, &batch, model.as_ref())
                    .await?;
                batch
            };
            let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate).await?;
            self.current(c, b).await?;
            if c.execute(
                "DELETE FROM wiki_sem_dirty WHERE gen=?1 AND entry=?2 AND seq=?3 AND claim=?4",
                params![
                    slot.generation.as_str(),
                    job.entry.as_str(),
                    job.seq,
                    job.claim
                ],
            )
            .await?
                != 1
            {
                return Err(Error::Stale);
            }
            // A purge on another connection can collect staged cache entries.
            // Roll back the dequeue if even one referenced vector disappeared.
            for key in batch.inputs.keys() {
                let mut rows = c
                    .query(
                        "SELECT 1 FROM wiki_sem_vectors WHERE space=?1 AND hash=?2",
                        params![slot.space_id.as_str(), key.as_str()],
                    )
                    .await?;
                if rows.next().await?.is_none() {
                    return Err(Error::Stale);
                }
            }
            let mut rows = c
                .query(
                    "SELECT hash FROM wiki_sem_chunks WHERE gen=?1 AND entry=?2",
                    params![slot.generation.as_str(), job.entry.as_str()],
                )
                .await?;
            let mut obsolete = Vec::new();
            while let Some(row) = rows.next().await? {
                let key: String = row.get(0)?;
                if !batch.inputs.contains_key(&key) {
                    obsolete.push(key);
                }
            }
            drop(rows);
            c.execute(
                "DELETE FROM wiki_sem_chunks WHERE gen=?1 AND entry=?2",
                params![slot.generation.as_str(), job.entry.as_str()],
            )
            .await?;
            for x in batch.chunks {
                c.execute("INSERT INTO wiki_sem_chunks(gen,entry,cell,pos,start,end_byte,source,space,hash) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                    params![slot.generation.as_str(),job.entry.as_str(),x.cell,x.pos,x.start,x.end,x.source,slot.space_id.as_str(),x.key]).await?;
            }
            for key in obsolete {
                c.execute(
                    "DELETE FROM wiki_sem_vectors WHERE space=?1 AND hash=?2
                    AND NOT EXISTS (SELECT 1 FROM wiki_sem_chunks WHERE space=?1 AND hash=?2)",
                    params![slot.space_id.as_str(), key],
                )
                .await?;
            }
            tx.commit().await?;
            return Ok(true);
        }
        let Some(target) = &b.target else {
            return Ok(false);
        };
        if pending(c, target).await? > 0 {
            return Ok(false);
        }
        let _guard = self.write.lock().await;
        let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate).await?;
        self.current(c, b).await?;
        if pending(c, target).await? > 0 {
            return Err(Error::Stale);
        }
        let missing = count(
            c,
            "SELECT count(*) FROM entries e WHERE e.deleted_at IS NULL AND NOT EXISTS
            (SELECT 1 FROM wiki_sem_chunks x WHERE x.gen=?1 AND x.entry=e.id AND x.cell='')",
            &target.generation,
        )
        .await?;
        if missing > 0 {
            return Err(unavailable("incomplete_generation"));
        }
        let mut next = b.clone();
        if next.active.is_some() {
            next.rollback = next.active.take();
        }
        next.active = next.target.take();
        self.persist(c, tx, Some(next), b.revision).await?;
        Ok(true)
    }
    async fn encode(
        &self,
        c: &Connection,
        b: &Binding,
        s: &Slot,
        j: &Job,
        batch: &chunks::Batch,
        model: &dyn TextEmbedder,
    ) -> Result<()> {
        let mut inputs = vec![];
        for (key, text) in &batch.inputs {
            let mut rows = c
                .query(
                    "SELECT data,checksum FROM wiki_sem_vectors WHERE space=?1 AND hash=?2",
                    params![s.space_id.as_str(), key.as_str()],
                )
                .await?;
            if let Some(row) = rows.next().await?
                && chunks::decode(&row.get::<Vec<u8>>(0)?, &row.get::<String>(1)?).is_ok()
            {
                continue;
            }
            inputs.push(EmbeddingInput::new(key.clone(), text.clone()));
        }
        for group in inputs.chunks(8) {
            self.current(c, b).await?;
            if c.execute(
                "UPDATE wiki_sem_dirty SET expires=?1 WHERE gen=?2 AND entry=?3 AND claim=?4",
                params![
                    now() + 30000,
                    s.generation.as_str(),
                    j.entry.as_str(),
                    j.claim.as_str()
                ],
            )
            .await?
                != 1
            {
                return Err(Error::Stale);
            }
            let mut outputs = model.batch_embed(group).await.map_err(unavailable)?;
            let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate).await?;
            self.current(c, b).await?;
            if c.execute(
                "UPDATE wiki_sem_dirty SET expires=?1 WHERE gen=?2 AND entry=?3 AND claim=?4",
                params![
                    now() + 30000,
                    s.generation.as_str(),
                    j.entry.as_str(),
                    j.claim.as_str()
                ],
            )
            .await?
                != 1
            {
                return Err(Error::Stale);
            }
            for input in group {
                let value = outputs
                    .remove(&input.id)
                    .filter(|v| v.model_signature == s.space_id)
                    .ok_or_else(|| unavailable("invalid_embedding"))?;
                let bytes: Vec<u8> = chunks::normalize(value.vector)?
                    .into_iter()
                    .flat_map(f32::to_le_bytes)
                    .collect();
                c.execute("INSERT OR REPLACE INTO wiki_sem_vectors(space,hash,data,checksum) VALUES(?1,?2,?3,?4)",params![s.space_id.as_str(),input.id.as_str(),bytes.clone(),hash(bytes)]).await?;
            }
            tx.commit().await?;
        }
        Ok(())
    }
}

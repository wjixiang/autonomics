use super::*;

pub(super) async fn run(host: Arc<Host>, mut changes: watch::Receiver<u64>) {
    loop {
        changes.borrow_and_update();
        let result = tokio::select! {
            biased;
            changed=changes.changed()=>{if changed.is_err(){break;}continue;}
            result=host.tick()=>result,
        };
        if let Err(e) = result
            && !matches!(e, Error::SearchConflict(_))
        {
            host.runtime.lock().unwrap().error = Some(e.to_string());
        }
        tokio::select! {
            changed=changes.changed()=>if changed.is_err(){break;},
            _=tokio::time::sleep(Duration::from_secs(2))=>{}
        }
    }
}

impl Host {
    async fn open_index(&self, b: &Binding, s: &Slot) -> Result<SemanticIndex> {
        if uuid::Uuid::parse_str(&s.id).is_err() {
            return Err(stale());
        }
        let resolved = self
            .resolver
            .resolve(&b.grant(s, Purpose::Index), Purpose::Index)
            .await
            .map_err(unavailable)?;
        if resolved.provider.signature() != s.space_id
            || resolved.dimensions != s.dimensions
            || resolved.max_input_tokens != s.max_input_tokens
        {
            return Err(stale());
        }
        let dir = self.root.join(&s.id);
        if self.root.is_symlink() || dir.is_symlink() || dir.join("vectors.db").is_symlink() {
            return Err(invalid("invalid managed index path"));
        }
        std::fs::create_dir_all(&dir)?;
        SemanticIndex::open(
            self.conn().await?,
            &dir.join("vectors.db").to_string_lossy(),
            s.profile(),
            resolved.provider,
        )
        .await?
        .managed(s.max_input_tokens)
    }
    async fn tick(&self) -> Result<()> {
        let c = self.conn().await?;
        let Some(mut b) = read(&c).await? else {
            return Ok(());
        };
        if !b.enabled {
            return Ok(());
        }
        self.check(&c, &b).await?;
        let key = b.fingerprint()?;
        let source = source_version(&c).await?;
        if let Some(active) = &b.active {
            let current = self
                .runtime
                .lock()
                .unwrap()
                .ready
                .as_ref()
                .is_some_and(|(k, s)| k == &key && s.revision == source.0 && s.token == source.1);
            if !current {
                let load = async {
                    let mut index = self.open_index(&b, active).await?;
                    if b.paused {
                        return index.snapshot().await;
                    }
                    let (snapshot, _) = index
                        .sync_with_progress(false, |progress| {
                            self.runtime.lock().unwrap().progress = Some(progress);
                        })
                        .await?;
                    Ok(Some(snapshot))
                }
                .await;
                let snapshot = match load {
                    Ok(s) => s,
                    Err(e) if b.target.is_some() && !b.paused => {
                        tracing::warn!(%e, "active index unavailable, continuing candidate build");
                        None
                    }
                    Err(e) => return Err(e),
                };
                if let Some(snapshot) = snapshot {
                    let _lock = self.serial.lock().await;
                    self.require_current(&c, &key).await?;
                    let mut rt = self.runtime.lock().unwrap();
                    rt.ready = Some((key.clone(), snapshot));
                    rt.error = None;
                    rt.progress = None;
                }
            }
        }
        let Some(target) = b.target.clone() else {
            return Ok(());
        };
        if b.paused {
            return Ok(());
        }
        let mut index = self.open_index(&b, &target).await?;
        let (head, _) = index
            .sync_with_progress(false, |progress| {
                self.runtime.lock().unwrap().progress = Some(progress)
            })
            .await?;
        drop(index);
        // Independently reopen the committed head and validate all vector checksums
        // before the canonical DB is allowed to point at the candidate.
        let snapshot = self
            .open_index(&b, &target)
            .await?
            .snapshot()
            .await?
            .ok_or_else(stale)?;
        if head.generation != snapshot.generation
            || head.signature != snapshot.signature
            || head.chunks.len() != snapshot.chunks.len()
        {
            return Err(stale());
        }
        let _lock = self.serial.lock().await;
        let tx = Transaction::new_unchecked(&c, TransactionBehavior::Immediate).await?;
        self.require_current(&c, &key).await?;
        if source_version(&c).await? != (snapshot.revision, snapshot.token.clone()) {
            return Err(stale());
        }
        if b.keep_legacy() {
            let mut disabled = b.legacy.clone().ok_or_else(stale)?;
            disabled.enabled = false;
            b.legacy_generation = control::set_legacy(&c, &disabled).await?;
        }
        let before = b.clone();
        if let Some(previous) = b.active.take() {
            b.rollback = Some(previous);
        }
        b.active = b.target.take();
        b.revision += 1;
        self.persist(&c, tx, Some(&b)).await?;
        *self.runtime.lock().unwrap() = Runtime {
            ready: Some((b.fingerprint()?, snapshot)),
            ..Runtime::default()
        };
        self.retire(&before, Some(&b))?;
        self.reload().await
    }
    async fn require_current(&self, c: &Connection, key: &str) -> Result<Binding> {
        let b = read(c).await?.ok_or_else(stale)?;
        if !b.enabled || b.fingerprint()? != key {
            return Err(stale());
        }
        self.check(c, &b).await?;
        Ok(b)
    }
}

impl Bound {
    pub(crate) async fn prepare(&self, text: &str) -> Result<Option<PreparedSemanticQuery>> {
        let mut cancel = self.changes.subscribe();
        let h = &self.host;
        let c = h.conn().await?;
        let Some(b) = read(&c).await? else {
            return Ok(None);
        };
        if !b.enabled {
            return Err(unavailable("managed search disabled"));
        }
        h.check(&c, &b).await?;
        if b.keep_legacy() {
            return Ok(None);
        }
        let key = b.fingerprint()?;
        let s = b
            .active
            .as_ref()
            .ok_or_else(|| unavailable("managed index building"))?;
        let snapshot = h
            .runtime
            .lock()
            .unwrap()
            .ready
            .as_ref()
            .filter(|(k, _)| k == &key)
            .map(|(_, v)| v.clone())
            .ok_or_else(|| unavailable("managed index not ready"))?;
        if source_version(&c).await? != (snapshot.revision, snapshot.token.clone()) {
            return Err(unavailable("managed index catching up"));
        }
        let input = s.profile().query_input(text)?;
        let query = async {
            let resolved = h
                .resolver
                .resolve(&b.grant(s, Purpose::Query), Purpose::Query)
                .await
                .map_err(unavailable)?;
            if resolved.dimensions != s.dimensions
                || resolved.max_input_tokens != s.max_input_tokens
                || resolved.provider.signature() != s.space_id
            {
                return Err(stale());
            }
            resolved.provider.embed(&input).await.map_err(|e| {
                if e.to_string().contains("input_too_long") {
                    invalid("query exceeds 512 tokens including instruction and suffix")
                } else {
                    unavailable("managed query embedding failed")
                }
            })
        };
        let result = tokio::select! {
            biased;
            _=cancel.changed()=>return Err(stale()),
            result=query=>result?,
        };
        if result.model_signature != s.space_id {
            return Err(stale());
        }
        crate::semantic_index::validate_query_vector(&result.vector, s.dimensions)?;
        h.require_current(&c, &key).await?;
        Ok(Some(PreparedSemanticQuery {
            query: text.into(),
            configuration: QueryConfiguration::BoundProfile {
                fingerprint: key.clone(),
            },
            configuration_generation: key,
            snapshot,
            store_generation: s.id.clone(),
            vector: result.vector,
        }))
    }
    pub(crate) async fn validate(
        &self,
        c: &Connection,
        key: &str,
        query: &PreparedSemanticQuery,
    ) -> Result<()> {
        let b = self.host.require_current(c, key).await?;
        if b.active
            .as_ref()
            .is_none_or(|a| a.id != query.store_generation)
            || !self
                .host
                .runtime
                .lock()
                .unwrap()
                .ready
                .as_ref()
                .is_some_and(|(k, s)| k == key && s.generation == query.snapshot.generation)
        {
            return Err(stale());
        }
        Ok(())
    }
}

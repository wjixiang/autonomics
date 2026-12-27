use super::*;

pub(super) enum Change {
    Commit(Commit),
    Maintain(Maintenance),
}

async fn stamp(c: &Connection, b: &Option<Binding>) -> Result<String> {
    digest(&(
        b,
        source_version(c).await?,
        read_configuration(c)
            .await?
            .map(|v| (v.generation, v.config)),
    ))
}

impl Host {
    // A slot is never reused once it leaves all three pointers. Delete only the
    // known database files, leaving unrelated paths and symlinks alone.
    pub(super) fn retire(&self, before: &Binding, after: Option<&Binding>) -> Result<()> {
        if !self.root.exists() || self.root.symlink_metadata()?.is_symlink() {
            return Ok(());
        }
        for slot in [&before.active, &before.target, &before.rollback]
            .into_iter()
            .flatten()
        {
            if uuid::Uuid::parse_str(&slot.id).is_err()
                || after.is_some_and(|b| {
                    [&b.active, &b.target, &b.rollback]
                        .into_iter()
                        .flatten()
                        .any(|s| s.id == slot.id)
                })
            {
                continue;
            }
            let dir = self.root.join(&slot.id);
            if !dir.exists() || dir.symlink_metadata()?.is_symlink() {
                continue;
            }
            for file in ["vectors.db", "vectors.db-wal", "vectors.db-shm"] {
                let path = dir.join(file);
                if path.is_file() {
                    std::fs::remove_file(path)?;
                }
            }
            let _ = std::fs::remove_dir(dir);
        }
        Ok(())
    }

    fn available_bytes(&self) -> Result<u64> {
        Ok(fs4::available_space(self.root.parent().ok_or_else(stale)?)?)
    }

    pub(super) async fn plan(&self, input: Selection) -> Result<Plan> {
        let (space_id, dimensions, max_input_tokens) = self
            .resolver
            .describe(&input.profile)
            .map_err(unavailable)?;
        if dimensions != 1024 || max_input_tokens != 512 {
            return Err(invalid("unsupported managed embedding geometry"));
        }
        let c = self.conn().await?;
        let tx = Transaction::new_unchecked(&c, TransactionBehavior::Deferred).await?;
        let old = read(&c).await?;
        let origin = read_configuration(&c)
            .await?
            .filter(|v| v.config.enabled)
            .map(|v| v.config.origin);
        if input.keep_legacy && (origin.is_none() || old.is_some()) {
            return Err(invalid("retaining Ollama requires an enabled v1 binding"));
        }
        let mut rows=c.query("SELECT count(*),COALESCE(sum(1+length(CASE WHEN kind='item' THEN abstract ELSE body END)/384),0) FROM searchDocuments WHERE (kind='item' AND (trim(title)<>'' OR trim(abstract)<>'')) OR (kind='annotation' AND ?1=1 AND trim(body)<>'') OR (kind='attachment' AND ?2=1 AND trim(body)<>'')",turso::params![i64::from(input.include_annotations),i64::from(input.include_fulltext)]).await?;
        let row = rows.next().await?.ok_or_else(stale)?;
        let documents = row.get::<i64>(0)? as u64;
        let estimated_chunks = row.get::<i64>(1)? as u64;
        drop(rows);
        let plan = Plan {
            plan_id: id(),
            revision: old.as_ref().map_or(0, |b| b.revision),
            source_revision: source_version(&c).await?.0,
            documents,
            estimated_chunks,
            available_bytes: self.available_bytes()?,
            vector_bytes: estimated_chunks.saturating_mul(dimensions as u64 * 4),
            legacy_origin: origin,
            target: Slot {
                id: id(),
                selection: input,
                space_id,
                dimensions,
                max_input_tokens,
            },
            original: stamp(&c, &old).await?,
            expires_at_ms: now() + 300_000,
        };
        tx.commit().await?;
        *self.plan.lock().unwrap() = Some(plan.clone());
        Ok(plan)
    }

    async fn transition(
        &self,
        c: &Connection,
        expected: u64,
        action: Change,
    ) -> Result<Option<Binding>> {
        let old = read(c).await?;
        if old.as_ref().map_or(0, |b| b.revision) != expected {
            return Err(stale());
        }
        let mut v = read_configuration(c).await?;
        let mut next = match action {
            Change::Commit(request) => {
                let plan = self
                    .plan
                    .lock()
                    .unwrap()
                    .clone()
                    .filter(|p| p.plan_id == request.plan_id && p.expires_at_ms >= now())
                    .ok_or_else(stale)?;
                if plan.original != stamp(c, &old).await? {
                    return Err(stale());
                }
                if self.available_bytes()? < plan.vector_bytes {
                    return Err(unavailable("insufficient disk space for candidate vectors"));
                }
                let slot = plan.target;
                let info = self
                    .resolver
                    .describe(&slot.selection.profile)
                    .map_err(unavailable)?;
                if info
                    != (
                        slot.space_id.clone(),
                        slot.dimensions,
                        slot.max_input_tokens,
                    )
                {
                    return Err(stale());
                }
                let mut b = match old {
                    Some(b) if self.check(c, &b).await.is_ok() => b,
                    _ => Binding {
                        library: id(),
                        revision: expected,
                        enabled: true,
                        paused: false,
                        legacy_generation: String::new(),
                        legacy: v
                            .as_ref()
                            .filter(|x| x.config.enabled)
                            .map(|x| x.config.clone()),
                        active: None,
                        target: None,
                        rollback: None,
                    },
                };
                if !b.enabled
                    || b.active.as_ref().is_some_and(|a| {
                        (a.selection.include_annotations && !slot.selection.include_annotations)
                            || (a.selection.include_fulltext && !slot.selection.include_fulltext)
                    })
                {
                    b.rollback = b.active.take().or(b.rollback);
                }
                b.target = Some(slot);
                b.enabled = true;
                b.paused = false;
                b
            }
            Change::Maintain(request) => {
                let mut b = old.ok_or_else(stale)?;
                if !matches!(request.action, Action::Purge | Action::Disable) {
                    self.check(c, &b).await?;
                }
                if !b.enabled
                    && !matches!(
                        request.action,
                        Action::Purge | Action::Disable | Action::Resume
                    )
                {
                    return Err(stale());
                }
                match request.action {
                    Action::Purge => {
                        if b.enabled {
                            return Err(invalid("disable the managed binding before purge"));
                        }
                        c.execute("DELETE FROM semantic_binding_v2 WHERE singleton=1", ())
                            .await?;
                        return Ok(None);
                    }
                    Action::Disable => {
                        if !self.trusted(&b)? {
                            return Err(unavailable(
                                "untrusted library; confirm a fresh binding first",
                            ));
                        }
                        b.enabled = false;
                        b.paused = false;
                    }
                    Action::Pause => b.paused = true,
                    Action::Resume | Action::Retry => {
                        b.paused = false;
                        b.enabled = true;
                    }
                    Action::Rebuild => {
                        let mut target = b
                            .active
                            .clone()
                            .or_else(|| b.target.clone())
                            .ok_or_else(stale)?;
                        target.id = id();
                        target.selection.keep_legacy = false;
                        b.target = Some(target);
                        b.paused = false;
                    }
                    Action::CancelBuild => {
                        let target = b.target.take().ok_or_else(stale)?;
                        if b.active.is_none() {
                            b.enabled = false;
                            b.target = Some(target);
                        }
                        b.paused = false;
                    }
                    Action::Rollback => {
                        if let Some(previous) = b.rollback.take() {
                            b.target = Some(previous);
                            b.paused = false;
                        } else {
                            let legacy = b.legacy.ok_or_else(stale)?;
                            if request.confirm_legacy_origin.as_ref() != Some(&legacy.origin) {
                                return Err(invalid(
                                    "confirm the previous Ollama origin before rollback",
                                ));
                            }
                            legacy.validate()?;
                            set_legacy(c, &legacy).await?;
                            c.execute("DELETE FROM semantic_binding_v2 WHERE singleton=1", ())
                                .await?;
                            return Ok(None);
                        }
                    }
                }
                if !b.enabled || b.paused {
                    if let Some(t) = &mut b.target {
                        t.selection.keep_legacy = false;
                    }
                }
                b
            }
        };
        // Do not recycle revisions after purge or rollback to v1.
        next.revision = expected.checked_add(1).ok_or_else(stale)?.max(now() as u64);
        if next.keep_legacy() {
            next.legacy_generation = v.take().ok_or_else(stale)?.generation;
        } else if v.as_ref().is_none_or(|x| x.config.enabled) {
            let mut disabled = v.take().map(|x| x.config).unwrap_or_default();
            disabled.enabled = false;
            next.legacy_generation = set_legacy(c, &disabled).await?;
        } else {
            next.legacy_generation = v.unwrap().generation;
        }
        Ok(Some(next))
    }

    // Keep both fingerprints valid across the two independent stores until the
    // library commits. The host never grants a new scope based on imported JSON.
    pub(super) async fn persist(
        &self,
        c: &Connection,
        tx: Transaction<'_>,
        b: Option<&Binding>,
    ) -> Result<()> {
        let allowed = if let Some(b) = b {
            let slot = b
                .target
                .as_ref()
                .or(b.active.as_ref())
                .or(b.rollback.as_ref())
                .ok_or_else(stale)?;
            c.execute("INSERT OR REPLACE INTO semantic_binding_v2(singleton,library_id,authorization_generation,enabled,profile_id,profile_version,fields_json,active_generation,target_generation,revision) VALUES(1,?1,?2,?3,?4,?5,?6,?7,?8,?2)",turso::params![b.library.clone(),b.revision as i64,i64::from(b.enabled),slot.selection.profile.id.clone(),slot.selection.profile.version.clone(),serde_json::to_string(b)?,b.active.as_ref().map(|s|s.id.clone()),b.target.as_ref().map(|s|s.id.clone())]).await?;
            vec![b.fingerprint()?]
        } else {
            vec![]
        };
        let mut pending = self.resolver.approvals(&self.scope).map_err(unavailable)?;
        pending.extend(allowed.clone());
        self.resolver
            .set_approvals(&self.scope, &pending)
            .map_err(unavailable)?;
        tx.commit().await?;
        self.resolver
            .set_approvals(&self.scope, &allowed)
            .map_err(unavailable)?;
        Ok(())
    }
}

pub(super) async fn set_legacy(c: &Connection, config: &SemanticConfig) -> Result<String> {
    let generation = id();
    c.execute(
        "INSERT OR REPLACE INTO bibliographySemanticConfig(id,value,generation) VALUES(1,?1,?2)",
        turso::params![serde_json::to_string(config)?, generation.clone()],
    )
    .await?;
    Ok(generation)
}

impl Bound {
    pub(super) async fn change(&self, expected: u64, action: Change) -> Result<Status> {
        let h = &self.host;
        let _lock = h.serial.lock().await;
        let c = h.conn().await?;
        let tx = Transaction::new_unchecked(&c, TransactionBehavior::Immediate).await?;
        let previous = read(&c).await?;
        let next = match h.transition(&c, expected, action).await {
            Ok(next) => next,
            Err(e) => {
                tx.rollback().await?;
                return Err(e);
            }
        };
        h.persist(&c, tx, next.as_ref()).await?;
        self.changes.send_modify(|epoch| *epoch += 1);
        {
            let mut live = h.runtime.lock().unwrap();
            let cached = live.ready.take();
            *live = Runtime::default();
            if let (Some(before), Some(after), Some((key, snapshot))) = (&previous, &next, cached)
                && after.enabled
                && key == before.fingerprint()?
                && before.active.as_ref().map(|a| &a.id) == after.active.as_ref().map(|a| &a.id)
            {
                live.ready = Some((after.fingerprint()?, snapshot));
            }
        }
        *h.plan.lock().unwrap() = None;
        h.reload().await?;
        if let Some(before) = previous {
            h.retire(&before, next.as_ref())?;
        }
        h.status().await
    }
}

use super::*;

enum Change {
    Commit(Commit),
    Maintenance(Action),
}

impl WikiHandle {
    pub(super) fn managed(&self) -> Result<&Managed> {
        self.semantic.as_deref().ok_or_else(|| {
            unavailable("managed Wiki requires a persistent library and host resolver")
        })
    }
    pub async fn semantic_status(&self) -> Result<Status> {
        self.managed()?.host.status().await
    }
    pub async fn plan_semantic(&self, selection: Selection) -> Result<Plan> {
        let h = &self.managed()?.host;
        let (space_id, 1024, 512) = h
            .resolver
            .describe(&selection.profile)
            .map_err(unavailable)?
        else {
            return Err(invalid("unsupported embedding geometry"));
        };
        let c = h.conn().await?;
        let tx = Transaction::new_unchecked(&c, TransactionBehavior::Deferred).await?;
        let (source_seq, revision) = state(&c).await?;
        let previous = read(&c).await?.map(|b| b.key()).transpose()?;
        let mut rows = c
            .query("SELECT count(*) FROM entries WHERE deleted_at IS NULL", ())
            .await?;
        let entries: i64 = rows.next().await?.ok_or(Error::Stale)?.get(0)?;
        drop(rows);
        let mut rows=c.query("SELECT coalesce(sum(1+length(r.content)/384),0)
            FROM wiki_entry_cells p JOIN wiki_cell_records r ON p.id=r.id JOIN entries e ON e.id=p.entry_id
            WHERE e.deleted_at IS NULL AND p.stored=0 AND trim(r.content)<>''
            AND ((r.kind='md' AND ?1=1) OR (r.kind='note' AND ?2=1))",
            params![i64::from(selection.include_md),i64::from(selection.include_notes)]).await?;
        let cells: i64 = rows.next().await?.ok_or(Error::Stale)?.get(0)?;
        drop(rows);
        let mut rows = c
            .query(
                "SELECT coalesce(sum(1+length(e.content)/384),0)
            FROM entries e WHERE ?1=1 AND e.deleted_at IS NULL AND trim(e.content)<>''
            AND NOT EXISTS(SELECT 1 FROM wiki_entry_cells p WHERE p.entry_id=e.id)",
                params![i64::from(selection.include_md)],
            )
            .await?;
        let estimated_chunks =
            entries + cells + rows.next().await?.ok_or(Error::Stale)?.get::<i64>(0)?;
        drop(rows);
        tx.commit().await?;
        let plan = Plan {
            previous,
            revision,
            source_seq,
            entries,
            estimated_chunks,
            vector_bytes: estimated_chunks.saturating_mul(4096),
            target: Slot {
                generation: id(),
                selection,
                space_id,
            },
            plan_id: id(),
            expires_at_ms: now() + 300000,
        };
        *h.plan.lock().unwrap() = Some(plan.clone());
        Ok(plan)
    }
    pub async fn commit_semantic(&self, revision: i64, request: Commit) -> Result<Status> {
        self.managed()?
            .change(revision, Change::Commit(request))
            .await
    }
    pub async fn maintain_semantic(&self, revision: i64, action: Action) -> Result<Status> {
        self.managed()?
            .change(revision, Change::Maintenance(action))
            .await
    }
}
impl Managed {
    async fn change(&self, revision: i64, change: Change) -> Result<Status> {
        let h = &self.host;
        let _lock = h.write.lock().await;
        let c = h.conn().await?;
        let tx = Transaction::new_unchecked(&c, TransactionBehavior::Immediate).await?;
        let (seq, version) = state(&c).await?;
        if version != revision {
            return Err(Error::Stale);
        }
        let old = read(&c).await?;
        let next = match change {
            Change::Commit(request) => {
                let plan = h.plan.lock().unwrap().clone().ok_or(Error::Stale)?;
                if request.plan_id != plan.plan_id
                    || plan.expires_at_ms < now()
                    || plan.source_seq != seq
                    || plan.revision != revision
                    || plan.previous != old.as_ref().map(Binding::key).transpose()?
                {
                    return Err(Error::Stale);
                }
                let target = plan.target;
                if h.resolver
                    .describe(&target.selection.profile)
                    .map_err(unavailable)?
                    != (target.space_id.clone(), 1024, 512)
                {
                    return Err(Error::Stale);
                }
                let mut b = old.filter(|b| h.check(b).is_ok()).unwrap_or(Binding {
                    library: id(),
                    revision,
                    enabled: true,
                    paused: false,
                    active: None,
                    target: None,
                    rollback: None,
                });
                if !b.enabled
                    || b.active.as_ref().is_some_and(|s| {
                        (s.selection.include_md && !target.selection.include_md)
                            || (s.selection.include_notes && !target.selection.include_notes)
                    })
                {
                    b.rollback = b.active.take().or(b.rollback);
                }
                b.target = Some(target);
                b.enabled = true;
                b.paused = false;
                Some(b)
            }
            Change::Maintenance(action) => {
                let mut b = old.ok_or(Error::Stale)?;
                h.check(&b)?;
                if !b.enabled && !matches!(action, Action::Resume | Action::Purge) {
                    return Err(Error::Stale);
                }
                if matches!(action, Action::Purge) {
                    if b.enabled {
                        return Err(invalid("disable before purge"));
                    }
                    None
                } else {
                    match action {
                        Action::Disable => {
                            b.enabled = false;
                            b.paused = false;
                        }
                        Action::Pause => b.paused = true,
                        Action::Resume | Action::Retry => {
                            b.enabled = true;
                            b.paused = false;
                        }
                        Action::CancelBuild => {
                            if b.target.is_none() {
                                return Err(Error::Stale);
                            }
                            if b.active.is_some() {
                                b.target = None;
                            } else {
                                b.enabled = false;
                            }
                            b.paused = false;
                        }
                        Action::Rollback => {
                            b.target = Some(b.rollback.take().ok_or(Error::Stale)?);
                            b.paused = false;
                        }
                        Action::Rebuild => {
                            let mut target = b.slot()?.clone();
                            target.generation = id();
                            b.target = Some(target);
                            b.paused = false;
                        }
                        Action::Purge => unreachable!(),
                    }
                    Some(b)
                }
            }
        };
        h.persist(&c, tx, next, revision).await?;
        self.cancel.send_replace(());
        *h.plan.lock().unwrap() = None;
        h.status().await
    }
}
impl Host {
    pub(super) async fn persist(
        &self,
        c: &Connection,
        tx: Transaction<'_>,
        mut next: Option<Binding>,
        expected: i64,
    ) -> Result<()> {
        let rev = expected.checked_add(1).ok_or(Error::Stale)?;
        if c.execute(
            "UPDATE wiki_sem_state SET revision=?1 WHERE id=1 AND revision=?2",
            params![rev, expected],
        )
        .await?
            != 1
        {
            return Err(Error::Stale);
        }
        let mut rows = c.query("SELECT gen FROM wiki_sem_generations", ()).await?;
        let mut retired = Vec::new();
        while let Some(row) = rows.next().await? {
            let gen_id: String = row.get(0)?;
            if !next
                .as_ref()
                .is_some_and(|b| b.slots().any(|s| s.generation == gen_id))
            {
                retired.push(gen_id);
            }
        }
        drop(rows);
        for g in &retired {
            for table in ["wiki_sem_generations", "wiki_sem_dirty", "wiki_sem_chunks"] {
                c.execute(
                    &format!("DELETE FROM {table} WHERE gen=?1"),
                    params![g.as_str()],
                )
                .await?;
            }
        }
        if !retired.is_empty() {
            collect(c).await?;
        }
        c.execute(
            "UPDATE wiki_sem_dirty SET claim=NULL,expires=NULL WHERE claim IS NOT NULL",
            (),
        )
        .await?;
        let allowed = if let Some(b) = next.as_mut() {
            b.revision = rev;
            let slot = b.slot()?;
            if c.execute(
                "INSERT OR IGNORE INTO wiki_sem_generations(gen) VALUES(?1)",
                params![slot.generation.as_str()],
            )
            .await?
                == 1
            {
                c.execute("INSERT INTO wiki_sem_dirty(gen,entry,seq)
                    SELECT ?1,e.id,s.seq FROM entries e CROSS JOIN wiki_sem_state s WHERE e.deleted_at IS NULL",params![slot.generation.as_str()]).await?;
            }
            c.execute("INSERT OR REPLACE INTO semantic_binding_v2(singleton,library_id,authorization_generation,enabled,profile_id,profile_version,fields_json,active_generation,target_generation,revision)
                VALUES(1,?1,?2,?3,?4,?5,?6,?7,?8,?2)",params![b.library.clone(),rev,i64::from(b.enabled),slot.selection.profile.id.clone(),slot.selection.profile.version.clone(),serde_json::to_string(b)?,b.active.as_ref().map(|s|s.generation.clone()),b.target.as_ref().map(|s|s.generation.clone())]).await?;
            vec![b.key()?]
        } else {
            c.execute("DELETE FROM semantic_binding_v2 WHERE singleton=1", ())
                .await?;
            vec![]
        };
        // The two databases cannot share a transaction. A crash on either side
        // of commit must leave the selected descriptor authorized on this host.
        let mut pending = self
            .resolver
            .approvals(&self.source.scope)
            .map_err(unavailable)?;
        pending.extend(allowed.clone());
        self.resolver
            .set_approvals(&self.source.scope, &pending)
            .map_err(unavailable)?;
        tx.commit().await?;
        self.resolver
            .set_approvals(&self.source.scope, &allowed)
            .map_err(unavailable)?;
        *self.error.lock().unwrap() = None;
        Ok(())
    }
}

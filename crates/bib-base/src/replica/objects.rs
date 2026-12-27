use super::*;

fn device(user: &str, v: &Value) -> std::result::Result<String, &'static str> {
    let d = field(v, "device")?;
    if d.len() > 48 || d.contains('/') {
        return Err("invalid");
    }
    Ok(format!("{user}/{d}"))
}
fn allowed_field(key: &str) -> &'static str {
    if key.starts_with("annotation:") {
        "comment"
    } else if key.starts_with("position:") || key.starts_with("favorite:") {
        "position"
    } else {
        "edit"
    }
}
fn shared_metadata(key: &str) -> bool {
    matches!(
        key,
        "title" | "authors" | "year" | "identifiers" | "keywords" | "tags" | "citekey"
    )
}
fn visible(r: &Record, user: &str, files: bool) -> Record {
    let mut result = r.clone();
    let show = |k: &str| {
        if k == "researchReview" && r.current_review().is_none() {
            return false;
        }
        if !files && !shared_metadata(k) && allowed_field(k) != "position" {
            return false;
        }
        allowed_field(k) != "position"
            || k.starts_with(&format!("position:{user}/"))
            || k == format!("favorite:{user}")
    };
    result.values.retain(|k, _| show(k));
    result.versions.retain(|k, _| show(k));
    result
        .conflicts
        .retain(|_, c| show(c["field"].as_str().unwrap_or("")));
    for c in result.conflicts.values_mut() {
        let name = c["field"].as_str().unwrap_or("");
        let current = if name == "deleted" {
            json!(r.deleted)
        } else {
            r.values.get(name).cloned().unwrap_or_default()
        };
        c["current"] = current;
    }
    result
}
impl Library {
    pub(super) fn process(
        &mut self,
        lib: &str,
        user: &str,
        op: &str,
        obj: &str,
        v: &Value,
    ) -> Outcome {
        match op {
            "pull" => {
                let m = &self.members[user];
                if !self.can(user, "read", &m.scope) {
                    return Err("denied");
                }
                let d = device(user, v)?;
                let old = self.devices.get(&d);
                let since = v["cursor"].as_u64().unwrap_or(0);
                let reset = v["epoch"] != self.epoch
                    || since < self.floor
                    || since > self.seq
                    || old.is_none_or(|x| x.seen < now() - 30 * DAY || since > x.issued);
                let changed: std::collections::BTreeSet<_> = if reset {
                    self.records.keys().collect()
                } else {
                    self.changes
                        .range((std::ops::Bound::Excluded(since), std::ops::Bound::Unbounded))
                        .map(|(_, id)| id)
                        .collect()
                };
                let records = changed
                    .into_iter()
                    .filter(|id| self.can(user, "read", id))
                    .map(|id| {
                        (
                            id,
                            visible(&self.records[id], user, self.can(user, "files", id)),
                        )
                    })
                    .collect::<Map<_, _>>();
                let files = self.can(user, "files", &m.scope);
                let entry = self.devices.entry(d).or_default();
                if reset {
                    entry.cursor = 0
                }
                entry.seen = now();
                entry.issued = self.seq;
                Ok(
                    json!({"user":user,"name":self.name,"role":m.role,"files":files,"records":records,"snapshot":reset,"cursor":self.seq,"epoch":self.epoch,"serial":entry.serial,"frozen":self.frozen,"readonly":v["protocol"]!=1}),
                )
            }
            "ack" => {
                let d = device(user, v)?;
                let n = number(v, "cursor")?;
                let Some(entry) = self.devices.get_mut(&d) else {
                    return Err("snapshot");
                };
                if v["epoch"] != self.epoch || n > entry.issued || n < entry.cursor {
                    return Err("snapshot");
                }
                entry.cursor = n;
                entry.seen = now();
                let confirmed = self
                    .devices
                    .values()
                    .filter(|d| d.seen >= now() - 30 * DAY)
                    .map(|d| d.cursor)
                    .min()
                    .unwrap_or(0);
                self.floor = self.floor.max(confirmed);
                self.changes.retain(|n, _| *n > self.floor);
                Ok(json!({"floor":self.floor}))
            }
            "research" | "reviews" | "propose" | "applyReview" | "undoReview" => {
                self.research(user, obj, v)
            }
            "push" => self.push(user, obj, v),
            "search" | "export" => {
                if !self.can(user, op, obj) {
                    return Err("denied");
                }
                let q = v["query"].as_str().unwrap_or("").to_lowercase();
                let records = self
                    .records
                    .iter()
                    .filter(|(id, r)| {
                        !r.deleted
                            && (obj.is_empty() || obj == **id)
                            && self.can(user, "read", id)
                            && r.values
                                .get("title")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_lowercase()
                                .contains(&q)
                    })
                    .map(|(id, r)| (id, visible(r, user, self.can(user, "files", id))))
                    .collect::<Map<_, _>>();
                Ok(json!({"records":records}))
            }
            "begin" | "commit" => {
                let permission = field(v, "permission")?;
                if !matches!(permission, "export" | "external" | "edit" | "files")
                    || !self.can(user, permission, obj)
                    || !self.can(user, "read", obj)
                {
                    return Err("denied");
                }
                let r = self
                    .records
                    .get(obj)
                    .filter(|r| !r.deleted)
                    .ok_or("invalid")?;
                let task = json!([user, obj, r.version, permission]);
                if op == "begin" {
                    let key = id();
                    self.tasks.insert(key.clone(), task);
                    Ok(json!({"task":key}))
                } else {
                    let key = field(v, "task")?;
                    if self.tasks.get(key) != Some(&task) {
                        return Err("changed");
                    }
                    self.tasks.remove(key);
                    Ok(json!({"record":visible(r,user,self.can(user,"files",obj))}))
                }
            }
            _ => self.admin(lib, user, op, v),
        }
    }
    fn push(&mut self, user: &str, obj: &str, v: &Value) -> Outcome {
        let d = device(user, v)?;
        let entry = self.devices.get(&d).ok_or("snapshot")?;
        if v["epoch"] != self.epoch || entry.seen < now() - 30 * DAY {
            return Err("snapshot");
        }
        let serial = number(v, "serial")?;
        let op = field(v, "id")?;
        let receipt = format!("{d}/{op}");
        let fingerprint = hash(v.to_string());
        if let Some((digest, version)) = self.receipts.get(&receipt) {
            return if *digest == fingerprint {
                Ok(json!({"duplicate":true,"version":version}))
            } else {
                Err("reused")
            };
        }
        if serial != entry.serial + 1 {
            return Err("order");
        }
        if obj.is_empty()
            || matches!(obj, "__proto__" | "constructor" | "prototype")
            || !self.can(user, "read", obj)
        {
            return Err("denied");
        }
        let base = number(v, "base")?;
        let mut row = self.records.get(obj).cloned().unwrap_or_default();
        if base > row.version || base > entry.issued {
            return Err("snapshot");
        }
        let version = self.seq + 1;
        let mut collision = false;
        if let Some(key) = v["resolve"].as_str() {
            let conflict = row.conflicts.remove(key).ok_or("changed")?;
            let name = field(&conflict, "field")?;
            let personal = name == format!("favorite:{user}") || name == format!("position:{d}");
            if !(self.can(user, "edit", obj) || personal && !row.deleted) {
                return Err("denied");
            }
            // An unrelated edit must not block resolution. A changed target or
            // deletion needs a fresh comparison instead of an implicit overwrite.
            if row.versions.get(name).copied().unwrap_or(0) > base
                || row.versions.get("deleted").copied().unwrap_or(0) > base
            {
                return Err("changed");
            }
            if v["useIncoming"] == true {
                if name == "deleted" {
                    row.deleted = conflict["incoming"] == true
                } else {
                    row.deleted = false;
                    row.values.insert(name.into(), conflict["incoming"].clone());
                }
                row.versions.insert(name.into(), version);
            }
        } else if let Some(deleted) = v["deleted"].as_bool() {
            if !self.can(user, "edit", obj) || row.version == 0 {
                return Err("denied");
            }
            if base != row.version && deleted != row.deleted {
                collision = true;
                row.conflicts.insert(id(),json!({"field":"deleted","incoming":deleted,"current":row.deleted,"user":user,"base":base}));
            } else {
                row.deleted = deleted;
                row.versions.insert("deleted".into(), version);
            }
        } else {
            let patch = v["patch"]
                .as_object()
                .filter(|m| !m.is_empty())
                .ok_or("invalid")?;
            if row.version == 0 && (!self.can(user, "edit", obj) || !patch.contains_key("title")) {
                return Err("denied");
            }
            for (k, val) in patch {
                if k.len() > 160
                    || k.is_empty()
                    || matches!(
                        k.as_str(),
                        "researchReview"
                            | "file"
                            | "deleted"
                            | "__proto__"
                            | "prototype"
                            | "constructor"
                    )
                    || k.chars().any(char::is_control)
                {
                    return Err("invalid");
                }
                if k == "title" && val.as_str().is_none_or(|s| s.trim().is_empty()) {
                    return Err("invalid");
                }
                if k.starts_with("annotation:")
                    && (!val.is_object()
                        || val.get("text").is_some_and(|t| !t.is_string())
                        || val.get("points").is_some_and(|p| !p.is_array()))
                {
                    return Err("invalid");
                }
                let permission = allowed_field(k);
                if !self.can(user, permission, obj) {
                    return Err("denied");
                }
                if permission == "position"
                    && k != &format!("position:{d}")
                    && k != &format!("favorite:{user}")
                {
                    return Err("denied");
                }
                if permission == "comment"
                    && !self.can(user, "edit", obj)
                    && (!k.starts_with(&format!("annotation:{user}/")) || val["kind"] != "comment")
                {
                    return Err("denied");
                }
                // A locally queued successor may depend on this device's earlier
                // receipt, but cannot supersede another device's intervening edit.
                let predecessor = v["previous"][k]
                    .as_str()
                    .and_then(|id| self.receipts.get(&format!("{d}/{id}")))
                    .map_or(0, |(_, version)| *version);
                if row.deleted
                    || row.versions.get(k).copied().unwrap_or(0) > base
                        && row.versions.get(k) != Some(&predecessor)
                        && row.values.get(k) != Some(val)
                {
                    collision = true;
                    row.conflicts.insert(id(),json!({"field":k,"incoming":val,"current":row.values.get(k),"user":user,"base":base,"deleted":row.deleted}));
                } else {
                    row.values.insert(k.clone(), val.clone());
                    row.versions.insert(k.clone(), version);
                }
            }
        }
        row.version = version;
        self.seq = version;
        self.changes.insert(version, obj.into());
        self.records.insert(obj.into(), row);
        self.receipts.insert(receipt, (fingerprint, version));
        self.devices.get_mut(&d).unwrap().serial = serial;
        Ok(json!({"version":version,"conflict":collision}))
    }
    pub(super) async fn copy(
        &self,
        db: &Connection,
        lib: &str,
        user: &str,
        obj: &str,
        v: &Value,
    ) -> Result<Outcome> {
        let Some((to, key)) = v["destination"]
            .as_str()
            .and_then(|s| s.split_once('.').map(|(to, _)| (to, s)))
        else {
            return Ok(Err("invalid"));
        };
        if to == lib || !self.can(user, "copy", obj) {
            return Ok(Err("denied"));
        }
        let Some(mut target) = load(db, to).await? else {
            return Ok(Err("denied"));
        };
        let Some(actor) = target.identify(key) else {
            return Ok(Err("denied"));
        };
        if target.root != self.root
            || target.frozen
            || !target.can(&actor, "edit", obj)
            || target.members[&actor].role == "Agent"
        {
            return Ok(Err("denied"));
        }
        let Some(row) = self.records.get(obj).filter(|r| !r.deleted) else {
            return Ok(Err("invalid"));
        };
        if target.records.contains_key(obj) {
            return Ok(Err("changed"));
        }
        target.seq += 1;
        target.changes.insert(target.seq, obj.into());
        let mut r = Record {
            version: target.seq,
            ..Default::default()
        };
        for (k, val) in &row.values {
            if shared_metadata(k) {
                r.values.insert(k.clone(), val.clone());
                r.versions.insert(k.clone(), target.seq);
            }
        }
        target.records.insert(obj.into(), r);
        save(db, to, &target).await?;
        audit(db, to, &actor, "receive", obj, target.seq, "ok").await?;
        Ok(Ok(json!({"copied":obj})))
    }
    pub(super) async fn file(
        &mut self,
        db: &Connection,
        lib: &str,
        user: &str,
        obj: &str,
        v: &Value,
    ) -> Result<Outcome> {
        if !self.can(user, "files", obj) || !self.can(user, "read", obj) {
            return Ok(Err("denied"));
        }
        let Some(row) = self.records.get(obj).filter(|r| !r.deleted) else {
            return Ok(Err("invalid"));
        };
        let Ok(digest) = field(v, "hash") else {
            return Ok(Err("invalid"));
        };
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(Err("invalid"));
        }
        let part = v["part"].as_i64().unwrap_or(0);
        if !(0..1024).contains(&part) {
            return Ok(Err("invalid"));
        }
        if v["op"] == "chunk" {
            if row.values.get("file").is_none_or(|f| f["hash"] != digest) {
                return Ok(Err("changed"));
            }
            let mut rows = db
                .query(
                    "SELECT data FROM replicaChunks WHERE lib=?1 AND file=?2 AND part=?3",
                    params![lib, digest, part],
                )
                .await?;
            return Ok(match rows.next().await? {
                Some(r) => Ok(json!({"data":r.get::<String>(0)?})),
                None => Err("invalid"),
            });
        }
        if !self.can(user, "edit", obj) {
            return Ok(Err("denied"));
        }
        let upload = format!("{user}/{obj}/{digest}");
        if v["op"] == "stage" {
            let data = v["data"].as_str().unwrap_or("");
            if !matches!(STANDARD.decode(data),Ok(b) if !b.is_empty()&&b.len()<=262144) {
                return Ok(Err("invalid"));
            }
            db.execute("INSERT INTO replicaChunks VALUES(?1,?2,?3,?4) ON CONFLICT(lib,file,part) DO UPDATE SET data=excluded.data",params![lib,upload,part,data]).await?;
            return Ok(Ok(json!({"part":part})));
        }
        if v["base"] != row.version {
            return Ok(Err("changed"));
        }
        let Some(kind) = v["kind"]
            .as_str()
            .filter(|k| matches!(*k, "pdf" | "epub" | "html"))
        else {
            return Ok(Err("invalid"));
        };
        let mut rows = db
            .query(
                "SELECT part,data FROM replicaChunks WHERE lib=?1 AND file=?2 ORDER BY part",
                params![lib, upload.clone()],
            )
            .await?;
        let mut hasher = Sha256::new();
        let mut parts = 0i64;
        let mut size = 0;
        while let Some(row) = rows.next().await? {
            if row.get::<i64>(0)? != parts {
                return Ok(Err("incomplete"));
            }
            let Ok(bytes) = STANDARD.decode(row.get::<String>(1)?) else {
                return Ok(Err("invalid"));
            };
            hasher.update(&bytes);
            size += bytes.len();
            parts += 1;
        }
        drop(rows);
        if parts == 0 || format!("{:x}", hasher.finalize()) != digest {
            return Ok(Err("checksum"));
        }
        db.execute("INSERT INTO replicaChunks SELECT lib,?1,part,data FROM replicaChunks WHERE lib=?2 AND file=?3 ON CONFLICT DO NOTHING",params![digest,lib,upload.clone()]).await?;
        db.execute(
            "DELETE FROM replicaChunks WHERE lib=?1 AND file=?2",
            params![lib, upload],
        )
        .await?;
        self.seq += 1;
        self.changes.insert(self.seq, obj.into());
        let row = self.records.get_mut(obj).unwrap();
        row.version = self.seq;
        row.values.insert(
            "file".into(),
            json!({"hash":digest,"parts":parts,"size":size,"kind":kind}),
        );
        row.versions.insert("file".into(), self.seq);
        Ok(Ok(json!({"version":self.seq})))
    }
}

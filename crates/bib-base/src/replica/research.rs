//! Research runs only over live, file-authorized sources. Never cache an
//! unfiltered result or return the number of hidden matches.
use super::*;

impl Record {
    pub(super) fn current_review(&self) -> Option<&Value> {
        let review = self.values.get("researchReview")?;
        let source = review["source"].as_str()?;
        let mark = self.values.get(source)?;
        (review["hash"] == self.values.get("file")?["hash"]
            && review["selection"] == hash(mark.to_string()))
        .then_some(review)
    }
}

fn located(mark: &Value, file: &Value) -> bool {
    mark["hash"] == file["hash"]
        && mark["page"].as_u64().is_some_and(|p| p > 0)
        && mark["anchor"].as_str().is_some_and(|a| !a.is_empty())
        && mark["quote"].as_str().is_some_and(|q| !q.trim().is_empty())
}

impl Library {
    fn evidence_access(&self, user: &str, obj: &str) -> bool {
        ["read", "files", "search"]
            .iter()
            .all(|grant| self.can(user, grant, obj))
    }

    pub(super) fn research(&mut self, user: &str, obj: &str, v: &Value) -> Outcome {
        let member = &self.members[user];
        let scope = if member.role == "Agent" && obj.is_empty() {
            member.scope.as_str()
        } else {
            obj
        };
        if !self.evidence_access(user, scope) {
            return Err("denied");
        }
        let op = field(v, "op")?;
        if op == "research" {
            let query = field(v, "query")?.trim().to_lowercase();
            if query.is_empty() {
                return Err("invalid");
            }
            let mut hits = Vec::new();
            for (article, row) in &self.records {
                if row.deleted
                    || (!scope.is_empty() && scope != article)
                    || !self.evidence_access(user, article)
                {
                    continue;
                }
                let Some(file) = row.values.get("file") else {
                    continue;
                };
                for (key, a) in &row.values {
                    if !key.starts_with("annotation:") || !located(a, file) {
                        continue;
                    }
                    let Some(quote) = a["quote"]
                        .as_str()
                        .filter(|s| s.to_lowercase().contains(&query))
                    else {
                        continue;
                    };
                    let review = row.current_review().filter(|r| r["source"] == key.as_str());
                    hits.push(json!({
                        "article":article, "title":row.values.get("title"), "version":row.version,
                        "source":key, "quote":quote, "page":a["page"], "anchor":a["anchor"],
                        "hash":file["hash"], "review":review
                    }));
                }
            }
            return Ok(json!({"hits":hits}));
        }
        if op == "reviews" {
            let reviews = self
                .reviews
                .iter()
                .filter(|(_, p)| {
                    p["owner"] == user
                        && p["state"] != "undone"
                        && p["object"]
                            .as_str()
                            .and_then(|k| self.records.get(k))
                            .is_some_and(|row| !row.deleted && p["version"] == row.version)
                        && p["object"]
                            .as_str()
                            .is_some_and(|id| self.evidence_access(user, id))
                })
                .collect::<Map<_, _>>();
            return Ok(json!({"reviews":reviews}));
        }
        if !self.can(user, "edit", obj) {
            return Err("denied");
        }
        let row = self
            .records
            .get(obj)
            .filter(|r| !r.deleted)
            .ok_or("invalid")?;
        if op == "propose" {
            if member.role != "Agent" {
                return Err("denied");
            }
            let source = field(v, "source")?;
            let mark = row
                .values
                .get(source)
                .filter(|_| source.starts_with("annotation:"))
                .ok_or("invalid")?;
            let file = row.values.get("file").ok_or("invalid")?;
            if row.version != number(v, "base")? || !located(mark, file) {
                return Err("changed");
            }
            let proposal = id();
            let text = v["text"]
                .as_str()
                .filter(|s| !s.trim().is_empty() && s.len() <= 8192)
                .ok_or("invalid")?;
            let after = json!({
                "text":text, "selection":hash(mark.to_string()), "source":source,
                "hash":mark["hash"], "agent":user, "basis":"model"
            });
            let change = json!({
                "before":row.current_review(), "after":after, "quote":mark["quote"], "page":mark["page"],
                "owner":member.by, "object":obj, "state":"pending", "version":row.version
            });
            self.reviews.insert(proposal.clone(), change.clone());
            return Ok(json!({"proposal":proposal,"change":change}));
        }
        let key = field(v, "proposal")?;
        let change = self.reviews.get(key).ok_or("invalid")?;
        if change["owner"] != user || change["object"] != obj {
            return Err("denied");
        }
        if change["version"] != row.version {
            return Err("changed");
        }
        let apply = op == "applyReview";
        if apply {
            let agent = field(&change["after"], "agent")?;
            if change["state"] != "pending"
                || !self.evidence_access(agent, obj)
                || !self.can(agent, "edit", obj)
            {
                return Err("denied");
            }
        } else if change["state"] != "applied" {
            return Err("changed");
        }
        let value = if apply {
            change["after"].clone()
        } else {
            change["before"].clone()
        };
        self.seq += 1;
        self.changes.insert(self.seq, obj.into());
        let row = self.records.get_mut(obj).unwrap();
        if value.is_null() {
            row.values.remove("researchReview");
        } else {
            row.values.insert("researchReview".into(), value);
        }
        row.version = self.seq;
        row.versions.insert("researchReview".into(), self.seq);
        let p = self.reviews.get_mut(key).unwrap();
        p["state"] = json!(if apply { "applied" } else { "undone" });
        p["version"] = json!(self.seq);
        p["operator"] = json!(user);
        p["time"] = json!(now());
        Ok(json!({"version":self.seq}))
    }
}

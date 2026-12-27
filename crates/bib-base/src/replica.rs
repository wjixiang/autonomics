//! Isolated library replicas. Only explicitly published records are visible to members.
//! The DB actor serializes ACL changes, content writes, receipts and audit entries.
use crate::{BibShared, Result, management::Action};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap as Map;
use turso::{
    Connection, params,
    transaction::{Transaction, TransactionBehavior},
};
use uuid::Uuid;
mod objects;
mod research;
type Outcome = std::result::Result<Value, &'static str>;
const DAY: i64 = 86400;
fn now() -> i64 {
    Utc::now().timestamp()
}
fn id() -> String {
    Uuid::new_v4().to_string()
}
fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn field<'a>(v: &'a Value, k: &str) -> std::result::Result<&'a str, &'static str> {
    v[k].as_str()
        .filter(|s| !s.is_empty() && s.len() <= 160 && !s.chars().any(char::is_control))
        .ok_or("invalid")
}
fn number(v: &Value, k: &str) -> std::result::Result<u64, &'static str> {
    v[k].as_u64().ok_or("invalid")
}
pub struct Call {
    admin: bool,
    root: String,
    key: String,
    body: Value,
}
impl std::fmt::Debug for Call {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Replica request (redacted)")
    }
}
impl BibShared {
    pub async fn replica(&self, admin: bool, key: String, body: Value) -> Result<Value> {
        let root = self
            .replica_root
            .canonicalize()
            .unwrap_or_else(|_| self.replica_root.clone());
        self.bib
            .manage(Action::Replica(Box::new(Call {
                admin,
                root: hash(root.as_os_str().as_encoded_bytes()),
                key,
                body,
            })))
            .await
    }
}
#[derive(Serialize, Deserialize, Default)]
struct Library {
    name: String,
    root: String,
    epoch: String,
    seq: u64,
    floor: u64,
    // Only the newest state per changed object is sent on a delta pull.
    #[serde(default)]
    changes: Map<u64, String>,
    frozen: bool,
    #[serde(default)]
    retired: Map<String, String>,
    members: Map<String, Member>,
    devices: Map<String, Device>,
    records: Map<String, Record>,
    receipts: Map<String, (String, u64)>,
    tasks: Map<String, Value>,
    #[serde(default)]
    reviews: Map<String, Value>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Member {
    #[serde(skip_serializing_if = "String::is_empty", default)]
    secret: String,
    role: String,
    files: bool,
    by: String,
    scope: String,
    grants: Vec<String>,
}
#[derive(Default, Serialize, Deserialize)]
struct Device {
    cursor: u64,
    seen: i64,
    serial: u64,
    issued: u64,
}
#[derive(Default, Serialize, Deserialize, Clone)]
struct Record {
    version: u64,
    deleted: bool,
    values: Map<String, Value>,
    versions: Map<String, u64>,
    conflicts: Map<String, Value>,
}
impl Library {
    fn issue(&mut self, lib: &str, user: &str, mut m: Member) -> Value {
        let key = format!("{lib}.{}", id());
        m.secret = hash(&key);
        self.members.insert(user.into(), m);
        json!({"key":key,"user":user,"library":lib,"epoch":self.epoch})
    }
    fn identify(&self, key: &str) -> Option<String> {
        let digest = hash(key);
        self.members
            .iter()
            .find(|(_, m)| m.secret == digest)
            .map(|(u, _)| u.clone())
    }
    fn can(&self, user: &str, action: &str, object: &str) -> bool {
        let Some(m) = self.members.get(user) else {
            return false;
        };
        if m.role == "Agent" {
            return m.scope == object
                && !object.is_empty()
                && m.grants.iter().any(|s| s == action)
                && self.members.get(&m.by).is_some_and(|p| p.role != "Agent")
                && self.can(&m.by, action, object);
        }
        match action {
            "manage" => matches!(m.role.as_str(), "Owner" | "Admin"),
            "external" | "owner" => m.role == "Owner",
            "files" => m.files,
            "edit" | "export" | "copy" => matches!(m.role.as_str(), "Owner" | "Admin" | "Editor"),
            "comment" => m.role != "Reader",
            "read" | "search" | "position" => true,
            _ => false,
        }
    }
    fn remove(&mut self, user: &str) {
        self.members.retain(|u, m| {
            let keep = u != user && !(m.role == "Agent" && m.by == user);
            if !keep {
                self.retired.insert(m.secret.clone(), u.clone());
            }
            keep
        });
        self.devices
            .retain(|k, _| !k.starts_with(&format!("{user}/")));
    }
    fn admin(&mut self, lib: &str, user: &str, op: &str, v: &Value) -> Outcome {
        let owner = self.can(user, "owner", "");
        if op == "leave" {
            if owner {
                return Err("transfer_first");
            }
            self.remove(user);
            return Ok(json!({"left":true}));
        }
        if owner && op == "freeze" {
            self.frozen = v["frozen"].as_bool().ok_or("invalid")?;
            self.tasks.clear();
            return Ok(json!({"frozen":self.frozen}));
        }
        if !self.can(user, "manage", "") {
            return Err("denied");
        }
        if op == "members" {
            return Ok(
                json!({"members":self.members.iter().map(|(name,m)|json!({"user":name,"role":m.role,"files":m.files,"scope":m.scope,"grants":m.grants})).collect::<Vec<_>>(),"devices":self.devices}),
            );
        }
        let target = field(v, "user")?;
        if target.len() > 64 || target == user || target.contains('/') || target == "system" {
            return Err("denied");
        }
        let existing = self.members.get(target).map(|m| m.role.as_str());
        if op == "transfer" && owner && existing.is_some_and(|role| role != "Agent") {
            self.members.get_mut(user).unwrap().role = "Admin".into();
            let member = self.members.get_mut(target).unwrap();
            member.role = "Owner".into();
            member.files = true;
            return Ok(json!({"owner":target}));
        }
        if existing == Some("Owner") || (!owner && matches!(existing, Some("Admin" | "Agent"))) {
            return Err("denied");
        }
        if op == "revoke" && existing.is_some() {
            self.remove(target);
            return Ok(json!({"revoked":true}));
        }
        let role = field(v, "role")?;
        if !(matches!(role, "Editor" | "Reviewer" | "Reader")
            || owner && matches!(role, "Admin" | "Agent"))
        {
            return Err("denied");
        }
        let files = v["files"] == true;
        if files && !self.can(user, "files", "") {
            return Err("denied");
        }
        if op == "role" && existing.is_some() && existing != Some("Agent") && role != "Agent" {
            let m = self.members.get_mut(target).unwrap();
            m.role = role.into();
            m.files = files;
            return Ok(json!({"updated":true}));
        }
        if op != "invite" || existing.is_some() || self.retired.values().any(|u| u == target) {
            return Err("invalid");
        }
        let mut member = Member {
            secret: String::new(),
            role: role.into(),
            files,
            by: user.into(),
            scope: String::new(),
            grants: vec![],
        };
        if role == "Agent" {
            member.scope = field(v, "scope")?.into();
            member.grants = serde_json::from_value(v["grants"].clone()).map_err(|_| "invalid")?;
            if !member.grants.iter().all(|g| {
                matches!(
                    g.as_str(),
                    "read" | "files" | "comment" | "edit" | "external" | "search" | "export"
                ) && self.can(user, g, &member.scope)
            }) {
                return Err("denied");
            }
        }
        Ok(self.issue(lib, target, member))
    }
}
async fn load(db: &Connection, lib: &str) -> Result<Option<Library>> {
    let mut rows = db
        .query("SELECT body FROM replicaLibraries WHERE id=?1", [lib])
        .await?;
    Ok(match rows.next().await? {
        Some(row) => Some(serde_json::from_str(&row.get::<String>(0)?)?),
        None => None,
    })
}
async fn save(db: &Connection, lib: &str, s: &Library) -> Result<()> {
    db.execute("INSERT INTO replicaLibraries VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET body=excluded.body",params![lib,serde_json::to_string(s)?]).await?;
    Ok(())
}
async fn audit(
    db: &Connection,
    lib: &str,
    user: &str,
    op: &str,
    obj: &str,
    version: u64,
    result: &str,
) -> Result<()> {
    db.execute("INSERT INTO replicaAudit VALUES(?1,?2)",params![lib,json!({"time":now(),"user":user,"action":op,"object":obj,"version":version,"result":result}).to_string()]).await?;
    Ok(())
}
pub(crate) async fn execute(db: &Connection, call: Call) -> Result<Value> {
    for sql in [
        "CREATE TABLE IF NOT EXISTS replicaLibraries(id TEXT PRIMARY KEY,body TEXT NOT NULL)",
        "CREATE TABLE IF NOT EXISTS replicaAudit(lib TEXT,entry TEXT)",
        "CREATE TABLE IF NOT EXISTS replicaChunks(lib TEXT,file TEXT,part INTEGER,data TEXT,PRIMARY KEY(lib,file,part))",
    ] {
        db.execute(sql, ()).await?;
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate).await?;
    match dispatch(&tx, call).await {
        Ok(v) => {
            tx.commit().await?;
            Ok(v)
        }
        Err(e) => {
            tx.rollback().await?;
            Err(e)
        }
    }
}
async fn dispatch(db: &Connection, call: Call) -> Result<Value> {
    let Call {
        admin,
        root,
        key,
        body: v,
    } = call;
    let op = v["op"].as_str().unwrap_or("");
    if admin && matches!(op, "create" | "recover") {
        let lib = if op == "create" {
            id()
        } else {
            v["library"].as_str().unwrap_or("").into()
        };
        let mut s = if op == "create" {
            let Ok(name) = field(&v, "name") else {
                return Ok(json!({"error":"invalid"}));
            };
            Library {
                name: name.into(),
                ..Default::default()
            }
        } else {
            let Some(mut s) = load(db, &lib).await? else {
                return Ok(json!({"error":"invalid"}));
            };
            s.members.clear();
            s.devices.clear();
            s.tasks.clear();
            s.reviews.clear();
            s.receipts.clear();
            s.frozen = false;
            s
        };
        s.root = root;
        s.epoch = id();
        let answer = s.issue(
            &lib,
            "owner",
            Member {
                secret: String::new(),
                role: "Owner".into(),
                files: true,
                by: "".into(),
                scope: "".into(),
                grants: vec![],
            },
        );
        save(db, &lib, &s).await?;
        audit(db, &lib, "system", op, "", s.seq, "ok").await?;
        return Ok(answer);
    }
    let Some((lib, _)) = key.split_once('.') else {
        return Ok(json!({"error":"denied"}));
    };
    let Some(mut s) = load(db, lib).await? else {
        return Ok(json!({"error":"denied"}));
    };
    let Some(user) = s.identify(&key) else {
        if let Some(revoked) = s.retired.get(&hash(&key)) {
            audit(db, lib, revoked, "revoked_request", "", s.seq, "denied").await?;
        }
        return Ok(json!({"error":"denied"}));
    };
    let object = field(&v, "object").unwrap_or("");
    let action = match op {
        "pull" | "ack" | "push" | "invite" | "members" | "audit" | "freeze" | "transfer"
        | "revoke" | "leave" | "role" | "stage" | "attach" | "chunk" | "copy" | "search"
        | "export" | "research" | "reviews" | "propose" | "applyReview" | "undoReview" => op,
        "begin" | "commit" => match v["permission"].as_str() {
            Some("external") => {
                if op == "begin" {
                    "begin_external"
                } else {
                    "commit_external"
                }
            }
            _ => op,
        },
        _ => "invalid",
    };
    let outcome = if root != s.root {
        Err("repair")
    } else if s.frozen
        && !(op == "pull" && s.can(&user, "owner", ""))
        && !matches!(op, "audit" | "freeze" | "revoke" | "members" | "leave")
    {
        Err("frozen")
    } else if !matches!(
        op,
        "pull" | "audit" | "members" | "chunk" | "search" | "export"
    ) && v["protocol"] != 1
    {
        Err("readonly")
    } else if s.members[&user].role == "Agent" && matches!(op, "push" | "attach" | "stage") {
        Err("denied")
    } else if op == "audit" && s.can(&user, "manage", "") {
        let mut rows = db
            .query(
                "SELECT entry FROM replicaAudit WHERE lib=?1 ORDER BY rowid DESC LIMIT 500",
                [lib],
            )
            .await?;
        let mut entries = vec![];
        while let Some(row) = rows.next().await? {
            entries.push(serde_json::from_str::<Value>(&row.get::<String>(0)?)?)
        }
        Ok(json!({"entries":entries}))
    } else if matches!(op, "stage" | "attach" | "chunk") {
        s.file(db, lib, &user, object, &v).await?
    } else if op == "copy" {
        s.copy(db, lib, &user, object, &v).await?
    } else {
        s.process(lib, &user, op, object, &v)
    };
    if outcome.is_ok() {
        save(db, lib, &s).await?;
    }
    audit(
        db,
        lib,
        &user,
        action,
        if matches!(op, "invite" | "role" | "revoke" | "transfer") {
            field(&v, "user").unwrap_or("")
        } else {
            object
        },
        s.records.get(object).map_or(s.seq, |r| r.version),
        outcome.as_ref().err().copied().unwrap_or("ok"),
    )
    .await?;
    Ok(outcome.unwrap_or_else(|e| json!({"error":e})))
}

//! Transactional undo ledger for writes issued by the Zotero migration worker.
use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use turso::{
    Connection, params, params_from_iter,
    transaction::{Transaction, TransactionBehavior},
};

use crate::{BibBase, Error, Result, actor::BibCommand, bib_base::BibCore};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS zoteroWriteContext (
    id INTEGER PRIMARY KEY CHECK(id=1),
    sourceLibrary TEXT NOT NULL, sourceHash TEXT NOT NULL
);
DELETE FROM zoteroWriteContext;
CREATE TABLE IF NOT EXISTS zoteroWrites (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    sourceLibrary TEXT NOT NULL,
    sourceHash TEXT NOT NULL,
    tableName TEXT NOT NULL,
    beforeRow TEXT,
    afterRow TEXT
);
CREATE INDEX IF NOT EXISTS zoteroWritesJob ON zoteroWrites(sourceLibrary,sourceHash,seq);
";

// Search indexes are derived from these rows. Dictionaries are shared and may
// be referenced by other articles, so the undo ledger never removes them.
const TABLES: &[&str] = &[
    "articles",
    "articleExtraFields",
    "authors",
    "identifiers",
    "duplicateKeys",
    "items",
    "articleItems",
    "collections",
    "collectionItems",
    "itemData",
    "itemCreators",
    "itemTags",
    "annotations",
    "annotationItems",
    "itemNotes",
    "itemAnnotations",
    "itemAttachments",
    "fulltexts",
    "fulltextItems",
    "zoteroNoteSources",
    "libraryUndo",
];

#[derive(Clone, Deserialize)]
pub struct MigrationFence {
    pub source_library: String,
    pub source_hash: String,
    pub generation: i64,
}

pub fn staging_key(library: &str, hash: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(hash.as_bytes());
    digest.update([0]);
    digest.update(library.as_bytes());
    format!("{:x}", digest.finalize())
}

tokio::task_local! {
    pub static MIGRATION_WRITE: MigrationFence;
}

struct Table {
    name: &'static str,
    columns: Vec<String>,
    keys: Vec<usize>,
}

impl Table {
    fn json_row(&self, prefix: &str) -> String {
        format!(
            "json_array({})",
            self.columns
                .iter()
                .map(|col| format!("{prefix}\"{col}\""))
                .collect::<Vec<_>>()
                .join(",")
        )
    }

    fn key_filter(&self) -> String {
        self.keys
            .iter()
            .enumerate()
            .map(|(param, col)| format!("\"{}\" IS ?{}", self.columns[*col], param + 1))
            .collect::<Vec<_>>()
            .join(" AND ")
    }

    fn key_params(&self, image: &[Value]) -> Result<Vec<turso::Value>> {
        self.keys
            .iter()
            .map(|key| sql_value(&image[*key]))
            .collect()
    }
}

async fn tables(conn: &Connection) -> Result<HashMap<String, Table>> {
    let mut result = HashMap::new();
    for &name in TABLES {
        let mut rows = conn
            .query(format!("PRAGMA table_info(\"{name}\")"), ())
            .await?;
        let mut columns = Vec::new();
        let mut keys = Vec::new();
        while let Some(row) = rows.next().await? {
            let key = row.get::<i64>(5)?;
            if key > 0 {
                keys.push((key, columns.len()));
            }
            columns.push(row.get::<String>(1)?);
        }
        if keys.is_empty() {
            return Err(Error::Unknown(format!(
                "Migration ledger requires a primary key on {name}"
            )));
        }
        keys.sort_unstable();
        result.insert(
            name.to_owned(),
            Table {
                name,
                columns,
                keys: keys.into_iter().map(|(_, index)| index).collect(),
            },
        );
    }
    Ok(result)
}

/// Trigger writes participate in the same transactions as the records being
/// migrated, including a commit whose HTTP response never reaches the client.
pub(crate) async fn install(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA).await?;
    for table in tables(conn).await?.into_values() {
        let prior = table.json_row("OLD.");
        let next = table.json_row("NEW.");
        for (event, before, after, condition) in [
            ("INSERT", "NULL", next.as_str(), ""),
            (
                "UPDATE",
                prior.as_str(),
                next.as_str(),
                " AND beforeRow IS NOT afterRow",
            ),
            ("DELETE", prior.as_str(), "NULL", ""),
        ] {
            conn.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS zoteroTrack_{event}_{table_name}
                 AFTER {event} ON \"{table_name}\"
                 BEGIN
                     INSERT INTO zoteroWrites(sourceLibrary,sourceHash,tableName,beforeRow,afterRow)
                     SELECT sourceLibrary,sourceHash,'{table_name}',beforeRow,afterRow
                     FROM zoteroWriteContext, (SELECT {before} AS beforeRow,{after} AS afterRow)
                     WHERE id=1{condition};
                 END;",
                table_name = table.name,
            ))
            .await?;
        }
    }
    Ok(())
}

pub(crate) async fn begin(conn: &Connection, job: &MigrationFence) -> Result<()> {
    let inserted = conn.execute(
        "INSERT INTO zoteroWriteContext(id,sourceLibrary,sourceHash) SELECT 1,sourceLibrary,sourceHash
         FROM zoteroMigrationJobs WHERE sourceLibrary=?1 AND sourceHash=?2 AND generation=?3 AND state='running'",
        params![job.source_library.as_str(),job.source_hash.as_str(),job.generation],
    ).await?;
    if inserted != 1 {
        return Err(Error::MetadataConflict(
            "Migration generation is no longer active.".into(),
        ));
    }
    Ok(())
}

pub(crate) async fn end(conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM zoteroWriteContext", ()).await?;
    Ok(())
}

fn sql_value(value: &Value) -> Result<turso::Value> {
    Ok(match value {
        Value::Null => turso::Value::Null,
        Value::String(value) => turso::Value::Text(value.clone()),
        Value::Number(value) => value
            .as_i64()
            .map(turso::Value::Integer)
            .or_else(|| value.as_f64().map(turso::Value::Real))
            .ok_or_else(|| Error::Unknown("Invalid numeric value in migration ledger".into()))?,
        _ => {
            return Err(Error::Unknown(
                "Invalid SQL value in migration ledger".into(),
            ));
        }
    })
}

fn image(raw: Option<String>, table: &Table) -> Result<Option<Vec<Value>>> {
    raw.map(|raw| {
        let values: Vec<Value> = serde_json::from_str(&raw)?;
        if values.len() != table.columns.len() {
            return Err(Error::MetadataConflict(format!(
                "Table {} changed since migration",
                table.name
            )));
        }
        Ok(values)
    })
    .transpose()
}

fn changed(table: &str) -> Error {
    Error::MetadataConflict(format!(
        "A migrated record in {table} has changed. No migration changes were undone."
    ))
}

#[derive(Debug, Serialize)]
pub struct RollbackPreview {
    pub source_hash: String,
    pub generation: i64,
    pub revision: i64,
    pub writes: u64,
    pub created_citekeys: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, utoipa::ToSchema)]
pub struct RollbackConfirmation {
    pub generation: i64,
    pub revision: i64,
}

impl BibBase {
    pub async fn inspect_zotero_rollback(&self, library: &str) -> Result<RollbackPreview> {
        self.call(|reply| BibCommand::InspectZoteroRollback {
            library: library.to_owned(),
            reply,
        })
        .await
    }

    pub async fn rollback_zotero(
        &self,
        library: &str,
        confirm: Option<RollbackConfirmation>,
    ) -> Result<RollbackPreview> {
        self.call(|reply| BibCommand::RollbackZotero {
            library: library.to_owned(),
            confirm,
            reply,
        })
        .await
    }
}

pub(crate) async fn inspect(conn: &Connection, library: &str) -> Result<RollbackPreview> {
    let mut rows = conn
        .query(
            "SELECT sourceHash,generation,state FROM zoteroMigrationJobs WHERE sourceLibrary=?1",
            params![library],
        )
        .await?;
    let row = rows
        .next()
        .await?
        .ok_or_else(|| Error::NotFound(library.to_owned()))?;
    let hash: String = row.get(0)?;
    let generation: i64 = row.get(1)?;
    let state: String = row.get(2)?;
    drop(rows);
    if state == "running" {
        return Err(Error::MetadataConflict(
            "Pause the active migration before undoing it.".into(),
        ));
    }
    let mut rows = conn.query(
        "SELECT COUNT(*),COALESCE(MAX(seq),0) FROM zoteroWrites WHERE sourceLibrary=?1 AND sourceHash=?2",
        params![library,hash.as_str()],
    ).await?;
    let row = rows
        .next()
        .await?
        .ok_or_else(|| Error::NotFound(library.to_owned()))?;
    let count: i64 = row.get(0)?;
    let revision: i64 = row.get(1)?;
    drop(rows);
    if count == 0 {
        let mut archive = conn
            .query(
                "SELECT 1 FROM zoteroSourceArchives WHERE sourceLibrary=?1 AND sourceHash=?2",
                params![library, hash.as_str()],
            )
            .await?;
        if state == "rolled_back" || archive.next().await?.is_none() {
            return Err(Error::NotFound("No tracked migration changes".into()));
        }
    }
    let mut keys = conn.query(
        "SELECT json_extract(afterRow,'$[1]') FROM zoteroWrites
         WHERE sourceLibrary=?1 AND sourceHash=?2 AND tableName='articles' AND beforeRow IS NULL AND afterRow IS NOT NULL",
        params![library,hash.as_str()],
    ).await?;
    let mut created_citekeys = Vec::new();
    while let Some(row) = keys.next().await? {
        if let Some(key) = row.get::<Option<String>>(0)? {
            created_citekeys.push(key);
        }
    }
    Ok(RollbackPreview {
        source_hash: hash,
        generation,
        revision,
        writes: count as u64,
        created_citekeys,
    })
}

impl BibCore {
    pub(crate) async fn rollback_zotero(
        &self,
        library: &str,
        confirm: Option<RollbackConfirmation>,
    ) -> Result<RollbackPreview> {
        let conn = self.write_conn();
        // Disabling cascades for this connection prevents removal of unrelated
        // records. A complete FK check must pass before committing the inverse.
        conn.pragma_update("foreign_keys", false).await?;
        let result = async {
            let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).await?;
            let result = reverse(&tx, library, confirm.as_ref()).await;
            match result {
                Ok(preview) if confirm.is_some() => {
                    tx.commit().await?;
                    Ok(preview)
                }
                other => {
                    tx.rollback().await?;
                    other
                }
            }
        }
        .await;
        conn.pragma_update("foreign_keys", true).await?;
        result
    }
}

async fn reverse(
    conn: &Connection,
    library: &str,
    confirm: Option<&RollbackConfirmation>,
) -> Result<RollbackPreview> {
    let preview = inspect(conn, library).await?;
    if confirm.is_some_and(|expected| {
        expected.revision != preview.revision || expected.generation != preview.generation
    }) {
        return Err(Error::MetadataConflict(
            "Migration changed after preview.".into(),
        ));
    }
    let tables = tables(conn).await?;
    let references = incoming_references(conn).await?;
    let mut affected = HashSet::new();
    let mut before = i64::MAX;
    loop {
        let mut rows = conn
            .query(
                "SELECT seq,tableName,beforeRow,afterRow FROM zoteroWrites
             WHERE sourceLibrary=?1 AND sourceHash=?2 AND seq<?3 ORDER BY seq DESC LIMIT 128",
                params![library, preview.source_hash.as_str(), before],
            )
            .await?;
        let mut page = Vec::new();
        while let Some(row) = rows.next().await? {
            before = row.get(0)?;
            page.push((
                row.get::<String>(1)?,
                row.get::<Option<String>>(2)?,
                row.get::<Option<String>>(3)?,
            ));
        }
        drop(rows);
        if page.is_empty() {
            break;
        }
        for (name, prior, next) in page {
            let table = tables.get(&name).ok_or_else(|| {
                Error::Unknown(format!("Unknown table {name} in migration ledger"))
            })?;
            let prior = image(prior, table)?;
            let next = image(next, table)?;
            let identity = next
                .as_ref()
                .or(prior.as_ref())
                .ok_or_else(|| changed(&name))?;
            match name.as_str() {
                "articles" | "articleItems" | "fulltexts" => {
                    if let Some(id) = identity[0].as_str() {
                        affected.insert(id.to_owned());
                    }
                }
                "annotations" => {
                    if let Some(id) = identity[1].as_str() {
                        affected.insert(id.to_owned());
                    }
                }
                "itemAttachments" | "collectionItems" => {
                    if let Some(item_id) = identity[1].as_i64() {
                        let mut parents = conn
                            .query(
                                "SELECT article_id FROM articleItems WHERE itemID=?1",
                                params![item_id],
                            )
                            .await?;
                        if let Some(row) = parents.next().await? {
                            affected.insert(row.get::<String>(0)?);
                        }
                    }
                }
                _ => {}
            }
            reverse_row(
                conn,
                table,
                prior.as_deref(),
                next.as_deref(),
                identity,
                &references,
            )
            .await?;
        }
    }
    for id in affected {
        crate::bib_base::sync_legacy_search_terms(conn, &id).await?;
        crate::bib_base::sync_search_index(conn, &id).await?;
    }
    let mut references = conn.query("PRAGMA foreign_key_check", ()).await?;
    if references.next().await?.is_some() {
        return Err(Error::MetadataConflict(
            "A later object depends on migrated data. No migration changes were undone.".into(),
        ));
    }
    drop(references);
    conn.execute(
        "DELETE FROM zoteroWrites WHERE sourceLibrary=?1 AND sourceHash=?2",
        params![library, preview.source_hash.as_str()],
    )
    .await?;
    conn.execute("UPDATE zoteroMigrationJobs SET state='rolled_back' WHERE sourceLibrary=?1 AND sourceHash=?2",params![library,preview.source_hash.as_str()]).await?;
    Ok(preview)
}

struct Dependency {
    table: String,
    columns: Vec<(String, Option<String>)>,
}

// Discover incoming references from the database rather than relying on the
// foreign_key_check pragma while cascades are suspended.
async fn incoming_references(conn: &Connection) -> Result<HashMap<String, Vec<Dependency>>> {
    let mut rows = conn
        .query(
            "SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%REFERENCES%'",
            (),
        )
        .await?;
    let mut children = Vec::new();
    while let Some(row) = rows.next().await? {
        children.push(row.get::<String>(0)?);
    }
    drop(rows);
    let mut references: HashMap<String, Vec<Dependency>> = HashMap::new();
    for child in children {
        if child.eq_ignore_ascii_case("searchTerms") {
            continue;
        } // rebuilt in this transaction
        let mut rows = conn
            .query(format!("PRAGMA foreign_key_list({})", quote(&child)), ())
            .await?;
        let mut by_constraint: HashMap<i64, (String, Dependency)> = HashMap::new();
        while let Some(row) = rows.next().await? {
            let key = row.get::<i64>(0)?;
            let parent = row.get::<String>(2)?.to_ascii_lowercase();
            by_constraint
                .entry(key)
                .or_insert_with(|| {
                    (
                        parent,
                        Dependency {
                            table: child.clone(),
                            columns: Vec::new(),
                        },
                    )
                })
                .1
                .columns
                .push((row.get(3)?, row.get(4)?));
        }
        for (_, (parent, constraint)) in by_constraint {
            references.entry(parent).or_default().push(constraint);
        }
    }
    Ok(references)
}

fn quote(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

async fn ensure_no_dependents(
    conn: &Connection,
    table: &Table,
    row: &[Value],
    references: &HashMap<String, Vec<Dependency>>,
) -> Result<()> {
    for dependency in references
        .get(&table.name.to_ascii_lowercase())
        .into_iter()
        .flatten()
    {
        let mut clauses = Vec::new();
        let mut values = Vec::new();
        for (position, (child, parent)) in dependency.columns.iter().enumerate() {
            let index = parent
                .as_ref()
                .and_then(|parent| {
                    table
                        .columns
                        .iter()
                        .position(|column| column.eq_ignore_ascii_case(parent))
                })
                .or_else(|| table.keys.get(position).copied())
                .ok_or_else(|| changed(table.name))?;
            if row[index].is_null() {
                break;
            }
            clauses.push(format!("{}=?{}", quote(child), position + 1));
            values.push(sql_value(&row[index])?);
        }
        if clauses.len() != dependency.columns.len() {
            continue;
        }
        let mut rows = conn
            .query(
                format!(
                    "SELECT 1 FROM {} WHERE {} LIMIT 1",
                    quote(&dependency.table),
                    clauses.join(" AND ")
                ),
                params_from_iter(values),
            )
            .await?;
        if rows.next().await?.is_some() {
            return Err(Error::MetadataConflict(format!(
                "A later object in {} depends on migrated data in {}. No migration changes were undone.",
                dependency.table, table.name
            )));
        }
    }
    Ok(())
}

async fn reverse_row(
    conn: &Connection,
    table: &Table,
    prior: Option<&[Value]>,
    next: Option<&[Value]>,
    identity: &[Value],
    references: &HashMap<String, Vec<Dependency>>,
) -> Result<()> {
    let predicate = table.key_filter();
    let keys = table.key_params(identity)?;
    let mut rows = conn
        .query(
            format!(
                "SELECT {} FROM \"{}\" WHERE {predicate}",
                table.json_row(""),
                table.name
            ),
            params_from_iter(keys.clone()),
        )
        .await?;
    let current = image(
        rows.next()
            .await?
            .map(|row| row.get::<String>(0))
            .transpose()?,
        table,
    )?;
    drop(rows);
    let same = match (current.as_deref(), next) {
        (Some(current), Some(next)) => table.columns.iter().zip(current.iter().zip(next)).all(
            |(column, (actual, expected))| actual == expected || derived_column(table.name, column),
        ),
        (None, None) => true,
        _ => false,
    };
    if !same {
        return Err(changed(table.name));
    }
    match (prior, next) {
        (None, Some(next)) => {
            ensure_no_dependents(conn, table, next, references).await?;
            conn.execute(
                format!("DELETE FROM \"{}\" WHERE {predicate}", table.name),
                params_from_iter(keys),
            )
            .await?;
        }
        (Some(prior), None) => {
            let values = prior.iter().map(sql_value).collect::<Result<Vec<_>>>()?;
            conn.execute(
                format!(
                    "INSERT INTO \"{}\" VALUES ({})",
                    table.name,
                    vec!["?"; values.len()].join(",")
                ),
                params_from_iter(values),
            )
            .await?;
        }
        (Some(prior), Some(_)) => {
            if table.key_params(prior)? != keys {
                return Err(changed(table.name));
            }
            let columns = table
                .columns
                .iter()
                .enumerate()
                .map(|(index, col)| format!("{}=?{}", quote(col), keys.len() + index + 1))
                .collect::<Vec<_>>()
                .join(",");
            let values = keys
                .into_iter()
                .chain(prior.iter().map(sql_value).collect::<Result<Vec<_>>>()?);
            conn.execute(
                format!("UPDATE \"{}\" SET {columns} WHERE {predicate}", table.name),
                params_from_iter(values),
            )
            .await?;
        }
        (None, None) => return Err(changed(table.name)),
    }
    Ok(())
}

// The extractor can finish after a successful upload. It changes generated
// search inputs for the same attachment, without changing its identity or bytes.
fn derived_column(table: &str, column: &str) -> bool {
    match table {
        "fulltexts" => matches!(
            column,
            "text_content" | "extract_status" | "text_format" | "extracted_by" | "extract_error"
        ),
        "fulltextItems" => matches!(
            column,
            "indexedPages"
                | "totalPages"
                | "indexedChars"
                | "totalChars"
                | "version"
                | "synced"
                | "extractionStatus"
                | "extractedTextFormat"
                | "extractedBy"
                | "extractError"
                | "vfsExtractedPath"
                | "textContent"
        ),
        _ => false,
    }
}

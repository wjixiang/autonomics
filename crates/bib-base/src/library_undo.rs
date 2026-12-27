//! Scoped before-images for import batches and duplicate merges.
use crate::{
    BibBase, Error, Result,
    actor::BibCommand,
    bib_base::{BibCore, sync_search_index},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use turso::{
    Connection, Value, params, params_from_iter,
    transaction::{Transaction, TransactionBehavior},
};

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS libraryUndo (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    undoneAt TEXT,
    articleIDs TEXT NOT NULL,
    beforeImage TEXT,
    afterRevision TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS libraryUndo_kind ON libraryUndo(kind,createdAt);
";

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum UndoKind {
    ImportBatch,
    Merge,
}
impl UndoKind {
    fn key(self) -> &'static str {
        match self {
            Self::ImportBatch => "import_batch",
            Self::Merge => "merge",
        }
    }
}

#[derive(Debug, Serialize)]
pub struct UndoEntry {
    pub id: String,
    pub label: String,
    pub created_at: String,
    pub article_ids: Vec<String>,
    pub available: bool,
}

#[derive(Debug, Serialize)]
pub struct UndoPreview {
    pub operation: UndoEntry,
    pub revision: String,
    pub citation_keys: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize)]
enum Cell {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}
impl From<Value> for Cell {
    fn from(value: Value) -> Self {
        match value {
            Value::Null => Self::Null,
            Value::Integer(v) => Self::Integer(v),
            Value::Real(v) => Self::Real(v),
            Value::Text(v) => Self::Text(v),
            Value::Blob(v) => Self::Blob(v),
        }
    }
}
impl From<Cell> for Value {
    fn from(value: Cell) -> Self {
        match value {
            Cell::Null => Self::Null,
            Cell::Integer(v) => Self::Integer(v),
            Cell::Real(v) => Self::Real(v),
            Cell::Text(v) => Self::Text(v),
            Cell::Blob(v) => Self::Blob(v),
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(crate) struct RecordImage {
    tables: BTreeMap<String, Vec<Vec<Cell>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expected_after: Option<BTreeMap<String, String>>,
}

// Parents precede children. Shared dictionaries are neither deleted nor rewritten.
const TABLES: &[&str] = &[
    "articles",
    "authors",
    "identifiers",
    "articleExtraFields",
    "articleTrash",
    "items",
    "articleItems",
    "itemAttachments",
    "itemNotes",
    "annotations",
    "itemAnnotations",
    "annotationItems",
    "fulltexts",
    "fulltextItems",
    "itemData",
    "itemCreators",
    "itemTags",
    "collectionItems",
    "zoteroNoteSources",
    "zoteroNoteEdits",
    "discoveryImportProvenance",
    "discoveryImportIdentities",
    "discoveryItemLinks",
    "articleRedirects",
];

pub(crate) async fn record_image(conn: &Connection, ids: &[String]) -> Result<RecordImage> {
    if ids.is_empty() {
        return Ok(RecordImage::default());
    }
    let args = ids.iter().cloned().map(Value::Text).collect::<Vec<_>>();
    let slots = (1..=ids.len())
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(",");
    let parents = format!("SELECT itemID FROM articleItems WHERE article_id IN ({slots})");
    let attachments =
        format!("SELECT itemID FROM itemAttachments WHERE parentItemID IN ({parents})");
    let notes = format!("SELECT itemID FROM itemNotes WHERE parentItemID IN ({parents})");
    let item_ann =
        format!("SELECT itemID FROM itemAnnotations WHERE parentItemID IN ({attachments})");
    let annotations = format!(
        "SELECT itemID FROM annotationItems JOIN annotations ON id=annotation_id WHERE article_id IN ({slots})"
    );
    let family =
        format!("{parents} UNION {attachments} UNION {notes} UNION {item_ann} UNION {annotations}");
    let mut tables = BTreeMap::new();
    for &table in TABLES {
        let clause = match table {
            "articles" => format!("id IN ({slots})"),
            "articleExtraFields"
            | "articleTrash"
            | "discoveryImportProvenance"
            | "discoveryImportIdentities" => format!("articleID IN ({slots})"),
            "discoveryItemLinks" => {
                format!("articleID IN ({slots}) OR relatedArticleID IN ({slots})")
            }
            "articleRedirects" => format!("oldID IN ({slots}) OR targetID IN ({slots})"),
            "annotationItems" => format!(
                "annotation_id IN (SELECT id FROM annotations WHERE article_id IN ({slots}))"
            ),
            "items" | "itemData" | "itemCreators" | "itemTags" | "collectionItems"
            | "zoteroNoteSources" | "zoteroNoteEdits" | "itemAnnotations" | "fulltextItems" => {
                format!("itemID IN ({family})")
            }
            "itemAttachments" | "itemNotes" => format!("parentItemID IN ({parents})"),
            _ => format!("article_id IN ({slots})"),
        };
        let mut rows = conn
            .query(
                format!("SELECT * FROM {table} WHERE {clause}"),
                params_from_iter(args.clone()),
            )
            .await?;
        let mut values = Vec::new();
        while let Some(row) = rows.next().await? {
            let row = (0..row.column_count())
                .map(|index| row.get_value(index).map(Cell::from))
                .collect::<std::result::Result<Vec<_>, _>>()?;
            // A table's internal row order can change after restoring a merge.
            values.push((serde_json::to_vec(&row)?, row));
        }
        values.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        if table == "zoteroNoteEdits" && values.is_empty() {
            continue;
        }
        tables.insert(
            table.to_owned(),
            values.into_iter().map(|(_, row)| row).collect(),
        );
    }
    Ok(RecordImage {
        tables,
        expected_after: None,
    })
}

impl RecordImage {
    fn revision(&self) -> Result<String> {
        Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(self)?)))
    }

    fn sections(&self) -> Result<BTreeMap<String, String>> {
        self.tables
            .iter()
            .map(|(name, rows)| {
                Ok((
                    name.clone(),
                    format!("{:x}", Sha256::digest(serde_json::to_vec(rows)?)),
                ))
            })
            .collect()
    }

    fn texts(&self, table: &str, column: usize) -> impl Iterator<Item = &str> {
        self.tables
            .get(table)
            .into_iter()
            .flatten()
            .filter_map(move |row| match row.get(column) {
                Some(Cell::Text(value)) => Some(value.as_str()),
                _ => None,
            })
    }

    async fn restore(self, conn: &Connection) -> Result<()> {
        let mut rows_by_table = self.tables;
        for &table in TABLES {
            for record in rows_by_table.remove(table).unwrap_or_default() {
                let bind = vec!["?"; record.len()].join(",");
                let sql = format!("INSERT INTO {table} VALUES ({bind})");
                conn.execute(sql, params_from_iter(record.into_iter().map(Value::from)))
                    .await?;
            }
        }
        Ok(())
    }
}

pub(crate) async fn save_operation(
    conn: &Connection,
    kind: UndoKind,
    label: &str,
    ids: &[String],
    before: Option<&RecordImage>,
) -> Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let after = record_image(conn, ids).await?;
    let revision = after.revision()?;
    let before = before
        .map(|before| {
            let mut image = serde_json::to_value(before)?;
            image["expected_after"] = serde_json::to_value(after.sections()?)?;
            Ok::<_, Error>(image.to_string())
        })
        .transpose()?;
    conn.execute(
        "INSERT INTO libraryUndo(id,kind,label,createdAt,articleIDs,beforeImage,afterRevision)
                 VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![
            id.as_str(),
            kind.key(),
            label,
            chrono::Utc::now().to_rfc3339(),
            serde_json::to_string(ids)?,
            before,
            revision
        ],
    )
    .await?;
    Ok(id)
}

// Permanently erased articles must not leave recoverable before-images.
pub(crate) async fn forget_article(conn: &Connection, id: &str) -> Result<()> {
    let mut affected = HashSet::from([id.to_owned()]);
    let mut rows = conn
        .query(
            "SELECT oldID FROM articleRedirects WHERE targetID=?1",
            params![id],
        )
        .await?;
    while let Some(row) = rows.next().await? {
        affected.insert(row.get::<String>(0)?);
    }
    drop(rows);
    let mut rows = conn
        .query("SELECT id,articleIDs FROM libraryUndo", ())
        .await?;
    let mut operations = Vec::new();
    while let Some(row) = rows.next().await? {
        let ids = serde_json::from_str::<Vec<String>>(&row.get::<String>(1)?)?;
        if ids.iter().any(|id| affected.contains(id)) {
            operations.push(row.get::<String>(0)?);
        }
    }
    drop(rows);
    for operation in operations {
        conn.execute("DELETE FROM libraryUndo WHERE id=?1", params![operation])
            .await?;
    }
    Ok(())
}

fn entry(row: &turso::Row) -> Result<UndoEntry> {
    Ok(UndoEntry {
        id: row.get(0)?,
        label: row.get(1)?,
        created_at: row.get(2)?,
        article_ids: serde_json::from_str(&row.get::<String>(3)?)?,
        available: row.get::<Option<String>>(4)?.is_none(),
    })
}

async fn load(
    conn: &Connection,
    kind: UndoKind,
    id: &str,
) -> Result<(UndoEntry, Option<String>, String)> {
    let mut rows=conn.query(
        "SELECT id,label,createdAt,articleIDs,undoneAt,beforeImage,afterRevision FROM libraryUndo WHERE id=?1 AND kind=?2",
        params![id,kind.key()],
    ).await?;
    let row = rows
        .next()
        .await?
        .ok_or_else(|| Error::NotFound(id.into()))?;
    Ok((entry(&row)?, row.get(5)?, row.get(6)?))
}

fn changed() -> Error {
    Error::MetadataConflict("Records or their relationships changed after the operation. No records were changed by undo.".into())
}

fn explain_conflict(before: Option<&str>, current: &RecordImage) -> Result<Error> {
    let Some(before) = before else {
        return Ok(changed());
    };
    let saved: RecordImage = serde_json::from_str(before)?;
    let Some(expected) = saved.expected_after else {
        return Ok(changed());
    };
    let actual = current.sections()?;
    let changed_sections: Vec<_> = expected
        .iter()
        .filter(|(table, digest)| actual.get(*table) != Some(*digest))
        .map(|(table, _)| table.as_str())
        .collect();
    if changed_sections.is_empty() {
        return Ok(changed());
    }
    Ok(Error::MetadataConflict(format!(
        "The merge has changed in {}. No records were changed by undo.",
        changed_sections.join(", ")
    )))
}

impl BibCore {
    pub(crate) async fn undo_entries(&self, kind: UndoKind) -> Result<Vec<UndoEntry>> {
        let conn = self.conn();
        let mut rows=conn.query(
            "SELECT id,label,createdAt,articleIDs,undoneAt FROM libraryUndo WHERE kind=?1 AND undoneAt IS NULL ORDER BY createdAt DESC,id LIMIT 50",
            params![kind.key()],
        ).await?;
        let mut entries = Vec::new();
        while let Some(row) = rows.next().await? {
            entries.push(entry(&row)?);
        }
        Ok(entries)
    }

    pub(crate) async fn preview_undo(&self, kind: UndoKind, id: &str) -> Result<UndoPreview> {
        let conn = self.conn();
        let (operation, before, expected) = load(&conn, kind, id).await?;
        let image = record_image(&conn, &operation.article_ids).await?;
        let revision = image.revision()?;
        if !operation.available || revision != expected {
            return Err(explain_conflict(before.as_deref(), &image)?);
        }
        let citation_keys = image
            .texts("articles", 1)
            .chain(image.texts("articleRedirects", 1))
            .map(str::to_owned)
            .collect();
        Ok(UndoPreview {
            operation,
            revision,
            citation_keys,
        })
    }

    pub(crate) async fn apply_undo(
        &self,
        kind: UndoKind,
        id: &str,
        revision: Option<&str>,
    ) -> Result<UndoEntry> {
        let connection = self.write_conn();
        let tx = Transaction::new_unchecked(&connection, TransactionBehavior::Immediate).await?;
        let result = async {
            let (mut entry, before, expected) = load(&tx, kind, id).await?;
            let after = record_image(&tx, &entry.article_ids).await?;
            if !entry.available
                || revision.is_some_and(|revision| expected != revision)
                || revision.is_some() && after.revision()? != expected
            {
                return Err(explain_conflict(before.as_deref(), &after)?);
            }
            if revision.is_none() && kind != UndoKind::Merge {
                return Err(changed());
            }
            match kind {
                UndoKind::ImportBatch => {
                    // Retain recoverability and original bytes. Reused objects
                    // were never part of the batch's recorded write set.
                    for id in &entry.article_ids {
                        tx.execute(
                            "INSERT INTO articleTrash(articleID,deletedAt) VALUES(?1,?2)",
                            params![id.as_str(), chrono::Utc::now().to_rfc3339()],
                        )
                        .await?;
                    }
                }
                UndoKind::Merge => {
                    let before: RecordImage = serde_json::from_str(&before.ok_or_else(changed)?)?;
                    let target = entry.article_ids.first().ok_or_else(changed)?;
                    if revision.is_none() {
                        let expected_ids: BTreeSet<_> = before
                            .texts("articleRedirects", 0)
                            .chain(entry.article_ids.iter().skip(1).map(String::as_str))
                            .collect();
                        let actual_ids: BTreeSet<_> = after.texts("articleRedirects", 0).collect();
                        if expected_ids != actual_ids
                            || after.texts("articles", 0).ne([target.as_str()])
                            || after.texts("articleRedirects", 2).any(|id| id != target)
                        {
                            return Err(Error::MetadataConflict(
                                "A later merge changed the link chain. Recover that merge first."
                                    .into(),
                            ));
                        }
                    }
                    let aliases = after
                        .texts("articleRedirects", 0)
                        .map(str::to_owned)
                        .collect::<Vec<_>>();
                    for alias in aliases {
                        tx.execute(
                            "DELETE FROM articleRedirects WHERE oldID=?1",
                            params![alias],
                        )
                        .await?;
                    }
                    crate::zotero_model::delete_article_item(&tx, target).await?;
                    tx.execute("DELETE FROM articles WHERE id=?1", params![target.as_str()])
                        .await?;
                    before.restore(&tx).await?;
                    for id in &entry.article_ids {
                        let article = Self::get_article_on(&tx, id).await?.ok_or_else(changed)?;
                        crate::library_merge::update_duplicate_keys(&tx, &article).await?;
                    }
                }
            }
            for article in &entry.article_ids {
                sync_search_index(&tx, article).await?;
            }
            tx.execute(
                "UPDATE libraryUndo SET undoneAt=?2,beforeImage=NULL WHERE id=?1",
                params![id, chrono::Utc::now().to_rfc3339()],
            )
            .await?;
            entry.available = false;
            Ok(entry)
        }
        .await;
        match result {
            Ok(value) => {
                tx.commit().await?;
                Ok(value)
            }
            Err(error) => {
                tx.rollback().await?;
                Err(error)
            }
        }
    }
}

impl BibBase {
    pub async fn undo_entries(&self, kind: UndoKind) -> Result<Vec<UndoEntry>> {
        self.call(|reply| BibCommand::ListUndo { kind, reply })
            .await
    }
    pub async fn preview_undo(&self, kind: UndoKind, id: &str) -> Result<UndoPreview> {
        self.call(|reply| BibCommand::PreviewUndo {
            kind,
            id: id.to_owned(),
            reply,
        })
        .await
    }
    pub async fn apply_undo(&self, kind: UndoKind, id: &str, revision: &str) -> Result<UndoEntry> {
        self.call(|reply| BibCommand::ApplyUndo {
            kind,
            id: id.to_owned(),
            revision: Some(revision.to_owned()),
            reply,
        })
        .await
    }
    /// Only called on the independently restored database, never the live library.
    pub(crate) async fn recover_merge_before_image(&self, id: &str) -> Result<UndoEntry> {
        self.call(|reply| BibCommand::ApplyUndo {
            kind: UndoKind::Merge,
            id: id.to_owned(),
            revision: None,
            reply,
        })
        .await
    }
}

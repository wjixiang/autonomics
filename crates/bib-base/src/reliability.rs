//! Recoverable deletion and compare-and-swap metadata updates.
use crate::bib_base::{BibCore, sync_search_index};
use crate::{BibBase, Error, Result};
use bib_types::Article;
use sha2::{Digest, Sha256};
use turso::{
    Connection,
    transaction::{Transaction, TransactionBehavior},
};

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS articleTrash (articleID TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE, deletedAt TEXT NOT NULL); CREATE TABLE IF NOT EXISTS articleExtraFields (articleID TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE, data TEXT NOT NULL);";

/// Metadata content token. Every writer, including agents/imports, changes this
/// token when metadata changes; timestamps intentionally are not part of it.
pub fn article_revision(article: &Article) -> String {
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(article).expect("Article is serializable"))
    )
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct TrashedArticle {
    pub article: Article,
    pub deleted_at: String,
}

pub(crate) async fn is_trashed(conn: &Connection, id: &str) -> Result<bool> {
    let mut rows = conn
        .query(
            "SELECT 1 FROM articleTrash WHERE articleID=?1",
            turso::params![id],
        )
        .await?;
    Ok(rows.next().await?.is_some())
}

pub(crate) async fn ensure_identifiers_available(
    conn: &Connection,
    article: &Article,
) -> Result<()> {
    for identifier in &article.identifiers {
        // Arbitrary identifiers include URLs whose path components are case-sensitive.
        let collation = if identifier.kind == bib_types::IdKind::Other {
            "BINARY"
        } else {
            "NOCASE"
        };
        let mut rows = conn.query(format!("SELECT article_id FROM identifiers WHERE kind=?1 AND value=?2 COLLATE {collation} AND article_id<>?3 LIMIT 1"),turso::params![identifier.kind.as_str(), identifier.value.trim(), article.id.as_str()]).await?;
        if let Some(row) = rows.next().await? {
            return Err(Error::MetadataConflict(format!(
                "Identifier {}:{} belongs to record {} (possibly in trash).",
                identifier.kind.as_str(),
                identifier.value,
                row.get::<String>(0)?
            )));
        }
    }
    Ok(())
}

pub(crate) fn record_zotero_manual_fields(
    current: &Article,
    article: &mut Article,
    updated_at: &str,
) -> Result<()> {
    use bib_types::{FIELD_PROVENANCE_KEY, FieldProvenance};
    if !current.extra_fields.contains_key("zotero.raw") {
        return Ok(());
    }
    let old = serde_json::to_value(current)?;
    let edited = serde_json::to_value(&*article)?;
    let mut origins = current
        .extra_fields
        .get(FIELD_PROVENANCE_KEY)
        .map(|value| {
            serde_json::from_str::<std::collections::BTreeMap<String, FieldProvenance>>(value)
        })
        .transpose()?
        .unwrap_or_default();
    let manual = || FieldProvenance {
        source: "manual".into(),
        updated_at: Some(updated_at.to_owned()),
        manual: true,
    };
    for (name, value) in edited.as_object().into_iter().flatten() {
        if !matches!(name.as_str(), "id" | "citekey" | "source" | "extra_fields")
            && old.get(name) != Some(value)
        {
            origins.insert(name.clone(), manual());
        }
    }
    for key in current
        .extra_fields
        .keys()
        .chain(article.extra_fields.keys())
        .filter(|key| !key.starts_with("zotero."))
    {
        if current.extra_fields.get(key) != article.extra_fields.get(key) {
            origins.insert(format!("extra_fields.{key}"), manual());
        }
    }
    article.extra_fields.insert(
        FIELD_PROVENANCE_KEY.into(),
        serde_json::to_string(&origins)?,
    );
    Ok(())
}

// Unattended refreshes may add new metadata, but cannot replace explicit
// edits or erase source extensions omitted by older clients.
pub(crate) async fn refresh_metadata<'a>(
    conn: &Connection,
    incoming: &'a Article,
) -> Result<std::borrow::Cow<'a, Article>> {
    use bib_types::{FIELD_PROVENANCE_KEY, FieldProvenance};
    use std::borrow::Cow;
    let mut rows = conn
        .query(
            "SELECT data FROM articleExtraFields WHERE articleID=?1",
            turso::params![incoming.id.as_str()],
        )
        .await?;
    let Some(row) = rows.next().await? else {
        return Ok(Cow::Borrowed(incoming));
    };
    let extra: std::collections::BTreeMap<String, String> =
        serde_json::from_str(&row.get::<String>(0)?)?;
    drop(rows);
    let mut merged = incoming.clone();
    for (key, value) in &extra {
        if key.starts_with("zotero.") || !merged.extra_fields.contains_key(key) {
            merged.extra_fields.insert(key.clone(), value.clone());
        }
    }
    if let Some(origins) = extra.get(FIELD_PROVENANCE_KEY) {
        let origins: std::collections::BTreeMap<String, FieldProvenance> =
            serde_json::from_str(origins)?;
        let old = BibCore::get_article_on(conn, &incoming.id)
            .await?
            .ok_or_else(|| Error::NotFound(incoming.id.clone()))?;
        let previous = serde_json::to_value(&old)?;
        let update = serde_json::to_value(&merged)?;
        for (name, field) in origins {
            if !field.manual {
                continue;
            }
            let changed = if let Some(key) = name.strip_prefix("extra_fields.") {
                old.extra_fields.get(key) != merged.extra_fields.get(key)
            } else {
                previous.get(&name) != update.get(&name)
            };
            if changed {
                return Err(Error::MetadataConflict(format!(
                    "Refresh conflicts with manual field {name}"
                )));
            }
        }
    }
    Ok(Cow::Owned(merged))
}

impl BibCore {
    pub(crate) async fn create_manual_article_checked(
        &self,
        mut article: Article,
    ) -> Result<Article> {
        let conn = self.write_conn();
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).await?;
        let result = async {
            article.id = uuid::Uuid::new_v4().to_string();
            article.created_at = Some(chrono::Utc::now());
            article.updated_at = article.created_at;
            ensure_identifiers_available(&tx, &article).await?;
            Self::upsert_article_in_tx(&tx, &article).await?;
            crate::zotero_model::ensure_article_item(&tx, &article.id).await?;
            crate::zotero_model::write_article_item(&tx, &article).await?;
            sync_search_index(&tx, &article.id).await?;
            Self::get_article_on(&tx, &article.id)
                .await?
                .ok_or_else(|| Error::NotFound(article.id.clone()))
        }
        .await;
        match result {
            Ok(value) => {
                tx.commit().await?;
                Ok(value)
            }
            Err(error) => {
                let _ = tx.rollback().await;
                Err(error)
            }
        }
    }

    pub(crate) async fn update_article_checked(
        &self,
        mut article: Article,
        expected: Option<String>,
    ) -> Result<Article> {
        let conn = self.write_conn();
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).await?;
        let result = async {
            if is_trashed(&tx, &article.id).await? {
                return Err(Error::NotFound(article.id.clone()));
            }
            let current = Self::get_article_on(&tx, &article.id)
                .await?
                .ok_or_else(|| Error::NotFound(article.id.clone()))?;
            if expected
                .as_ref()
                .is_some_and(|token| *token != article_revision(&current))
            {
                return Err(Error::MetadataConflict(
                    "This record changed after editing began. Reload and review your changes."
                        .into(),
                ));
            }
            if article.title.trim().is_empty() {
                return Err(Error::Unknown("title cannot be empty".into()));
            }
            ensure_identifiers_available(&tx, &article).await?;
            // Source fields are immutable. An older client may omit fields
            // it does not know about even when it sends other extension data.
            let omitted = article.extra_fields.is_empty();
            let clearable = [
                "publisher",
                "place",
                "edition",
                "book_title",
                "university",
                "institution",
                "report_type",
                "patent_number",
                "website_title",
                "access_date",
                "url",
            ];
            for (key, value) in &current.extra_fields {
                if key.starts_with("zotero.") {
                    article.extra_fields.insert(key.clone(), value.clone());
                } else if omitted || !clearable.contains(&key.as_str()) {
                    article
                        .extra_fields
                        .entry(key.clone())
                        .or_insert_with(|| value.clone());
                }
            }
            article.created_at = current.created_at;
            let now = chrono::Utc::now();
            record_zotero_manual_fields(&current, &mut article, &now.to_rfc3339())?;
            article.updated_at = Some(now);
            Self::upsert_article_in_tx(&tx, &article).await?;
            crate::zotero_model::ensure_article_item(&tx, &article.id).await?;
            crate::zotero_model::write_article_item(&tx, &article).await?;
            sync_search_index(&tx, &article.id).await?;
            // Return canonical storage order (identifiers are keyed by kind).
            Self::get_article_on(&tx, &article.id)
                .await?
                .ok_or_else(|| Error::NotFound(article.id.clone()))
        }
        .await;
        match result {
            Ok(value) => {
                tx.commit().await?;
                Ok(value)
            }
            Err(error) => {
                let _ = tx.rollback().await;
                Err(error)
            }
        }
    }
    pub(crate) async fn set_article_trash(&self, id: &str, trashed: bool) -> Result<bool> {
        let conn = self.write_conn();
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).await?;
        let result = async {
            if Self::get_article_on(&tx, id).await?.is_none() {
                return Err(Error::NotFound(id.into()));
            }
            let changed = if trashed {
                tx.execute(
                    "INSERT OR IGNORE INTO articleTrash(articleID,deletedAt) VALUES (?1,?2)",
                    turso::params![id, chrono::Utc::now().to_rfc3339()],
                )
                .await?
            } else {
                tx.execute(
                    "DELETE FROM articleTrash WHERE articleID=?1",
                    turso::params![id],
                )
                .await?
            };
            if changed > 0 {
                sync_search_index(&tx, id).await?;
            }
            Ok(changed > 0)
        }
        .await;
        match result {
            Ok(value) => {
                tx.commit().await?;
                Ok(value)
            }
            Err(error) => {
                let _ = tx.rollback().await;
                Err(error)
            }
        }
    }
    pub(crate) async fn list_article_trash(
        &self,
        limit: usize,
        offset: usize,
    ) -> Result<(Vec<TrashedArticle>, u64)> {
        let conn = self.conn();
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Deferred).await?;
        let result = async {
            let mut rows = tx.query("SELECT COUNT(*) FROM articleTrash", ()).await?;
            let total = rows.next().await?.expect("count").get::<i64>(0)? as u64;
            drop(rows);
            let mut rows = tx.query("SELECT articleID,deletedAt FROM articleTrash ORDER BY deletedAt DESC,articleID LIMIT ?1 OFFSET ?2", turso::params![limit.min(500) as i64,offset as i64]).await?;
            let mut ids = Vec::new();
            while let Some(row) = rows.next().await? { ids.push((row.get::<String>(0)?,row.get::<String>(1)?)); }
            drop(rows);
            let mut articles = Vec::new();
            for (id,deleted_at) in ids { if let Some(article) = Self::get_article_on(&tx,&id).await? { articles.push(TrashedArticle{article,deleted_at}); } }
            Ok((articles,total))
        }.await;
        match result {
            Ok(value) => {
                tx.commit().await?;
                Ok(value)
            }
            Err(error) => {
                let _ = tx.rollback().await;
                Err(error)
            }
        }
    }
}

impl BibBase {
    pub async fn create_manual_article_checked(&self, article: Article) -> Result<Article> {
        self.call(|reply| crate::actor::BibCommand::CreateManualArticleChecked { article, reply })
            .await
    }

    pub async fn erase_trashed_article(&self, id: &str) -> Result<u64> {
        self.call(|reply| crate::actor::BibCommand::EraseTrashedArticle {
            id: id.into(),
            reply,
        })
        .await
    }
    pub async fn update_article_checked(
        &self,
        article: Article,
        expected_revision: Option<String>,
    ) -> Result<Article> {
        self.call(|reply| crate::actor::BibCommand::UpdateArticleChecked {
            article,
            expected_revision,
            reply,
        })
        .await
    }
    pub async fn set_article_trash(&self, id: &str, trashed: bool) -> Result<bool> {
        self.call(|reply| crate::actor::BibCommand::SetArticleTrash {
            id: id.into(),
            trashed,
            reply,
        })
        .await
    }
    pub async fn list_article_trash(
        &self,
        limit: usize,
        offset: usize,
    ) -> Result<(Vec<TrashedArticle>, u64)> {
        self.call(|reply| crate::actor::BibCommand::ListArticleTrash {
            limit,
            offset,
            reply,
        })
        .await
    }
}

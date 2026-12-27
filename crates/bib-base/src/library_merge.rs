//! Atomic interchange import and explicitly confirmed record merge.
use crate::bib_base::{BibCore, sync_search_index};
use crate::{BibBase, Error, Result};
use bib_types::{AddedBy, Article, ArticleRole};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use turso::transaction::{Transaction, TransactionBehavior};
#[derive(Debug, Clone, Serialize)]
pub struct LibraryImportOutcome {
    pub undo_id: Option<String>,
    pub imported_ids: Vec<String>,
    pub skipped_ids: Vec<String>,
}
fn identity_key(identifier: &bib_types::Identifier) -> String {
    if matches!(identifier.kind, bib_types::IdKind::Other) {
        return format!("other:{}", identifier.value.trim());
    }
    crate::discovery_merge::identifier_key(identifier).unwrap_or_else(|| {
        format!(
            "{}:{}",
            identifier.kind.as_str(),
            identifier.value.trim().to_lowercase()
        )
    })
}
pub fn library_identity_keys(article: &Article) -> Vec<String> {
    article.identifiers.iter().map(identity_key).collect()
}
async fn asset_revision(conn: &turso::Connection, id: &str) -> Result<String> {
    let mut rows=conn.query("SELECT i.key,COALESCE(a.vfsPath,''),COALESCE(a.storageHash,''),COALESCE(f.extractionStatus,''),COALESCE(f.extractedTextFormat,''),COALESCE(f.extractedBy,''),COALESCE(f.vfsExtractedPath,''),COALESCE(f.textContent,'') FROM articleItems m JOIN itemAttachments a ON a.parentItemID=m.itemID JOIN items i ON i.itemID=a.itemID LEFT JOIN fulltextItems f ON f.itemID=a.itemID WHERE m.article_id=?1 ORDER BY i.key",turso::params![id]).await?;
    let mut hash = Sha256::new();
    while let Some(row) = rows.next().await? {
        for index in 0..8 {
            let value = row.get::<String>(index)?;
            hash.update((value.len() as u64).to_le_bytes());
            hash.update(value.as_bytes());
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}
impl BibCore {
    pub(crate) async fn library_merge_asset_revisions(
        &self,
        ids: Vec<String>,
    ) -> Result<HashMap<String, String>> {
        let conn = self.conn();
        let mut result = HashMap::new();
        for id in ids {
            let revision = asset_revision(&conn, &id).await?;
            result.insert(id, revision);
        }
        Ok(result)
    }

    pub(crate) async fn import_library_records(
        &self,
        articles: Vec<Article>,
        collection: Option<String>,
    ) -> Result<LibraryImportOutcome> {
        let conn = self.write_conn();
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).await?;
        let result = async {
            let mut outcome = LibraryImportOutcome {
                undo_id: None,
                imported_ids: Vec::new(),
                skipped_ids: Vec::new(),
            };
            let mut identity_map = HashMap::<String, HashSet<String>>::new();
            let mut rows = tx
                .query("SELECT article_id,kind,value FROM identifiers", ())
                .await?;
            while let Some(row) = rows.next().await? {
                let id = row.get::<String>(0)?;
                let kind = row.get::<String>(1)?;
                let value = row.get::<String>(2)?;
                if let Ok(kind) =
                    serde_json::from_value::<bib_types::IdKind>(serde_json::json!(kind))
                {
                    let identifier = bib_types::Identifier::new(kind, value);
                    let key = identity_key(&identifier);
                    identity_map.entry(key).or_default().insert(id);
                }
            }
            drop(rows);
            let redirected=active_redirects(&tx).await?;
            let zotero = articles.first().filter(|article|matches!(article.source,bib_types::ArticleSource::Zotero)).map(|article|
                article.extra_fields.get("zotero.library").cloned().unwrap_or_else(||"Zotero".into())
            );
            for article in articles {
                let mut matches = HashSet::new();
                if let Some(target)=redirected.get(&article.id) {matches.insert(target.clone());}
                if let Some(existing)=Self::get_article_on(&tx,&article.id).await? { matches.insert(existing.id); }
                for key in library_identity_keys(&article) { if let Some(ids)=identity_map.get(&key) { matches.extend(ids.iter().cloned()); } }
                if matches.len()>1 { return Err(Error::Unknown(format!("Ambiguous identifiers for {} match multiple records; resolve conflicts before importing",article.title))); }
                let existing=matches.into_iter().next();
                if let Some(id) = existing {
                    if zotero.is_some() && crate::reliability::is_trashed(&tx, &id).await? {
                        return Err(Error::MetadataConflict(format!(
                            "Matching record {id} is in the trash. Restore it before retrying the import."
                        )));
                    }
                    outcome.skipped_ids.push(id);
                    continue;
                }
                Self::upsert_article_in_tx(&tx, &article).await?;
                crate::zotero_model::write_article_item(&tx, &article).await?;
                if let Some(collection) = &collection {
                    Self::add_to_collection_in_tx(
                        &tx,
                        collection,
                        &article.id,
                        ArticleRole::Referenced,
                        AddedBy::User,
                        None,
                    )
                    .await?;
                }
                sync_search_index(&tx, &article.id).await?;
                for key in library_identity_keys(&article) {
                    identity_map.entry(key).or_default().insert(article.id.clone());
                }
                outcome.imported_ids.push(article.id);
            }
            if let Some(label)=zotero && !outcome.imported_ids.is_empty() {
                outcome.undo_id=Some(crate::library_undo::save_operation(
                    &tx,crate::library_undo::UndoKind::ImportBatch,&label,&outcome.imported_ids,None
                ).await?);
            }
            Ok(outcome)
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
    pub(crate) async fn merge_library_articles(
        &self,
        target_id: String,
        source_ids: Vec<String>,
        expected: HashMap<String, String>,
        metadata: Option<Article>,
        expected_assets: Option<HashMap<String, String>>,
    ) -> Result<Article> {
        let unique: HashSet<_> = source_ids.iter().collect();
        if unique.len() != source_ids.len()
            || source_ids.is_empty()
            || source_ids.len() > 100
            || source_ids.contains(&target_id)
        {
            return Err(Error::Unknown(
                "Select 1–100 distinct source records and a separate target".into(),
            ));
        }
        let conn = self.write_conn();
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).await?;
        let result=async{
   let mut records=Vec::new();for id in std::iter::once(&target_id).chain(source_ids.iter()){
    if crate::reliability::is_trashed(&tx,id).await?{return Err(Error::NotFound(id.clone()));}
    let article=Self::get_article_on(&tx,id).await?.ok_or_else(||Error::NotFound(id.clone()))?;
    if expected.get(id)!=Some(&crate::article_revision(&article)){return Err(Error::SearchConflict("Records changed; reload duplicate review before merging".into()));}records.push(article);
   }
   let mut target=records.remove(0);
   let prior_target=target.clone();
   let ids=std::iter::once(target_id.clone()).chain(source_ids.iter().cloned()).collect::<Vec<_>>();
   let before=crate::library_undo::record_image(&tx,&ids).await?;
   if let Some(metadata)=metadata { target.title=metadata.title;target.authors=metadata.authors;target.year=metadata.year;target.journal=metadata.journal;target.volume=metadata.volume;target.issue=metadata.issue;target.pages=metadata.pages;target.abstract_text=metadata.abstract_text;target.extra_fields.extend(metadata.extra_fields.into_iter().filter(|(k,_)|!k.starts_with("zotero."))); }
   target.title=target.title.trim().into();for author in &mut target.authors { author.last_name=author.last_name.trim().into(); }
   if target.year.is_some_and(|year| year==0 || year>9999) || target.authors.iter().any(|author|author.last_name.trim().is_empty()) { return Err(Error::Unknown("Invalid year or author in merged metadata".into())); }
   if target.title.trim().is_empty(){return Err(Error::Unknown("The merged title cannot be empty".into()));}
   let target_item=crate::zotero_model::ensure_article_item(&tx,&target_id).await?;
   let mut rows=tx.query("SELECT libraryID FROM items WHERE itemID=?1",turso::params![target_item]).await?;let library=rows.next().await?.ok_or_else(||Error::NotFound(target_id.clone()))?.get::<i64>(0)?;drop(rows);
   for source in records{
    if let Some(expected_assets)=&expected_assets { if expected_assets.get(&source.id)!=Some(&asset_revision(&tx,&source.id).await?) { return Err(Error::SearchConflict("Attachments changed while preparing merge; review again".into())); } }
    let source_item=crate::zotero_model::ensure_article_item(&tx,&source.id).await?;
    let mut rows=tx.query("SELECT libraryID FROM items WHERE itemID=?1",turso::params![source_item]).await?;let source_library=rows.next().await?.ok_or_else(||Error::NotFound(source.id.clone()))?.get::<i64>(0)?;drop(rows);
    if library!=source_library{return Err(Error::Unknown("Records in different libraries cannot be merged".into()));}
    // Keep every lookup one hop, including A -> B -> C, in the merge transaction.
    tx.execute("INSERT OR IGNORE INTO discoveryItemLinks(articleID,relatedArticleID,relation)
                    SELECT ?1,relatedArticleID,relation FROM discoveryItemLinks WHERE articleID=?2 AND relatedArticleID<>?1 AND relatedArticleID<>?2",
                    turso::params![target_id.as_str(),source.id.as_str()]).await?;
    tx.execute("INSERT OR IGNORE INTO discoveryItemLinks(articleID,relatedArticleID,relation)
                    SELECT articleID,?1,relation FROM discoveryItemLinks WHERE relatedArticleID=?2 AND articleID<>?1 AND articleID<>?2",
                    turso::params![target_id.as_str(),source.id.as_str()]).await?;
    tx.execute("UPDATE articleRedirects SET targetID=?1 WHERE targetID=?2",turso::params![target_id.as_str(),source.id.as_str()]).await?;
    tx.execute("INSERT INTO articleRedirects(oldID,oldKey,targetID) VALUES(?1,?2,?3)",turso::params![source.id.as_str(),source.citekey.clone(),target_id.as_str()]).await?;
    for identifier in source.identifiers {if let Some(current)=target.identifiers.iter().find(|i|i.kind==identifier.kind){if current.value!=identifier.value{return Err(Error::Unknown(format!("Conflicting {} identifiers; edit records before merging",identifier.kind.as_str())));}}else{target.identifiers.push(identifier);}}
    for (key,value) in source.extra_fields { target.extra_fields.entry(key).or_insert(value); }
    for keyword in source.keywords{if !target.keywords.contains(&keyword){target.keywords.push(keyword);}}
    let mut active = tx.query("SELECT 1 FROM fulltextItems f JOIN itemAttachments a ON a.itemID=f.itemID WHERE a.parentItemID=?1 AND (f.extractionStatus='running' OR (f.extractionStatus='pending' AND a.vfsPath IS NOT NULL AND a.linkMode<>3)) LIMIT 1",turso::params![source_item]).await?;
    if active.next().await?.is_some() { return Err(Error::Unknown("Wait for attachment extraction to finish before merging".into())); }
    drop(active);
    // Move ownership; stored object URIs and attachment keys stay unchanged.
    tx.execute("UPDATE itemAttachments SET parentItemID=?1 WHERE parentItemID=?2",turso::params![target_item,source_item]).await?;
    tx.execute("UPDATE itemNotes SET parentItemID=?1 WHERE parentItemID=?2",turso::params![target_item,source_item]).await?;
    tx.execute("UPDATE annotations SET article_id=?1 WHERE article_id=?2",turso::params![target_id.clone(),source.id.clone()]).await?;
    tx.execute("INSERT OR IGNORE INTO collectionItems(collectionID,itemID,orderIndex,role,fetch_status,added_by,note,added_at) SELECT collectionID,?1,orderIndex,role,fetch_status,added_by,note,added_at FROM collectionItems WHERE itemID=?2",turso::params![target_item,source_item]).await?;
    // Transfer a preferred file only when the target has none. Clear the unique source pointer first.
    let mut rows=tx.query("SELECT attachmentItemID FROM articleItems WHERE article_id=?1",turso::params![source.id.clone()]).await?;let preferred=rows.next().await?.and_then(|row|row.get::<i64>(0).ok());drop(rows);
    tx.execute("UPDATE articleItems SET attachmentItemID=NULL WHERE article_id=?1",turso::params![source.id.clone()]).await?;
    if let Some(preferred)=preferred{tx.execute("UPDATE articleItems SET attachmentItemID=?2 WHERE article_id=?1 AND attachmentItemID IS NULL",turso::params![target_id.clone(),preferred]).await?;}
    tx.execute("UPDATE fulltexts SET article_id=?1 WHERE article_id=?2 AND NOT EXISTS(SELECT 1 FROM fulltexts WHERE article_id=?1)",turso::params![target_id.clone(),source.id.clone()]).await?;
    crate::zotero_model::delete_article_item(&tx,&source.id).await?;
    tx.execute("DELETE FROM articles WHERE id=?1",turso::params![source.id.clone()]).await?;
    sync_search_index(&tx,&source.id).await?;
   }
   crate::reliability::ensure_identifiers_available(&tx,&target).await?;
   crate::reliability::record_zotero_manual_fields(&prior_target,&mut target,&chrono::Utc::now().to_rfc3339())?;
   target.updated_at=Some(chrono::Utc::now());Self::upsert_article_in_tx(&tx,&target).await?;crate::zotero_model::write_article_item(&tx,&target).await?;sync_search_index(&tx,&target_id).await?;
   let article=Self::get_article_on(&tx,&target_id).await?.ok_or_else(||Error::NotFound(target_id))?;
   crate::library_undo::save_operation(&tx,crate::library_undo::UndoKind::Merge,&article.title,&ids,Some(&before)).await?;
   Ok(article)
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
    pub async fn library_merge_asset_revisions(
        &self,
        ids: Vec<String>,
    ) -> Result<HashMap<String, String>> {
        self.call(|reply| crate::actor::BibCommand::LibraryMergeAssetRevisions { ids, reply })
            .await
    }

    pub async fn import_library_records(
        &self,
        articles: Vec<Article>,
        collection: Option<String>,
    ) -> Result<LibraryImportOutcome> {
        self.call(|reply| crate::actor::BibCommand::ImportLibraryRecords {
            articles,
            collection,
            reply,
        })
        .await
    }
    pub async fn merge_library_articles(
        &self,
        target_id: String,
        source_ids: Vec<String>,
        expected: HashMap<String, String>,
    ) -> Result<Article> {
        self.merge_library_articles_with_metadata(target_id, source_ids, expected, None)
            .await
    }
    pub async fn merge_library_articles_with_metadata(
        &self,
        target_id: String,
        source_ids: Vec<String>,
        expected: HashMap<String, String>,
        metadata: Option<Article>,
    ) -> Result<Article> {
        self.merge_library_articles_checked(target_id, source_ids, expected, metadata, None)
            .await
    }
    pub async fn merge_library_articles_checked(
        &self,
        target_id: String,
        source_ids: Vec<String>,
        expected: HashMap<String, String>,
        metadata: Option<Article>,
        expected_assets: Option<HashMap<String, String>>,
    ) -> Result<Article> {
        self.call(|reply| crate::actor::BibCommand::MergeLibraryArticles {
            target_id,
            source_ids,
            expected,
            metadata,
            expected_assets,
            reply,
        })
        .await
    }
}

pub(crate) const DUPLICATE_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS duplicateKeys(
    reason TEXT NOT NULL,
    articleID TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    PRIMARY KEY(reason,articleID)
);
CREATE INDEX IF NOT EXISTS duplicateKeys_article ON duplicateKeys(articleID);
CREATE TABLE IF NOT EXISTS duplicateIndexVersion(version INTEGER PRIMARY KEY);
";

fn title_match_key(title: &str) -> Option<String> {
    let normalized: String = title
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    (normalized.len() > 8).then(|| format!("title:{normalized}"))
}

fn publication_notice(title: &str) -> Option<(&'static str, &str)> {
    let (lead, original) = title.split_once(':')?;
    let relation = match lead.trim().to_ascii_lowercase().as_str() {
        "correction" | "correction to" | "author correction" | "erratum" | "erratum to"
        | "corrigendum" => "corrects",
        "retraction" | "retraction of" | "retraction note" => "retracts",
        _ => return None,
    };
    Some((relation, original.trim()))
}

fn title_match_keys(title: &str) -> impl Iterator<Item = String> {
    title_match_key(title)
        .into_iter()
        .chain(publication_notice(title).and_then(|(_, original)| title_match_key(original)))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize, utoipa::ToSchema)]
pub struct DuplicateLink {
    pub source_id: String,
    pub target_id: String,
    pub relation: String,
}

pub fn suggested_duplicate_link(articles: &[Article]) -> Option<DuplicateLink> {
    let [first, second] = articles else {
        return None;
    };
    for (source, target) in [(first, second), (second, first)] {
        let relation = if let Some((relation, original)) = publication_notice(&source.title) {
            (title_match_key(original).is_some()
                && title_match_key(original) == title_match_key(&target.title))
            .then_some(relation)
        } else if source
            .pub_types
            .iter()
            .any(|kind| kind.eq_ignore_ascii_case("preprint"))
            && !target
                .pub_types
                .iter()
                .any(|kind| kind.eq_ignore_ascii_case("preprint"))
        {
            Some("preprint_of")
        } else {
            None
        };
        if let Some(relation) = relation {
            return Some(DuplicateLink {
                source_id: source.id.clone(),
                target_id: target.id.clone(),
                relation: relation.into(),
            });
        }
    }
    None
}

pub(crate) async fn update_duplicate_keys(
    conn: &turso::Connection,
    article: &Article,
) -> Result<()> {
    conn.execute(
        "DELETE FROM duplicateKeys WHERE articleID=?1",
        turso::params![article.id.as_str()],
    )
    .await?;
    for reason in library_identity_keys(article)
        .into_iter()
        .chain(title_match_keys(&article.title))
    {
        conn.execute(
            "INSERT OR IGNORE INTO duplicateKeys(reason,articleID) VALUES(?1,?2)",
            turso::params![reason, article.id.as_str()],
        )
        .await?;
    }
    Ok(())
}

/// Backfill only once for a library written before duplicate keys were indexed.
pub(crate) async fn backfill_duplicate_keys(conn: &turso::Connection) -> Result<()> {
    let mut rows = conn
        .query("SELECT 1 FROM duplicateIndexVersion WHERE version=2", ())
        .await?;
    if rows.next().await?.is_some() {
        return Ok(());
    }
    drop(rows);
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate).await?;
    tx.execute("DELETE FROM duplicateKeys", ()).await?;
    let mut lower_bound = None::<String>;
    loop {
        let mut batch = Vec::new();
        let mut rows = tx
            .query(
                "SELECT id,title FROM articles WHERE (?1 IS NULL OR id>?1) ORDER BY id LIMIT 512",
                turso::params![lower_bound],
            )
            .await?;
        while let Some(row) = rows.next().await? {
            batch.push((row.get::<String>(0)?, row.get::<String>(1)?));
        }
        drop(rows);
        if batch.is_empty() {
            break;
        }
        lower_bound = batch.last().map(|(id, _)| id.clone());
        for (id, title) in batch {
            for reason in title_match_keys(&title) {
                tx.execute(
                    "INSERT OR IGNORE INTO duplicateKeys(reason,articleID) VALUES(?1,?2)",
                    turso::params![reason, id.as_str()],
                )
                .await?;
            }
        }
    }
    let mut rows = tx
        .query("SELECT article_id,kind,value FROM identifiers", ())
        .await?;
    let mut identifiers = Vec::new();
    while let Some(row) = rows.next().await? {
        let kind = row.get::<String>(1)?;
        if let Ok(kind) =
            serde_json::from_value::<bib_types::IdKind>(serde_json::Value::String(kind))
        {
            identifiers.push((
                row.get::<String>(0)?,
                identity_key(&bib_types::Identifier::new(kind, row.get::<String>(2)?)),
            ));
        }
    }
    drop(rows);
    for (id, reason) in identifiers {
        tx.execute(
            "INSERT OR IGNORE INTO duplicateKeys(reason,articleID) VALUES(?1,?2)",
            turso::params![reason, id],
        )
        .await?;
    }
    tx.execute("INSERT INTO duplicateIndexVersion(version) VALUES(2)", ())
        .await?;
    tx.commit().await?;
    Ok(())
}

/// Ordered duplicate reasons and their sorted article IDs.
pub type DuplicateGroups = Vec<(String, Vec<String>)>;

impl BibCore {
    pub(crate) async fn duplicate_groups(&self, dismissed: bool) -> Result<DuplicateGroups> {
        use std::collections::BTreeMap;
        let conn = self.conn();
        let mut groups = BTreeMap::<String, Vec<String>>::new();
        let mut rows = conn
            .query(
                "SELECT d.reason,d.articleID FROM duplicateKeys d
             WHERE d.articleID NOT IN (SELECT articleID FROM articleTrash) AND d.reason IN (
                SELECT reason FROM duplicateKeys
                WHERE articleID NOT IN (SELECT articleID FROM articleTrash)
                GROUP BY reason HAVING COUNT(*)>1
             ) ORDER BY d.reason,d.articleID",
                (),
            )
            .await?;
        while let Some(row) = rows.next().await? {
            groups.entry(row.get(0)?).or_default().push(row.get(1)?);
        }
        drop(rows);
        let mut hidden = HashSet::new();
        let mut rows = conn
            .query("SELECT members FROM duplicateDecisions", ())
            .await?;
        while let Some(row) = rows.next().await? {
            hidden.insert(row.get::<String>(0)?);
        }
        let mut results = Vec::new();
        let mut seen = HashSet::new();
        for (reason, members) in groups {
            if members.len() < 2 {
                continue;
            }
            let key = serde_json::to_string(&members)?;
            if hidden.contains(&key) == dismissed && seen.insert(key) {
                results.push((reason, members));
            }
        }
        Ok(results)
    }

    pub(crate) async fn set_duplicate_decision(
        &self,
        mut ids: Vec<String>,
        dismissed: bool,
    ) -> Result<()> {
        ids.sort();
        ids.dedup();
        if ids.len() < 2 || ids.len() > 10000 {
            return Err(Error::Unknown("Invalid duplicate group".into()));
        }
        if dismissed
            && !self
                .duplicate_groups(false)
                .await?
                .iter()
                .any(|(_, members)| members == &ids)
        {
            return Err(Error::SearchConflict(
                "Duplicate candidates changed. Refresh before continuing.".into(),
            ));
        }
        let conn = self.write_conn();
        let sql = if dismissed {
            "INSERT OR IGNORE INTO duplicateDecisions(members) VALUES(?1)"
        } else {
            "DELETE FROM duplicateDecisions WHERE members=?1"
        };
        conn.execute(sql, turso::params![serde_json::to_string(&ids)?])
            .await?;
        Ok(())
    }
}

impl BibCore {
    pub(crate) async fn link_duplicate_group(&self, link: DuplicateLink) -> Result<()> {
        let mut ids = vec![link.source_id.clone(), link.target_id.clone()];
        ids.sort();
        if !self
            .duplicate_groups(false)
            .await?
            .iter()
            .any(|(_, group)| group == &ids)
        {
            return Err(Error::SearchConflict(
                "Duplicate candidates changed. Refresh before continuing.".into(),
            ));
        }
        let conn = self.write_conn();
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).await?;
        let result = async {
            let mut current = Vec::new();
            for id in &ids {
                current.push(Self::get_article_on(&tx,id).await?.ok_or_else(|| Error::NotFound(id.clone()))?);
            }
            if suggested_duplicate_link(&current).as_ref() != Some(&link) {
                return Err(Error::SearchConflict("The suggested relationship changed.".into()));
            }
            let inverse = match link.relation.as_str() {
                "corrects" => "corrected_by",
                "retracts" => "retracted_by",
                "preprint_of" => "has_preprint",
                _ => return Err(Error::Unknown("Unknown bibliographic relationship".into())),
            };
            for (source,target,relation) in [(link.source_id.as_str(),link.target_id.as_str(),link.relation.as_str()),
                (link.target_id.as_str(),link.source_id.as_str(),inverse)] {
                tx.execute(
                    "INSERT INTO discoveryItemLinks VALUES(?1,?2,?3)
                     ON CONFLICT(articleID,relatedArticleID) DO UPDATE SET relation=excluded.relation",
                    turso::params![source,target,relation],
                ).await?;
            }
            tx.execute("INSERT OR IGNORE INTO duplicateDecisions(members) VALUES(?1)",turso::params![serde_json::to_string(&ids)?]).await?;
            Ok(())
        }.await;
        match result {
            Ok(()) => {
                tx.commit().await?;
                Ok(())
            }
            Err(error) => {
                tx.rollback().await?;
                Err(error)
            }
        }
    }
}

impl BibBase {
    pub async fn link_duplicate_group(&self, link: DuplicateLink) -> Result<()> {
        self.call(|reply| crate::actor::BibCommand::LinkDuplicateGroup { link, reply })
            .await
    }
    /// Decisions apply to an exact member set. A new candidate reopens review.
    pub async fn duplicate_groups(&self, dismissed: bool) -> Result<DuplicateGroups> {
        self.call(|reply| crate::actor::BibCommand::DuplicateGroups { dismissed, reply })
            .await
    }
    pub async fn set_duplicate_decision(&self, ids: Vec<String>, dismissed: bool) -> Result<()> {
        self.call(|reply| crate::actor::BibCommand::SetDuplicateDecision {
            ids,
            dismissed,
            reply,
        })
        .await
    }
}

pub(crate) async fn active_redirects(conn: &turso::Connection) -> Result<HashMap<String, String>> {
    let mut rows=conn.query("SELECT oldID,targetID FROM articleRedirects JOIN articles ON articles.id=targetID WHERE targetID NOT IN (SELECT articleID FROM articleTrash)",()).await?;
    let mut result = HashMap::new();
    while let Some(row) = rows.next().await? {
        result.insert(row.get(0)?, row.get(1)?);
    }
    Ok(result)
}

impl BibBase {
    /// Retired IDs that may be reused as links during import preview.
    pub async fn active_redirects(&self) -> Result<HashMap<String, String>> {
        self.call(|reply| crate::actor::BibCommand::ArticleRedirects { reply })
            .await
    }
}

impl BibCore {
    pub(crate) async fn citation_aliases(&self, id: &str) -> Result<Vec<String>> {
        let conn = self.conn();
        let mut rows=conn.query(
            "SELECT oldKey FROM articleRedirects WHERE targetID=?1 AND oldKey IS NOT NULL ORDER BY oldKey",
            turso::params![id],
        ).await?;
        let mut aliases = Vec::new();
        while let Some(row) = rows.next().await? {
            aliases.push(row.get(0)?);
        }
        Ok(aliases)
    }
}

impl BibBase {
    pub async fn citation_aliases(&self, id: &str) -> Result<Vec<String>> {
        self.call(|reply| crate::actor::BibCommand::CitationAliases {
            id: id.to_owned(),
            reply,
        })
        .await
    }
}

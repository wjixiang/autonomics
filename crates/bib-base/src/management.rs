//! Library inventory and guarded changes. File I/O runs outside the DB actor.
use crate::{BibBase, Error, Result, actor::BibCommand, bib_base::BibCore};
use serde_json::{Value, json};
use turso::{
    params,
    transaction::{Transaction, TransactionBehavior},
};

#[derive(Debug)]
pub enum Action {
    Replica(Box<crate::replica::Call>),
    ResearchNotes,
    SaveResearchNote {
        id: String,
        revision: i64,
        body: Value,
    },
    Inventory,
    References,
    Rename {
        id: String,
        key: String,
        title: String,
    },
    Membership {
        id: String,
        collection: String,
        expected: Option<String>,
        value: Option<Value>,
    },
}

impl BibBase {
    pub async fn manage(&self, action: Action) -> Result<Value> {
        self.call(|reply| BibCommand::Manage { action, reply })
            .await
    }
}

impl BibCore {
    pub(crate) async fn manage(&self, action: Action) -> Result<Value> {
        let conn = self.write_conn();
        if let Action::Replica(call) = action {
            return crate::replica::execute(&conn, *call).await;
        }
        if matches!(action, Action::ResearchNotes) {
            let mut rows = conn
                .query(
                    "SELECT id,revision,body FROM researchNotes ORDER BY rowid DESC",
                    (),
                )
                .await?;
            let mut notes = Vec::new();
            while let Some(row) = rows.next().await? {
                let mut note: Value = serde_json::from_str(&row.get::<String>(2)?)?;
                note["id"] = json!(row.get::<String>(0)?);
                note["revision"] = json!(row.get::<i64>(1)?);
                notes.push(note);
            }
            return Ok(json!({"notes":notes}));
        }
        if let Action::SaveResearchNote { id, revision, body } = action {
            let data = serde_json::to_string(&body)?;
            let changed = if revision == 0 {
                conn.execute("INSERT INTO researchNotes(id,revision,body) VALUES(?1,1,?2) ON CONFLICT(id) DO NOTHING",params![id,data]).await?
            } else {
                conn.execute("UPDATE researchNotes SET body=?1,revision=revision+1 WHERE id=?2 AND revision=?3",params![data,id,revision]).await?
            };
            if changed != 1 {
                return Err(Error::MetadataConflict(
                    "Note changed. Reload before editing.".into(),
                ));
            }
            return Ok(json!({"revision":revision+1}));
        }
        if matches!(action, Action::References) {
            let mut rows=conn.query("SELECT vfsPath FROM itemAttachments WHERE vfsPath IS NOT NULL UNION SELECT file_path FROM fulltexts UNION SELECT vfsExtractedPath FROM fulltextItems WHERE vfsExtractedPath IS NOT NULL",()).await?;
            let mut paths = vec![];
            while let Some(r) = rows.next().await? {
                paths.push(r.get::<String>(0)?);
            }
            return Ok(json!(paths));
        }
        if matches!(action, Action::Inventory) {
            let mut rows=conn.query("SELECT m.article_id,i.key,coalesce(a.title,''),coalesce(a.originalFilename,''),coalesce(a.storageHash,''),coalesce(a.vfsPath,''),coalesce(f.extractionStatus,''),coalesce(length(f.textContent),0),a.itemID=m.attachmentItemID,coalesce(a.fileSize,0),i.dateAdded
             FROM itemAttachments a JOIN items i USING(itemID) LEFT JOIN articleItems m ON m.itemID=a.parentItemID LEFT JOIN fulltextItems f ON f.itemID=a.itemID ORDER BY a.itemID",()).await?;
            let mut files = vec![];
            while let Some(r) = rows.next().await? {
                files.push(json!({"id":r.get::<Option<String>>(0)?,"key":r.get::<String>(1)?,"title":r.get::<String>(2)?,"original":r.get::<String>(3)?,"hash":r.get::<String>(4)?,"path":r.get::<String>(5)?,"status":r.get::<String>(6)?,"chars":r.get::<i64>(7)?,"preferred":r.get::<Option<i64>>(8)?==Some(1),"size":r.get::<i64>(9)?,"added":r.get::<String>(10)?}));
            }
            let mut rows=conn.query("SELECT file_path FROM fulltexts UNION SELECT vfsExtractedPath FROM fulltextItems WHERE vfsExtractedPath IS NOT NULL",()).await?;
            let mut reserved = vec![];
            while let Some(r) = rows.next().await? {
                reserved.push(r.get::<String>(0)?);
            }
            let mut rows = conn.query("SELECT articleID FROM searchOutbox", ()).await?;
            let mut pending = vec![];
            while let Some(r) = rows.next().await? {
                pending.push(r.get::<String>(0)?);
            }
            // Avoid sending whole articles, abstracts and raw migration payloads to the tag panel.
            let mut tags = vec![];
            let mut rows=conn.query("SELECT a.id,a.keywords,coalesce(a.source,''),e.data FROM articles a LEFT JOIN articleExtraFields e ON e.articleID=a.id WHERE a.keywords IS NOT NULL AND a.keywords<>'[]' AND a.id NOT IN (SELECT articleID FROM articleTrash)",()).await?;
            while let Some(r) = rows.next().await? {
                let keywords =
                    serde_json::from_str::<Vec<String>>(&r.get::<String>(1)?).unwrap_or_default();
                let mut extra = r
                    .get::<Option<String>>(3)?
                    .and_then(|s| {
                        serde_json::from_str::<std::collections::BTreeMap<String, String>>(&s).ok()
                    })
                    .unwrap_or_default();
                extra.retain(|key, _| key == "tags.manual" || key == "zotero.raw");
                if let Some(raw) = extra.get_mut("zotero.raw") {
                    *raw = "1".into();
                }
                tags.push(json!({"id":r.get::<String>(0)?,"keywords":keywords,"source":r.get::<String>(2)?,"extra_fields":extra}));
            }
            return Ok(json!({"files":files,"reserved":reserved,"pending":pending,"tags":tags}));
        }
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).await?;
        let result=async {match action{
            Action::Rename{id,key,title}=>{
                let mut rows=tx.query("SELECT a.itemID FROM itemAttachments a JOIN items i USING(itemID) JOIN libraries l USING(libraryID) JOIN articleItems m ON m.itemID=a.parentItemID WHERE m.article_id=?1 AND i.key=?2 AND l.editable=1 AND l.archived=0 AND m.article_id NOT IN (SELECT articleID FROM articleTrash)",params![id,key]).await?;
                let item=rows.next().await?.ok_or_else(||Error::NotFound("attachment".into()))?.get::<i64>(0)?;
                drop(rows);
                let value=crate::zotero_model::item_data_value_id(&tx,&title).await?;
                tx.execute("UPDATE itemAttachments SET title=?1 WHERE itemID=?2",params![title,item]).await?;
                tx.execute("INSERT INTO itemData(itemID,fieldID,valueID) VALUES(?1,1,?2) ON CONFLICT(itemID,fieldID) DO UPDATE SET valueID=excluded.valueID",params![item,value]).await?;
                tx.execute("UPDATE items SET synced=0,clientVersion=clientVersion+1,dateModified=?1,clientDateModified=?1 WHERE itemID=?2",params![chrono::Utc::now().to_rfc3339(),item]).await?;
                Ok(json!({"updated":true}))
            }
            Action::Membership{id,collection,expected,value}=>crate::collections::guard_membership(&tx,&id,&collection,expected,value).await,
            Action::Replica(_) | Action::ResearchNotes | Action::SaveResearchNote{..} | Action::Inventory | Action::References=>unreachable!(),
        }}.await;
        match result {
            Ok(v) => {
                tx.commit().await?;
                Ok(v)
            }
            Err(e) => {
                let _ = tx.rollback().await;
                Err(e)
            }
        }
    }
}

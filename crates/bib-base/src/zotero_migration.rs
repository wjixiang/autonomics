//! Durable migration progress, keyed by the source library in this database.
use crate::{BibBase, Error, Result, actor::BibCommand, bib_base::BibCore};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use turso::{
    params,
    transaction::{Transaction, TransactionBehavior},
};

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS zoteroMigrationJobs(
    sourceLibrary TEXT PRIMARY KEY,
    sourceHash TEXT NOT NULL,
    generation INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    state TEXT NOT NULL,
    updatedAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS zoteroMigrationCheckpoints(
    sourceLibrary TEXT NOT NULL REFERENCES zoteroMigrationJobs(sourceLibrary),
    generation INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY(sourceLibrary,generation,sequence)
);
CREATE TABLE IF NOT EXISTS zoteroSourceChunks(
    sourceLibrary TEXT NOT NULL REFERENCES zoteroMigrationJobs(sourceLibrary),
    sourceHash TEXT NOT NULL,
    chunkIndex INTEGER NOT NULL,
    contents TEXT NOT NULL,
    PRIMARY KEY(sourceLibrary,sourceHash,chunkIndex)
);
CREATE TABLE IF NOT EXISTS zoteroSourceArchives(
    sourceLibrary TEXT NOT NULL REFERENCES zoteroMigrationJobs(sourceLibrary),
    sourceHash TEXT NOT NULL,
    chunkCount INTEGER NOT NULL,
    PRIMARY KEY(sourceLibrary,sourceHash)
);
";

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct MigrationPosition {
    pub generation: i64,
    pub sequence: i64,
}

pub enum MigrationUpdate {
    Start,
    Checkpoint {
        generation: i64,
        sequence: i64,
        state: String,
        payload: Value,
    },
}

impl BibBase {
    pub async fn update_zotero_migration(
        &self,
        library: String,
        hash: String,
        update: MigrationUpdate,
    ) -> Result<MigrationPosition> {
        self.call(|reply| BibCommand::UpdateZoteroMigration {
            library,
            hash,
            update,
            reply,
        })
        .await
    }
}

impl BibCore {
    pub(crate) async fn update_zotero_migration(
        &self,
        library: String,
        hash: String,
        update: MigrationUpdate,
    ) -> Result<MigrationPosition> {
        let conn = self.write_conn();
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).await?;
        let result = async {
            let position = match update {
            MigrationUpdate::Start => {
                let mut rows = tx.query(
                    "SELECT sourceHash,generation,state FROM zoteroMigrationJobs WHERE sourceLibrary=?1",
                    params![library.as_str()],
                ).await?;
                let existing = rows.next().await?;
                drop(rows);
                let generation = if let Some(row) = existing {
                    let previous_hash = row.get::<String>(0)?;
                    let state = row.get::<String>(2)?;
                    if previous_hash != hash && !matches!(state.as_str(), "complete" | "rolled_back") {
                        return Err(Error::MetadataConflict(
                            "The input changed during an unfinished Zotero migration. Select the original export.".into(),
                        ));
                    }
                    row.get::<i64>(1)?
                        .checked_add(1)
                        .ok_or_else(|| Error::Unknown("Migration generation exhausted".into()))?
                } else {
                    1
                };
                tx.execute(
                    "INSERT INTO zoteroMigrationJobs(sourceLibrary,sourceHash,generation,sequence,state)
                     VALUES (?1,?2,?3,0,'running') ON CONFLICT(sourceLibrary) DO UPDATE SET
                     sourceHash=excluded.sourceHash,generation=excluded.generation,sequence=0,state='running',updatedAt=CURRENT_TIMESTAMP",
                    params![library.as_str(),hash,generation],
                ).await?;
                MigrationPosition {
                    generation,
                    sequence: 0,
                }
            }
            MigrationUpdate::Checkpoint {
                generation,
                sequence,
                state,
                payload,
            } => {
                let next = sequence
                    .checked_add(1)
                    .ok_or_else(|| Error::Unknown("Migration sequence exhausted".into()))?;
                let count = tx.execute(
                    "UPDATE zoteroMigrationJobs SET sequence=?5,state=?6,updatedAt=CURRENT_TIMESTAMP
                     WHERE sourceLibrary=?1 AND sourceHash=?2 AND generation=?3 AND sequence=?4 AND state='running'",
                    params![library.as_str(),hash,generation,sequence,next,state],
                ).await?;
                if count != 1 {
                    return Err(Error::MetadataConflict(
                        "Migration changed in another window. Restart preview to reconcile existing objects.".into(),
                    ));
                }
                tx.execute(
                    "INSERT INTO zoteroMigrationCheckpoints(sourceLibrary,generation,sequence,payload) VALUES (?1,?2,?3,?4)",
                    params![library,generation,next,payload.to_string()],
                ).await?;
                MigrationPosition {
                    generation,
                    sequence: next,
                }
            }
            };
            Ok(position)
        }
        .await;
        match result {
            Ok(position) => {
                tx.commit().await?;
                Ok(position)
            }
            Err(error) => {
                tx.rollback().await?;
                Err(error)
            }
        }
    }
}

#[derive(Debug, Serialize)]
pub struct MigrationJournal {
    pub source_hash: String,
    pub generation: i64,
    pub sequence: i64,
    pub state: String,
    pub checkpoints: Vec<Value>,
    pub next_after: Option<i64>,
}

impl BibBase {
    pub async fn zotero_migration_journal(
        &self,
        library: &str,
        after: i64,
    ) -> Result<Option<MigrationJournal>> {
        self.call(|reply| BibCommand::ZoteroMigrationJournal {
            library: library.to_owned(),
            after,
            reply,
        })
        .await
    }
}

impl BibCore {
    pub(crate) async fn zotero_migration_journal(
        &self,
        library: &str,
        after: i64,
    ) -> Result<Option<MigrationJournal>> {
        let conn = self.conn();
        let mut rows=conn.query("SELECT sourceHash,generation,sequence,state FROM zoteroMigrationJobs WHERE sourceLibrary=?1",params![library]).await?;
        let Some(row) = rows.next().await? else {
            return Ok(None);
        };
        drop(rows);
        let generation = row.get::<i64>(1)?;
        let sequence = row.get::<i64>(2)?;
        let mut result = MigrationJournal {
            source_hash: row.get(0)?,
            generation,
            sequence,
            state: row.get(3)?,
            checkpoints: Vec::new(),
            next_after: None,
        };
        let mut rows=conn.query("SELECT sequence,payload FROM zoteroMigrationCheckpoints
                                WHERE sourceLibrary=?1 AND generation=?2 AND sequence>?3 ORDER BY sequence LIMIT 4",
                                params![library,generation,after]).await?;
        while let Some(row) = rows.next().await? {
            let current = row.get::<i64>(0)?;
            result
                .checkpoints
                .push(serde_json::from_str(&row.get::<String>(1)?)?);
            result.next_after = (current < sequence).then_some(current);
        }
        Ok(Some(result))
    }
}

#[derive(Debug, Serialize)]
pub struct SourceChunk {
    pub contents: String,
    pub next: Option<i64>,
}

pub enum SourceWrite {
    Chunk { index: i64, contents: String },
    Seal { count: i64 },
}

impl BibBase {
    pub async fn zotero_source_chunk(
        &self,
        library: &str,
        hash: &str,
        index: i64,
    ) -> Result<Option<SourceChunk>> {
        self.call(|reply| BibCommand::ZoteroSourceChunk {
            library: library.to_owned(),
            hash: hash.to_owned(),
            index,
            reply,
        })
        .await
    }

    pub async fn write_zotero_source(
        &self,
        library: String,
        hash: String,
        generation: i64,
        write: SourceWrite,
    ) -> Result<()> {
        self.call(|reply| BibCommand::WriteZoteroSource {
            library,
            hash,
            generation,
            write,
            reply,
        })
        .await
    }
}

impl BibCore {
    pub(crate) async fn zotero_source_chunk(
        &self,
        library: &str,
        hash: &str,
        index: i64,
    ) -> Result<Option<SourceChunk>> {
        let mut rows = self.conn().query(
            "SELECT c.contents,a.chunkCount FROM zoteroSourceArchives a JOIN zoteroSourceChunks c USING(sourceLibrary,sourceHash)
             WHERE a.sourceLibrary=?1 AND a.sourceHash=?2 AND c.chunkIndex=?3",
            params![library,hash,index],
        ).await?;
        let Some(row) = rows.next().await? else {
            return Ok(None);
        };
        let next = index + 1;
        Ok(Some(SourceChunk {
            contents: row.get(0)?,
            next: (next < row.get::<i64>(1)?).then_some(next),
        }))
    }

    pub(crate) async fn write_zotero_source(
        &self,
        library: String,
        hash: String,
        generation: i64,
        write: SourceWrite,
    ) -> Result<()> {
        let conn = self.write_conn();
        let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate).await?;
        let result = async {
            let mut running = tx.query(
                "SELECT 1 FROM zoteroMigrationJobs WHERE sourceLibrary=?1 AND sourceHash=?2 AND generation=?3 AND state='running'",
                params![library.as_str(),hash.as_str(),generation],
            ).await?;
            if running.next().await?.is_none() {
                return Err(Error::MetadataConflict("Migration generation is no longer active.".into()));
            }
            drop(running);
            let mut sealed = tx.query(
                "SELECT chunkCount FROM zoteroSourceArchives WHERE sourceLibrary=?1 AND sourceHash=?2",
                params![library.as_str(),hash.as_str()],
            ).await?;
            let count = sealed.next().await?.map(|r| r.get::<i64>(0)).transpose()?;
            drop(sealed);
            match write {
                SourceWrite::Chunk { index, contents } => {
                    let mut rows = tx.query(
                        "SELECT contents FROM zoteroSourceChunks WHERE sourceLibrary=?1 AND sourceHash=?2 AND chunkIndex=?3",
                        params![library.as_str(),hash.as_str(),index],
                    ).await?;
                    let previous = rows.next().await?.map(|r| r.get::<String>(0)).transpose()?;
                    drop(rows);
                    if previous.as_deref() != Some(contents.as_str()) {
                        if previous.is_some() || count.is_some() {
                            return Err(Error::MetadataConflict("Archived source chunk has different contents.".into()));
                        }
                        tx.execute(
                            "INSERT INTO zoteroSourceChunks VALUES (?1,?2,?3,?4)",
                            params![library.as_str(),hash.as_str(),index,contents],
                        ).await?;
                    }
                }
                SourceWrite::Seal { count: expected } => {
                    if count == Some(expected) {
                        return Ok(());
                    }
                    if count.is_some() {
                        return Err(Error::MetadataConflict("Archived source has a different chunk count.".into()));
                    }
                    let mut rows = tx.query(
                        "SELECT chunkIndex,contents FROM zoteroSourceChunks WHERE sourceLibrary=?1 AND sourceHash=?2 ORDER BY chunkIndex",
                        params![library.as_str(),hash.as_str()],
                    ).await?;
                    let mut digest = Sha256::new();
                    let mut seen = 0;
                    let mut length = 0;
                    while let Some(row) = rows.next().await? {
                        if row.get::<i64>(0)? != seen {
                            return Err(Error::MetadataConflict("Source archive is missing chunks.".into()));
                        }
                        let data = row.get::<String>(1)?;
                        length += data.len();
                        if length > 512 * 1024 * 1024 {
                            return Err(Error::MetadataConflict("Source archive exceeds 512 MiB.".into()));
                        }
                        digest.update(data.as_bytes());
                        seen += 1;
                    }
                    drop(rows);
                    if seen != expected || format!("{:x}", digest.finalize()) != hash {
                        return Err(Error::MetadataConflict("Source archive is incomplete or its digest differs.".into()));
                    }
                    tx.execute("INSERT INTO zoteroSourceArchives VALUES (?1,?2,?3)",params![library.as_str(),hash.as_str(),expected]).await?;
                }
            }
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

#[derive(Debug, Serialize)]
pub struct ResolvedSourceReference {
    pub kind: String,
    pub id: String,
}

impl BibBase {
    pub async fn resolve_zotero_reference(
        &self,
        library: &str,
        key: &str,
    ) -> Result<Option<ResolvedSourceReference>> {
        self.call(|reply| BibCommand::ResolveZoteroReference {
            library: library.to_owned(),
            key: key.to_owned(),
            reply,
        })
        .await
    }
}

impl BibCore {
    pub(crate) async fn resolve_zotero_reference(
        &self,
        library: &str,
        key: &str,
    ) -> Result<Option<ResolvedSourceReference>> {
        let conn = self.conn();
        let mut rows = conn.query(
            r#"SELECT 'note',i.key FROM zoteroNoteSources s JOIN items i ON i.itemID=s.itemID JOIN itemNotes n ON n.itemID=i.itemID
             LEFT JOIN articleItems a ON a.itemID=n.parentItemID
             WHERE s.sourceLibrary=?1 AND s.sourceKey=?2
                 AND (a.article_id IS NULL OR a.article_id NOT IN (SELECT articleID FROM articleTrash))
             UNION
             SELECT 'article',a.id FROM articleExtraFields e JOIN articles a ON a.id=e.articleID
             WHERE json_extract(e.data,'$."zotero.library"')=?1 AND json_extract(e.data,'$."zotero.key"')=?2
                 AND a.id NOT IN (SELECT articleID FROM articleTrash)
             UNION
             SELECT 'article',a.id
             FROM zoteroMigrationJobs j JOIN zoteroMigrationCheckpoints c USING(sourceLibrary,generation)
             JOIN json_each(c.payload,'$.mappings') m
             JOIN articles a ON a.id=json_extract(m.value,'$.target')
             WHERE j.sourceLibrary=?1 AND json_extract(m.value,'$.type')='article'
                 AND json_extract(m.value,'$.key')=?2 AND json_extract(m.value,'$.status') IN ('created','reused')
                 AND a.id NOT IN (SELECT articleID FROM articleTrash)
             LIMIT 2"#,
            params![library,key],
        ).await?;
        let Some(row) = rows.next().await? else {
            return Ok(None);
        };
        let resolved = ResolvedSourceReference {
            kind: row.get(0)?,
            id: row.get(1)?,
        };
        if rows.next().await?.is_some() {
            return Err(Error::MetadataConflict(
                "More than one imported object matches this source reference.".into(),
            ));
        }
        Ok(Some(resolved))
    }
}

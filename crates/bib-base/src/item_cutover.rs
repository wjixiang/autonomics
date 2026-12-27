//! Mapped fields have one writer. Header IDs and ordering keys remain the FK
//! and sort surface, and preferred-file locators retain upload provenance.
//! Physical legacy columns stay intact for old undo images.
use crate::{Error, Result};
use turso::Connection;

const FIELDS: &[(&str, i64)] = &[
    ("abstract", 2),
    ("journal", 4),
    ("volume", 5),
    ("issue", 6),
    ("pages", 7),
    ("issn", 8),
    ("essn", 9),
    ("language", 10),
];

// Keep predicates at the article scan. Turso may reject a shared view as
// circular when two connections prepare reads during a large import.
fn value(id: i64) -> String {
    format!(
        "(SELECT v.value FROM itemData d JOIN itemDataValues v ON v.valueID=d.valueID
             WHERE d.itemID=m.itemID AND d.fieldID={id})"
    )
}

pub(crate) fn articles(predicate: &str) -> String {
    static BASE: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        let fields = FIELDS
            .iter()
            .map(|(name, id)| {
                format!(
                    "CASE WHEN m.itemID IS NULL THEN a.{name} ELSE {} END",
                    value(*id)
                )
            })
            .collect::<Vec<_>>();
        format!("SELECT a.id,a.title,{},a.year,a.month,{},a.pub_types,a.keywords,a.source,
          COALESCE((SELECT data FROM articleExtraFields e WHERE e.articleID=a.id),'{{}}'),COALESCE(a.citekey,''),
          a.created_at,a.updated_at FROM articles a LEFT JOIN articleItems m ON m.article_id=a.id WHERE ",fields[0],fields[1..].join(","))
    });
    format!("{}{predicate}", BASE.as_str())
}

pub(crate) const FULLTEXT:&str="(SELECT l.article_id,l.file_path,l.file_format,l.source,l.file_hash,l.file_size,l.uploaded_at,
         f.textContent AS text_content,f.extractionStatus AS extract_status,
         f.extractedTextFormat AS text_format,f.extractedBy AS extracted_by,f.extractError AS extract_error
         FROM fulltexts l JOIN articleItems m ON m.article_id=l.article_id
         JOIN fulltextItems f ON f.itemID=m.attachmentItemID)";

// Compare before activating the new reads. Never turn a disagreement into
// an implicit last-writer-wins update. The marker is local to this database.
pub(crate) async fn verify(conn: &Connection) -> Result<()> {
    let mut done = conn
        .query("SELECT 1 FROM bib_meta WHERE key='item_read_v1'", ())
        .await?;
    if done.next().await?.is_some() {
        return Ok(());
    }
    drop(done);
    let differences = FIELDS
        .iter()
        .map(|(name, id)| format!("a.{name} IS NOT {}", value(*id)))
        .collect::<Vec<_>>()
        .join(" OR ");
    for (kind,sql) in [
        ("metadata",format!("SELECT a.id FROM articles a LEFT JOIN articleItems m ON m.article_id=a.id WHERE m.itemID IS NULL OR {differences} LIMIT 1")),
        ("fulltext", format!("SELECT a.article_id FROM fulltexts a LEFT JOIN {FULLTEXT} r ON r.article_id=a.article_id
          WHERE r.article_id IS NULL OR a.text_content IS NOT r.text_content OR a.extract_status IS NOT r.extract_status
          OR a.text_format IS NOT r.text_format OR a.extracted_by IS NOT r.extracted_by OR a.extract_error IS NOT r.extract_error LIMIT 1")),
    ] {
        let mut rows=conn.query(sql,()).await?;
        if let Some(row)=rows.next().await? {
            return Err(Error::MetadataConflict(format!("Legacy {kind} differs for {}. Cutover stopped. Both copies retained.",row.get::<String>(0)?)));
        }
    }
    conn.execute(
        "INSERT OR IGNORE INTO bib_meta(key,value) VALUES('item_read_v1','1')",
        (),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bib_base::BibCore;

    #[tokio::test]
    async fn legacy_read_compare_then_edit_without_legacy_field_writes() {
        let core = BibCore::open(":memory:").await.unwrap();
        let conn = core.write_conn();
        conn.execute_batch("DELETE FROM bib_meta WHERE key='item_read_v1';
          INSERT INTO articles(id,title,abstract,journal,volume,issue,pages,issn,essn,language)
          VALUES('a','译著','旧摘要','期刊','3','7','10-15','ISSN','ESSN','zh');
          INSERT INTO fulltexts(article_id,file_path,file_format,source,text_content,extract_status,text_format)
          VALUES('a','synthetic.txt','txt','user_upload','old','done','plain');").await.unwrap();
        core.migrate().await.unwrap();
        let mut article = core.get_article("a").await.unwrap().unwrap();
        assert_eq!(article.abstract_text.as_deref(), Some("旧摘要"));
        assert_eq!(article.pages.as_deref(), Some("10-15"));
        article.abstract_text = Some("corrected".into());
        article.journal = None;
        core.upsert_article(&article).await.unwrap();
        core.record_extraction_success("a", "new", bib_types::TextFormat::Plain, "test")
            .await
            .unwrap();
        core.migrate().await.unwrap();
        assert_eq!(core.get_article("a").await.unwrap().unwrap().journal, None);
        assert_eq!(
            core.get_article("a")
                .await
                .unwrap()
                .unwrap()
                .abstract_text
                .as_deref(),
            Some("corrected")
        );
        assert_eq!(
            core.get_fulltext("a")
                .await
                .unwrap()
                .unwrap()
                .text_content
                .as_deref(),
            Some("new")
        );
        let mut rows=conn.query("SELECT abstract,text_content FROM articles JOIN fulltexts ON article_id=id WHERE id='a'",()).await.unwrap();
        let old = rows.next().await.unwrap().unwrap();
        assert_eq!(old.get::<String>(0).unwrap(), "旧摘要");
        assert_eq!(old.get::<String>(1).unwrap(), "old");
        drop(rows);
        conn.execute("DELETE FROM bib_meta WHERE key='item_read_v1'", ())
            .await
            .unwrap();
        assert!(matches!(
            verify(&conn).await,
            Err(Error::MetadataConflict(_))
        ));
        conn.execute("UPDATE articles SET abstract='corrected',journal=NULL", ())
            .await
            .unwrap();
        assert!(
            verify(&conn)
                .await
                .unwrap_err()
                .to_string()
                .contains("fulltext")
        );
    }

    #[tokio::test]
    async fn refresh_cannot_override_a_checked_edit() {
        let core = BibCore::open(":memory:").await.unwrap();
        let mut article = bib_types::Article::new("a", "original");
        article
            .extra_fields
            .insert("zotero.raw".into(), "{}".into());
        core.upsert_article(&article).await.unwrap();
        let mut edit = article.clone();
        edit.title = "revised".into();
        core.update_article_checked(edit, None).await.unwrap();
        assert!(matches!(
            core.upsert_article(&article).await,
            Err(Error::MetadataConflict(_))
        ));
        assert_eq!(
            core.get_article("a").await.unwrap().unwrap().title,
            "revised"
        );
    }
}

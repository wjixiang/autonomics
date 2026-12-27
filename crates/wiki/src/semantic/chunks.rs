use super::*;
use std::collections::BTreeMap;
pub(super) struct Document {
    pub cell: String,
    pub pos: i64,
    pub title: String,
    pub body: String,
}
pub(super) struct Chunk {
    pub cell: String,
    pub pos: i64,
    pub start: i64,
    pub end: i64,
    pub source: String,
    pub key: String,
}
#[derive(Default)]
pub(super) struct Batch {
    pub chunks: Vec<Chunk>,
    pub inputs: BTreeMap<String, String>,
}
pub(super) async fn documents(c: &Connection, entry: &str, slot: &Slot) -> Result<Vec<Document>> {
    let mut rows = c
        .query(
            "SELECT title,alias,
         CASE WHEN NOT EXISTS(SELECT 1 FROM wiki_entry_cells p WHERE p.entry_id=?1)
         THEN content ELSE NULL END FROM entries WHERE id=?1 AND deleted_at IS NULL",
            params![entry],
        )
        .await?;
    let Some(row) = rows.next().await? else {
        return Ok(vec![]);
    };
    let title: String = row.get(0)?;
    let aliases: Vec<String> = serde_json::from_str(&row.get::<String>(1)?)?;
    let mut docs = vec![Document {
        cell: String::new(),
        title: String::new(),
        pos: -1,
        body: std::iter::once(title.clone())
            .chain(aliases)
            .collect::<Vec<_>>()
            .join("\n"),
    }];
    // Old entries may expose only the virtual Markdown body. Never index
    // the projection when real cells exist.
    if slot.selection.include_md
        && let Some(body) = row.get::<Option<String>>(2)?
    {
        docs.push(Document {
            cell: "@body".into(),
            pos: 0,
            title: title.clone(),
            body,
        });
    }
    drop(rows);
    let mut rows = c
        .query(
            "SELECT p.id,p.position,r.title,r.content FROM wiki_entry_cells p
        JOIN wiki_cell_records r ON r.id=p.id WHERE p.entry_id=?1 AND p.stored=0 AND
        ((r.kind='md' AND ?2=1) OR (r.kind='note' AND ?3=1)) ORDER BY p.position,p.id",
            params![
                entry,
                i64::from(slot.selection.include_md),
                i64::from(slot.selection.include_notes)
            ],
        )
        .await?;
    while let Some(row) = rows.next().await? {
        let name: String = row.get(2)?;
        docs.push(Document {
            cell: row.get(0)?,
            pos: row.get(1)?,
            title: if name.is_empty() {
                title.clone()
            } else {
                format!("{title}\n{name}")
            },
            body: row.get(3)?,
        });
    }
    Ok(docs)
}
fn tokens(p: &dyn TextEmbedder, s: &str) -> Result<usize> {
    p.input_tokens(s).map_err(unavailable)
}
fn window(p: &dyn TextEmbedder, s: &str, budget: usize, reverse: bool) -> Result<usize> {
    if s.len() <= 8192 && tokens(p, s)? <= budget {
        return Ok(s.len());
    }
    let mut lo = 0;
    let mut hi = s.len().min(8192);
    while lo < hi {
        let n = lo + (hi - lo).div_ceil(2);
        let sample = if reverse {
            &s[s.ceil_char_boundary(s.len() - n)..]
        } else {
            &s[..s.floor_char_boundary(n)]
        };
        if tokens(p, sample)? <= budget {
            lo = n;
        } else {
            hi = n - 1;
        }
    }
    Ok(if reverse {
        s.len() - s.ceil_char_boundary(s.len() - lo)
    } else {
        s.floor_char_boundary(lo)
    })
}
pub(super) fn split(docs: Vec<Document>, p: &dyn TextEmbedder) -> Result<Batch> {
    let mut out = Batch::default();
    for d in docs {
        if d.body.trim().is_empty() {
            continue;
        }
        let source = hash(&d.body);
        let mut start = 0;
        let heading = &d.title[..window(p, &d.title, 112, false)?];
        let prefix = if heading.is_empty() {
            String::new()
        } else {
            format!("{heading}\n")
        };
        while start < d.body.len() {
            if out.chunks.len() >= 4096 {
                return Err(unavailable("budget_exceeded"));
            }
            let tail = &d.body[start..];
            let mut len = window(p, tail, 384, false)?;
            if len == 0 {
                return Err(unavailable("tokenizer_failed"));
            }
            if len < tail.len() {
                let range = &tail[..len];
                for sep in ["\n#", "\n\n", "\n", "。", ". ", "！", "？", "; "] {
                    if let Some(i) = range.rfind(sep).filter(|i| *i >= len / 2) {
                        len = i + if sep == "\n#" { 1 } else { sep.len() };
                        break;
                    }
                }
            }
            let text = format!("{prefix}{}", &tail[..len]);
            if tokens(p, &text)? > 512 {
                return Err(unavailable("budget_exceeded"));
            }
            if !tail[..len].trim().is_empty() {
                let key = hash(&text);
                out.inputs.entry(key.clone()).or_insert(text);
                out.chunks.push(Chunk {
                    cell: d.cell.clone(),
                    pos: d.pos,
                    start: start as i64,
                    end: (start + len) as i64,
                    source: source.clone(),
                    key,
                });
            }
            if len == tail.len() {
                break;
            }
            let overlap = window(p, &tail[..len], 48, true)?;
            start += if overlap < len / 2 {
                len - overlap
            } else {
                len
            };
        }
    }
    Ok(out)
}
pub(super) fn normalize(mut v: Vec<f32>) -> Result<Vec<f32>> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if v.len() != 1024 || !norm.is_finite() || norm <= 0. {
        return Err(unavailable("invalid_vector"));
    }
    for x in &mut v {
        *x /= norm;
    }
    Ok(v)
}
pub(super) fn decode(bytes: &[u8], checksum: &str) -> Result<Vec<f32>> {
    if bytes.len() != 4096 || hash(bytes) != checksum {
        return Err(unavailable("corrupt_vector"));
    }
    normalize(
        bytes
            .chunks_exact(4)
            .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
            .collect(),
    )
}

//! Managed profiles split after the canonical read transaction has closed.
//! Offsets always refer to the original body, never the model prefix.
use super::*;

pub(super) struct Document {
    pub doc_id: String,
    pub article_id: String,
    pub anchor: String,
    pub kind: String,
    pub title: String,
    pub body: String,
}

fn fits(provider: &dyn TextEmbedder, text: &str, budget: usize) -> Result<bool> {
    Ok(provider
        .input_tokens(text)
        .map_err(|_| invalid("managed tokenizer failed"))?
        <= budget)
}

// Bound the work per tokenization even for multi-megabyte extracted text.
// Every accepted slice is checked with the actual tokenizer including EOT.
fn prefix(provider: &dyn TextEmbedder, title: &str, body: &str, budget: usize) -> Result<usize> {
    let mut high = body.floor_char_boundary(body.len().min(8192));
    if fits(provider, &format!("{title}{}", &body[..high]), budget)? {
        return Ok(high);
    }
    let mut low = 0;
    while low < high {
        let mid = body.ceil_char_boundary(low + (high - low).div_ceil(2));
        if fits(provider, &format!("{title}{}", &body[..mid]), budget)? {
            low = mid;
        } else {
            high = body.floor_char_boundary(mid - 1);
        }
    }
    Ok(low)
}

pub(super) fn split(
    docs: Vec<Document>,
    provider: &dyn TextEmbedder,
    budget: usize,
    max: usize,
) -> Result<Vec<InputChunk>> {
    let mut chunks = Vec::new();
    for Document {
        doc_id,
        article_id,
        anchor,
        kind,
        title,
        body,
    } in docs
    {
        let content_hash = hash(format!("{title}\n{body}").as_bytes());
        let full =
            title.len() + body.len() < 8192 && fits(provider, &format!("{title}\n{body}"), budget)?;
        let title_end = if full {
            title.len()
        } else {
            prefix(
                provider,
                "",
                &title,
                if body.is_empty() {
                    budget - 2
                } else {
                    budget / 4
                },
            )?
        };
        let heading = format!("{}\n", &title[..title_end]);
        let mut start = 0;
        loop {
            if chunks.len() >= max {
                return Err(invalid("managed chunk limit exceeded"));
            }
            let remaining = &body[start..];
            let mut len = if full {
                remaining.len()
            } else {
                prefix(provider, &heading, remaining, budget)?
            };
            if len == 0 && !remaining.is_empty() {
                return Err(invalid("insufficient document token budget"));
            }
            if len < remaining.len() {
                let part = &remaining[..len];
                if let Some((offset, c)) = part
                    .rmatch_indices(['.', '!', '?', '。', '？', '！', '\n'])
                    .next()
                    && offset >= len / 2
                    && fits(
                        provider,
                        &format!("{heading}{}", &part[..offset + c.len()]),
                        budget,
                    )?
                {
                    len = offset + c.len();
                }
            }
            let end = start + len;
            let text = format!("{heading}{}", &body[start..end]);
            if !fits(provider, &text, budget)? {
                return Err(invalid("managed embedding token budget exceeded"));
            }
            let input_hash = hash(text.as_bytes());
            let id = hash(
                serde_json::to_string(&(&doc_id, &content_hash, start, end, &input_hash))?
                    .as_bytes(),
            );
            chunks.push(InputChunk {
                id,
                doc_id: doc_id.clone(),
                article_id: article_id.clone(),
                anchor: anchor.clone(),
                kind: kind.clone(),
                content_hash: content_hash.clone(),
                start,
                end,
                input: EmbeddingInput::new(input_hash, text),
            });
            if end == body.len() {
                break;
            }
            start = body.ceil_char_boundary(end - len.min(192) / 4);
        }
    }
    Ok(chunks)
}

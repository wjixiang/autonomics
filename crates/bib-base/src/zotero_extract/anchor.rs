//! Quote resolution for both upstream and Rust-generated SDT source maps.
use bib_types::{AnnotationRect, AnnotationTextRange};
use serde_json::Value;

use super::PdfQuoteGeometry;
use crate::{Error, Result};

type Rect = [f64; 4];

struct Leaf<'a> {
    path: Vec<u32>,
    node: &'a Value,
    block: &'a Value,
}

#[derive(Clone, Copy)]
struct Point {
    leaf: usize,
    offset: u32,
    glyph: Option<usize>,
}

#[derive(Default)]
struct QuoteIndex<'a> {
    text: String,
    points: Vec<(usize, Option<Point>)>,
    leaves: Vec<Leaf<'a>>,
}

impl<'a> QuoteIndex<'a> {
    fn walk(&mut self, node: &'a Value, parent: &'a Value, path: &mut Vec<u32>) {
        if !path.is_empty()
            && let Some(text) = node["text"].as_str()
        {
            let leaf = self.leaves.len();
            self.leaves.push(Leaf {
                path: path.clone(),
                node,
                block: parent,
            });
            let mut offset = 0;
            let mut glyph = 0;
            for ch in text.chars() {
                // SDT text maps count UTF-16 units, excluding their three
                // source whitespace characters. Quote matching folds all whitespace.
                let mapped = !matches!(ch, ' ' | '\n' | '\t');
                self.push(
                    ch,
                    Some(Point {
                        leaf,
                        offset,
                        glyph: mapped.then_some(glyph),
                    }),
                );
                offset += ch.len_utf16() as u32;
                if mapped {
                    glyph += ch.len_utf16();
                }
            }
            return;
        }
        if let Some(children) = node["content"].as_array() {
            let block_children = children.iter().any(|child| !child["text"].is_string());
            for (index, child) in children.iter().enumerate() {
                if index > 0 && block_children {
                    self.push(' ', None);
                }
                path.push(index as u32);
                self.walk(child, node, path);
                path.pop();
            }
        }
    }

    fn push(&mut self, ch: char, point: Option<Point>) {
        let ch = if ch.is_whitespace() { ' ' } else { ch };
        if ch != ' ' || !self.text.ends_with(' ') {
            self.points.push((self.text.len(), point));
            self.text.push(ch);
        }
    }
}

fn missing_geometry() -> Error {
    Error::Anchor("PDF source map has no geometry for this quote".into())
}

// A map can include many lines or pages. Widths can be scalar or delta/width
// pairs. Single-glyph runs use their bbox, and the soft-hyphen flag marks an
// extra painted glyph that has no character in the semantic text.
fn decode_run(run: &[Value], from: usize, through: usize) -> Option<(usize, usize, Vec<Rect>)> {
    let [header, page, x0, y0, x1, y1, widths @ ..] = run else {
        return None;
    };
    let header = header.as_u64()?;
    let page = usize::try_from(page.as_u64()?).ok()?;
    let bounds = [x0.as_f64()?, y0.as_f64()?, x1.as_f64()?, y1.as_f64()?];
    let vertical = header & 2 != 0;
    let glyphs = widths.len().max(1) - usize::from(header & 1 != 0);
    if from >= glyphs {
        return Some((page, glyphs, Vec::new()));
    }
    if widths.is_empty() {
        return Some((page, glyphs, vec![bounds]));
    }
    let mut cursor = bounds[usize::from(vertical)];
    let mut rects = Vec::new();
    for (index, item) in widths
        .iter()
        .take(glyphs.min(through.saturating_add(1)))
        .enumerate()
    {
        let (delta, width) = if let Some(scalar) = item.as_f64() {
            (0.0, scalar)
        } else {
            (item[0].as_f64()?, item[1].as_f64()?)
        };
        let start = cursor + delta;
        cursor = start + width;
        if index >= from {
            rects.push(if vertical {
                [bounds[0], start, bounds[2], cursor]
            } else {
                [start, bounds[1], cursor, bounds[3]]
            });
        }
    }
    Some((page, glyphs, rects))
}

fn leaf_rects(leaf: &Leaf<'_>, from: usize, through: usize) -> Result<Vec<(usize, Rect)>> {
    if let Some(map) = leaf.node.pointer("/anchor/textMap").and_then(Value::as_str)
        && let Ok(runs) = serde_json::from_str::<Vec<Vec<Value>>>(map)
        && !runs.is_empty()
    {
        let mut rects = Vec::new();
        let mut offset = 0;
        for run in runs {
            let (page, length, positions) =
                decode_run(&run, from.saturating_sub(offset), through - offset)
                    .ok_or_else(missing_geometry)?;
            rects.extend(positions.into_iter().map(|rect| (page, rect)));
            offset += length;
            if offset > through {
                return Ok(rects);
            }
        }
        return Err(missing_geometry());
    }
    let fallback = [leaf.node, leaf.block]
        .into_iter()
        .find_map(|node| {
            node.pointer("/anchor/pageRects")
                .and_then(Value::as_array)
                .filter(|rects| !rects.is_empty())
        })
        .ok_or_else(missing_geometry)?;
    fallback
        .iter()
        .map(|rect| {
            let page = usize::try_from(rect[0].as_u64().ok_or_else(missing_geometry)?)
                .map_err(|_| missing_geometry())?;
            let bounds = [1, 2, 3, 4].map(|axis| rect[axis].as_f64().unwrap_or(f64::NAN));
            Ok((page, bounds))
        })
        .collect()
}

fn normalize(document: &Value, page: usize, rect: Rect) -> Result<AnnotationRect> {
    let viewport = document["catalog"]["pages"][page]["viewRect"]
        .as_array()
        .ok_or_else(missing_geometry)?;
    let [x0, y0, x1, y1] = viewport.as_slice() else {
        return Err(missing_geometry());
    };
    let (x0, y0, x1, y1) = (
        x0.as_f64().ok_or_else(missing_geometry)?,
        y0.as_f64().ok_or_else(missing_geometry)?,
        x1.as_f64().ok_or_else(missing_geometry)?,
        y1.as_f64().ok_or_else(missing_geometry)?,
    );
    let [left, bottom, right, top] = rect;
    let normalized = [
        (left - x0) / (x1 - x0),
        (bottom - y0) / (y1 - y0),
        (right - x0) / (x1 - x0),
        (top - y0) / (y1 - y0),
    ];
    if normalized
        .iter()
        .any(|v| !v.is_finite() || !(-0.00001..=1.001).contains(v))
    {
        return Err(missing_geometry());
    }
    let (left, bottom, right, top) = (left.max(x0), bottom.max(y0), right.min(x1), top.min(y1));
    if left >= right || bottom >= top {
        return Err(missing_geometry());
    }
    Ok(AnnotationRect {
        left: (left - x0) / (x1 - x0),
        top: (bottom - y0) / (y1 - y0),
        width: (right - left) / (x1 - x0),
        height: (top - bottom) / (y1 - y0),
        space: Some("pdf".into()),
        text_range: None,
        anchor: None,
    })
}

pub(super) fn resolve(document: &Value, quote: &str) -> Result<PdfQuoteGeometry> {
    let mut index = QuoteIndex::default();
    index.walk(document, document, &mut Vec::new());
    let needle = quote.split_whitespace().collect::<Vec<_>>().join(" ");
    let Some(start) = index.text.find(&needle).filter(|_| !needle.is_empty()) else {
        return Err(Error::Anchor(
            "quote cannot be mapped to PDF text; choose a shorter verbatim quote".into(),
        ));
    };
    let next = start + needle.chars().next().expect("nonempty quote").len_utf8();
    if index.text[next..].contains(&needle) {
        return Err(Error::Anchor(
            "quote is ambiguous in PDF text; include more surrounding text".into(),
        ));
    }
    let begin = index.points.partition_point(|(byte, _)| *byte < start);
    let end = index
        .points
        .partition_point(|(byte, _)| *byte < start + needle.len());
    let first = index.points[begin].1.ok_or_else(missing_geometry)?;
    let last = index.points[end - 1].1.ok_or_else(missing_geometry)?;
    let selected: Vec<_> = index.points[begin..end]
        .iter()
        .filter_map(|(_, point)| point.filter(|point| point.glyph.is_some()))
        .collect();

    let mut rects: Vec<Rect> = Vec::new();
    let mut page = None;
    let mut previous_block = None;
    for group in selected.chunk_by(|a, b| a.leaf == b.leaf) {
        let leaf = &index.leaves[group[0].leaf];
        let from = group[0].glyph.ok_or_else(missing_geometry)?;
        let through = group
            .last()
            .and_then(|point| point.glyph)
            .ok_or_else(missing_geometry)?;
        let mut merge = previous_block.is_some_and(|p: u32| leaf.path[0] <= p + 1);
        for (rect_page, rect) in leaf_rects(leaf, from, through)? {
            if page.replace(rect_page).is_some_and(|old| old != rect_page) {
                return Err(Error::Anchor(
                    "quote spans multiple PDF pages; split it into one note per page".into(),
                ));
            }
            if !rect.iter().all(|v| v.is_finite()) {
                return Err(missing_geometry());
            }
            if merge && let Some(last) = rects.last_mut() {
                let overlap = last[3].min(rect[3]) - last[1].max(rect[1]);
                let min_height = (last[3] - last[1]).min(rect[3] - rect[1]).max(0.001);
                let gap = rect[0].max(last[0]) - rect[2].min(last[2]);
                if overlap >= min_height * 0.6
                    && gap <= 2.0 * (last[3] - last[1]).max(rect[3] - rect[1])
                {
                    *last = [
                        last[0].min(rect[0]),
                        last[1].min(rect[1]),
                        last[2].max(rect[2]),
                        last[3].max(rect[3]),
                    ];
                    continue;
                }
            }
            rects.push(rect);
            merge = true;
        }
        previous_block = Some(leaf.path[0]);
    }
    let page = page.ok_or_else(missing_geometry)?;
    let mut rects: Vec<_> = rects
        .into_iter()
        .map(|rect| normalize(document, page, rect))
        .collect::<Result<_>>()?;
    let source_hash = document
        .pointer("/metadata/source/hash")
        .and_then(Value::as_str)
        .ok_or_else(missing_geometry)?;
    let mut start = index.leaves[first.leaf].path.clone();
    start.push(first.offset);
    let mut end = index.leaves[last.leaf].path.clone();
    end.push(
        last.offset
            + needle
                .chars()
                .next_back()
                .expect("nonempty quote")
                .len_utf16() as u32,
    );
    rects.first_mut().ok_or_else(missing_geometry)?.text_range = Some(AnnotationTextRange {
        source_hash: source_hash.into(),
        start,
        end,
        quote: quote.into(),
    });
    let page = u32::try_from(page)
        .ok()
        .and_then(|page| page.checked_add(1))
        .ok_or_else(missing_geometry)?;
    Ok(PdfQuoteGeometry { page, rects })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_legacy_nested_and_split_text_runs() {
        let document: Value = serde_json::from_str(include_str!(
            "../../../../tools/zotero-extractor/test/fixtures/synthetic-list-links.json"
        ))
        .unwrap();
        for (quote, start, end, left, width) in [
            (
                "Synthetic channel measurements.",
                vec![5, 0, 0, 20],
                vec![5, 0, 0, 51],
                0.2194444444,
                0.2168300654,
            ),
            (
                "invented sources [1-6] illustrate",
                vec![1, 0, 4],
                vec![1, 2, 11],
                0.1176470588,
                0.2050653595,
            ),
        ] {
            let result = resolve(&document, quote).unwrap();
            assert_eq!(result.page, 1);
            let [rect] = result.rects.as_slice() else {
                panic!("expected one line, got {:?}", result.rects);
            };
            let range = rect.text_range.as_ref().unwrap();
            assert_eq!(range.start, start);
            assert_eq!(range.end, end);
            assert!((rect.left - left).abs() < 1e-8);
            assert!((rect.width - width).abs() < 1e-8);
        }
    }

    #[test]
    fn rejects_legacy_quote_across_pages_and_reads_single_glyph_runs() {
        let document = serde_json::json!({
            "metadata": {"source": {"hash": "fixture"}},
            "catalog": {"pages": [{"viewRect": [0, 0, 100, 100]}, {"viewRect": [0, 0, 100, 100]}]},
            "content": [{"content": [
                {"text": "A B", "anchor": {"textMap": "[[0,0,10,10,20,20],[2,1,30,40,45,60]]"}}
            ]}]
        });
        let result = resolve(&document, "B").unwrap();
        assert_eq!(result.page, 2);
        assert_eq!(result.rects[0].left, 0.3);
        assert_eq!(result.rects[0].top, 0.4);
        assert!(
            resolve(&document, "A B")
                .err()
                .unwrap()
                .to_string()
                .contains("multiple PDF pages")
        );
    }
}

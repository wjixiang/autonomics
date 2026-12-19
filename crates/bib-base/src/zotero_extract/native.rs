//! PDF geometry and SDT assembly for the Rust backend.
use pdf_oxide::PdfDocument;
use pdf_oxide::extractors::page_labels::PageLabelExtractor;
use pdf_oxide::layout::{FontWeight, TextChar};
use serde_json::{Value, json};

use crate::{Error, ExtractedText, Result};

mod figures;

pub(super) const NAME: &str = "rust-sdt";
// Distinct from the vendored PDF processor's version, within the SDT schema.
pub(super) const VERSION: u64 = 10_002;
const MAX_PAGES: usize = 2_000;
const MAX_GLYPHS: usize = 1_000_000;
const MAX_IMAGE_TOTAL: usize = 32 * 1024 * 1024;
type Rect = [f32; 4];

pub(super) fn enabled() -> bool {
    std::env::var_os("ZOTERO_EXTRACTOR_BACKEND").is_some_and(|value| value == "rust")
}

pub(super) fn is_native(document: &Value) -> bool {
    matches!(
        document
            .pointer("/metadata/processor/version")
            .and_then(Value::as_u64),
        Some(10_001 | VERSION)
    )
}

fn pdf_error(error: pdf_oxide::error::Error) -> Error {
    Error::Unknown(format!("Rust PDF extraction failed: {error}"))
}

fn clipped(rect: &pdf_oxide::geometry::Rect, view: Rect) -> Option<Rect> {
    let bounds = [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height];
    if bounds.iter().any(|value| !value.is_finite()) {
        return None;
    }
    let [x, y, right, top] = bounds;
    let bounds = [
        x.max(view[0]),
        y.max(view[1]),
        right.min(view[2]),
        top.min(view[3]),
    ];
    (bounds[0] < bounds[2] && bounds[1] < bounds[3]).then_some(bounds)
}

fn union(a: Rect, b: Rect) -> Rect {
    [
        a[0].min(b[0]),
        a[1].min(b[1]),
        a[2].max(b[2]),
        a[3].max(b[3]),
    ]
}

struct Line {
    baseline: f32,
    font_size: f32,
    bold: bool,
    bounds: Rect,
    text: String,
    glyphs: Vec<Rect>,
}

impl Line {
    fn append(&mut self, glyph: &TextChar, bounds: Rect) {
        let gap = bounds[0] - self.bounds[2];
        if !self.text.ends_with(' ') && gap > 0.22 * glyph.font_size && !self.text.is_empty() {
            self.text.push(' ');
        }
        self.text.push(glyph.char);
        // SDT offsets and the reader's text-map cursor are UTF-16 code units.
        self.glyphs
            .extend(std::iter::repeat_n(bounds, glyph.char.len_utf16()));
        self.bounds = union(self.bounds, bounds);
        self.bold &= glyph.font_weight == FontWeight::Bold;
    }

    fn node(&self, page: usize) -> Value {
        let [x0, y0, x1, y1] = self.bounds;
        let mut run = vec![
            json!(0),
            json!(page),
            json!(x0),
            json!(y0),
            json!(x1),
            json!(y1),
        ];
        let mut cursor = x0;
        for [left, _, right, _] in &self.glyphs {
            run.push(json!([left - cursor, right - left]));
            cursor = *right;
        }
        let mut node = json!({"text": self.text, "anchor": {"textMap": json!([run]).to_string()}});
        if self.bold {
            node["style"] = json!({"bold": true});
        }
        node
    }
}

fn page_lines(glyphs: Vec<TextChar>, view: Rect) -> Vec<Line> {
    let mut lines: Vec<Line> = Vec::new();
    for glyph in glyphs {
        if glyph.char.is_whitespace() {
            if let Some(line) = lines.last_mut()
                && !line.text.ends_with(' ')
                && (line.baseline - glyph.origin_y).abs() <= 1.0
            {
                line.text.push(' ');
            }
            continue;
        }
        let Some(bounds) = clipped(&glyph.bbox, view) else {
            continue;
        };
        let line = match lines.last_mut() {
            Some(line)
                if (line.baseline - glyph.origin_y).abs() <= 1.0
                    && bounds[0] >= line.bounds[0] - 1.0
                    && bounds[0] - line.bounds[2] <= 2.5 * line.font_size =>
            {
                line
            }
            _ => {
                lines.push(Line {
                    baseline: glyph.origin_y,
                    font_size: glyph.font_size.max(1.0),
                    bold: glyph.font_weight == FontWeight::Bold,
                    bounds,
                    text: String::new(),
                    glyphs: Vec::new(),
                });
                lines.last_mut().expect("line just inserted")
            }
        };
        line.append(&glyph, bounds);
    }
    for line in &mut lines {
        line.text.truncate(line.text.trim_end().len());
    }
    lines
}

fn page_rect(page: usize, [x0, y0, x1, y1]: Rect) -> Value {
    json!([page, x0, y0, x1, y1])
}

fn append_text(
    lines: &[Line],
    page: usize,
    blocks: &mut Vec<Value>,
    paragraphs: &mut Vec<String>,
    outline: &mut Vec<Value>,
) {
    let mut sizes: Vec<_> = lines.iter().map(|line| line.font_size).collect();
    sizes.sort_unstable_by(f32::total_cmp);
    let normal_size = sizes.get(sizes.len() / 2).copied().unwrap_or(1.0);
    let heading = |line: &Line| line.bold && line.font_size >= normal_size * 1.15;
    let mut start = 0;
    while start < lines.len() {
        let first = &lines[start];
        let is_caption = figures::starts_caption(&first.text);
        let is_heading = !is_caption && heading(first);
        let mut end = start + 1;
        while end < lines.len() && !is_heading {
            let previous = &lines[end - 1];
            let next = &lines[end];
            let leading = previous.baseline - next.baseline;
            if figures::starts_caption(&next.text)
                || heading(next)
                || leading < 0.7 * first.font_size
                || leading > 1.55 * first.font_size
                || (next.bounds[0] - first.bounds[0]).abs() > first.font_size
                || (next.font_size - first.font_size).abs() > 1.0
            {
                break;
            }
            end += 1;
        }
        let mut content = Vec::new();
        let mut rects = Vec::new();
        let mut text = String::new();
        for line in &lines[start..end] {
            if !text.is_empty() {
                text.push(' ');
                content.push(json!({"text": " "}));
            }
            text.push_str(&line.text);
            content.push(line.node(page));
            rects.push(page_rect(page, line.bounds));
        }
        if is_heading {
            outline.push(json!({"title": text, "ref": [blocks.len()]}));
        }
        paragraphs.push(text);
        blocks.push(json!({
            "type": if is_heading { "heading" } else { "paragraph" },
            "anchor": {"pageRects": rects},
            "content": content,
        }));
        start = end;
    }
}

pub(super) fn extract(bytes: Vec<u8>) -> Result<ExtractedText> {
    let export_images = std::env::var_os("ZOTERO_EXTRACT_IMAGES").is_none_or(|value| value != "0");
    extract_pdf(bytes, export_images)
}

fn extract_pdf(bytes: Vec<u8>, export_images: bool) -> Result<ExtractedText> {
    // The SDT source identifier must match the PDF reader's MD5 fingerprint.
    use md5::Digest as _;
    let source_hash = hex::encode(md5::Md5::digest(&bytes));
    let file_size = bytes.len();
    let document = PdfDocument::from_bytes(bytes).map_err(pdf_error)?;
    let count = document.page_count().map_err(pdf_error)?;
    if count == 0 || count > MAX_PAGES {
        return Err(Error::Unknown(format!(
            "Unsupported PDF page count: {count}"
        )));
    }
    let labels = PageLabelExtractor::extract(&document).unwrap_or_default();
    let mut pages = Vec::with_capacity(count);
    let mut blocks = Vec::new();
    let mut paragraphs = Vec::new();
    let mut outline = Vec::new();
    let mut figures = figures::Figures::default();
    let mut glyph_count = 0;
    for page in 0..count {
        let (x0, y0, x1, y1) = document.get_page_visible_box(page).map_err(pdf_error)?;
        let view = [x0, y0, x1, y1];
        let start = blocks.len();
        let paragraph_start = paragraphs.len();
        let glyphs = document.extract_chars(page).map_err(pdf_error)?;
        glyph_count += glyphs.len();
        if glyph_count > MAX_GLYPHS {
            return Err(Error::Unknown(
                "PDF exceeds the Rust extractor's glyph limit".into(),
            ));
        }
        append_text(
            &page_lines(glyphs, view),
            page,
            &mut blocks,
            &mut paragraphs,
            &mut outline,
        );
        figures.append_page(
            &document,
            page,
            view,
            &mut blocks,
            start,
            &mut paragraphs,
            paragraph_start,
            export_images,
        );
        pages.push(json!({
            "viewRect": view, "label": PageLabelExtractor::get_label(&labels, page),
            "contentRange": [[start], [blocks.len()]],
        }));
    }
    if blocks.is_empty() {
        return Err(Error::Unknown("PDF contains no extractable content".into()));
    }
    Ok(ExtractedText {
        text: paragraphs.join("\n\n"),
        format: bib_types::TextFormat::Plain,
        extractor: NAME,
        images: figures.images,
        structure: Some(json!({
            "schemaVersion": "1.2.0",
            "metadata": {
                "processor": {"version": VERSION, "type": "pdf"},
                "dateCreated": chrono::Utc::now().to_rfc3339(),
                "source": {"contentType": "application/pdf", "hash": source_hash, "fileSize": file_size},
            },
            "catalog": {"pages": pages, "outline": outline},
            "content": blocks,
        })),
    })
}

#[derive(Clone, Copy)]
struct Point {
    block: usize,
    leaf: usize,
    offset: u32,
    // Only non-whitespace characters participate in SDT text maps.
    glyph: Option<usize>,
}

fn anchor_error(message: &str) -> Error {
    Error::Anchor(message.into())
}

pub(super) fn anchor(document: &Value, quote: &str) -> Result<super::PdfQuoteGeometry> {
    let missing = || anchor_error("PDF source map has no geometry for this quote");
    let blocks = document["content"].as_array().ok_or_else(missing)?;
    let mut text = String::new();
    let mut points = Vec::new();
    for (block, node) in blocks.iter().enumerate() {
        let Some(leaves) = node["content"].as_array() else {
            continue;
        };
        if !text.is_empty() && !text.ends_with(' ') {
            points.push((text.len(), None));
            text.push(' ');
        }
        for (leaf, node) in leaves.iter().enumerate() {
            let Some(value) = node["text"].as_str() else {
                continue;
            };
            let mut offset = 0;
            let mut glyph = 0;
            for ch in value.chars() {
                let whitespace = ch.is_whitespace();
                if !whitespace || !text.ends_with(' ') {
                    points.push((
                        text.len(),
                        Some(Point {
                            block,
                            leaf,
                            offset,
                            glyph: (!whitespace).then_some(glyph),
                        }),
                    ));
                    text.push(if whitespace { ' ' } else { ch });
                }
                offset += ch.len_utf16() as u32;
                if !whitespace {
                    glyph += ch.len_utf16();
                }
            }
        }
    }
    let needle = quote.split_whitespace().collect::<Vec<_>>().join(" ");
    let Some(start) = text.find(&needle).filter(|_| !needle.is_empty()) else {
        return Err(anchor_error(
            "quote cannot be mapped to PDF text; choose a shorter verbatim quote",
        ));
    };
    let next = start + needle.chars().next().expect("nonempty quote").len_utf8();
    if text[next..].contains(&needle) {
        return Err(anchor_error(
            "quote is ambiguous in PDF text; include more surrounding text",
        ));
    }
    let begin = points.partition_point(|(byte, _)| *byte < start);
    let end = points.partition_point(|(byte, _)| *byte < start + needle.len());
    let first = points[begin].1.ok_or_else(missing)?;
    let last = points[end - 1].1.ok_or_else(missing)?;
    let mut page = None;
    let mut rects = Vec::new();
    let selected: Vec<_> = points[begin..end]
        .iter()
        .filter_map(|(_, point)| point.filter(|point| point.glyph.is_some()))
        .collect();
    for group in selected.chunk_by(|a, b| a.block == b.block && a.leaf == b.leaf) {
        let first = group[0];
        let leaf = &blocks[first.block]["content"][first.leaf];
        let map: Vec<Vec<Value>> = serde_json::from_str(
            leaf.pointer("/anchor/textMap")
                .and_then(Value::as_str)
                .ok_or_else(missing)?,
        )?;
        let run = map
            .first()
            .filter(|run| run.len() >= 7)
            .ok_or_else(missing)?;
        let run_page = run[1].as_u64().ok_or_else(missing)? as usize;
        if page.replace(run_page).is_some_and(|page| page != run_page) {
            return Err(anchor_error(
                "quote spans multiple PDF pages; split it into one note per page",
            ));
        }
        let mut cursor = run[2].as_f64().ok_or_else(missing)?;
        let low = run[3].as_f64().ok_or_else(missing)?;
        let high = run[5].as_f64().ok_or_else(missing)?;
        let mut bounds: Option<(f64, f64)> = None;
        let from = first.glyph.ok_or_else(missing)?;
        let through = group
            .last()
            .and_then(|point| point.glyph)
            .ok_or_else(missing)?;
        if through >= run.len() - 6 {
            return Err(missing());
        }
        for (index, item) in run[6..].iter().enumerate().take(through + 1) {
            let delta = item[0].as_f64().ok_or_else(missing)?;
            let width = item[1].as_f64().ok_or_else(missing)?;
            let left = cursor + delta;
            cursor = left + width;
            if index >= from {
                bounds = Some(bounds.map_or((left, cursor), |(l, r)| (l.min(left), r.max(cursor))));
            }
        }
        let (left, right) = bounds.ok_or_else(missing)?;
        let [x0, y0, x1, y1]: [f64; 4] =
            serde_json::from_value(document["catalog"]["pages"][run_page]["viewRect"].clone())?;
        let width = x1 - x0;
        let height = y1 - y0;
        let normalized = [
            (left - x0) / width,
            (low - y0) / height,
            (right - x0) / width,
            (high - y0) / height,
        ];
        if normalized
            .iter()
            .any(|v| !v.is_finite() || *v < -0.00001 || *v > 1.00001)
        {
            return Err(missing());
        }
        let [l, b, r, t] = normalized.map(|value| value.clamp(0.0, 1.0));
        if l >= r || b >= t {
            return Err(missing());
        }
        rects.push(bib_types::AnnotationRect {
            left: l,
            top: b,
            width: r - l,
            height: t - b,
            space: Some("pdf".into()),
            text_range: None,
            anchor: None,
        });
    }
    let source_hash = document
        .pointer("/metadata/source/hash")
        .and_then(Value::as_str)
        .ok_or_else(missing)?;
    let last_width = needle
        .chars()
        .next_back()
        .expect("nonempty quote")
        .len_utf16() as u32;
    rects.first_mut().ok_or_else(missing)?.text_range = Some(bib_types::AnnotationTextRange {
        source_hash: source_hash.into(),
        start: vec![first.block as u32, first.leaf as u32, first.offset],
        end: vec![
            last.block as u32,
            last.leaf as u32,
            last.offset + last_width,
        ],
        quote: quote.into(),
    });
    let page = page
        .and_then(|page| u32::try_from(page).ok())
        .ok_or_else(missing)?;
    Ok(super::PdfQuoteGeometry {
        page: page + 1,
        rects,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn extracts_pdf_and_resolves_source_quote_without_node() {
        let bytes = include_bytes!(
            "../../../../tools/zotero-extractor/test/fixtures/synthetic-list-links.pdf"
        );
        let output = super::super::ZoteroExtractor::extract_native(bytes.to_vec())
            .await
            .unwrap();
        assert_eq!(output.extractor, NAME);
        assert!(
            output
                .text
                .contains("Synthetic reference links\n\nThe invented sources"),
            "{}",
            output.text
        );
        let document = output.structure.unwrap();
        assert_eq!(
            document["metadata"]["source"]["hash"],
            "f988c5d0b6ba62b036d2beeb0806631e"
        );
        assert_eq!(
            document["catalog"]["pages"][0]["viewRect"],
            json!([0.0, 0.0, 612.0, 792.0])
        );
        let quote = anchor(&document, "The invented   sources").unwrap();
        assert_eq!(quote.page, 1);
        assert_eq!(quote.rects.len(), 1);
        assert!(quote.rects[0].width < 0.25);
        assert!(
            anchor(&document, "References")
                .err()
                .unwrap()
                .to_string()
                .contains("ambiguous")
        );
        assert!(anchor(&document, "missing quote").is_err());
    }

    #[test]
    fn builds_figure_nodes_with_optional_png_payloads() {
        let bytes =
            include_bytes!("../../../../tools/zotero-extractor/test/fixtures/synthetic-raster.pdf");
        let document = PdfDocument::from_bytes(bytes.to_vec()).unwrap();
        let view = [0.0, 0.0, 128.0, 128.0];
        for export in [false, true] {
            let mut figures = figures::Figures::default();
            let mut blocks = Vec::new();
            let mut text = Vec::new();
            figures.append_page(&document, 0, view, &mut blocks, 0, &mut text, 0, export);
            assert_eq!(blocks.len(), 1);
            assert_eq!(figures.images.len(), usize::from(export));
            if let [image] = figures.images.as_slice() {
                assert_eq!(blocks[0]["imageRef"], image.name);
                assert_eq!(text, [format!("![PDF page 1](images/{})", image.name)]);
                assert!(image.data.starts_with(b"\x89PNG\r\n\x1a\n"));
            } else {
                assert!(blocks[0].get("imageRef").is_none());
                assert!(text.is_empty());
            }
        }
    }

    #[test]
    fn renders_vector_panel_grid_and_links_its_shared_caption() {
        let bytes = include_bytes!(
            "../../../../tools/zotero-extractor/test/fixtures/synthetic-vector-panels.pdf"
        );
        let output = extract_pdf(bytes.to_vec(), true).unwrap();
        let structure = output.structure.unwrap();
        let blocks = structure["content"].as_array().unwrap();
        let figures: Vec<_> = blocks
            .iter()
            .filter(|block| block["type"] == "image")
            .collect();
        assert_eq!(figures.len(), 3, "{}", output.text);
        let captions: Vec<_> = blocks
            .iter()
            .filter(|block| block["type"] == "caption")
            .collect();
        assert_eq!(captions.len(), 3);
        let first = figures[0];
        let rect = &first["anchor"]["pageRects"][0];
        assert!(rect[1].as_f64().unwrap() <= 52.0 && rect[3].as_f64().unwrap() >= 519.0);
        assert!(rect[2].as_f64().unwrap() >= 421.0 && rect[4].as_f64().unwrap() >= 650.0);
        let caption_index = first["backRefs"][0][0].as_u64().unwrap() as usize;
        assert_eq!(blocks[caption_index]["type"], "caption");
        let image_index = blocks[caption_index]["refs"][0][0].as_u64().unwrap() as usize;
        assert_eq!(&blocks[image_index], first);
        let name = first["imageRef"].as_str().unwrap();
        assert!(
            output
                .text
                .contains(&format!("](images/{name})\n\nFigure 1."))
        );
        assert!(output.text.contains("Each panel uses a common scale."));
        assert_eq!(anchor(&structure, "Combined vector plots").unwrap().page, 1);
        let image = output
            .images
            .iter()
            .find(|image| image.name == name)
            .unwrap();
        let bitmap = image::load_from_memory(&image.data).unwrap().to_rgb8();
        let mut blue_per_quadrant = [0; 4];
        for (x, y, pixel) in bitmap.enumerate_pixels() {
            if pixel[2] > 140 && pixel[0] < 100 {
                let quadrant = usize::from(x >= bitmap.width() / 2)
                    + 2 * usize::from(y >= bitmap.height() / 2);
                blue_per_quadrant[quadrant] += 1;
            }
        }
        assert!(blue_per_quadrant.into_iter().all(|count| count > 100));
        let without_images = extract_pdf(bytes.to_vec(), false).unwrap();
        assert!(without_images.images.is_empty());
        assert!(!without_images.text.contains("](images/"));
        assert_eq!(
            without_images.structure.unwrap()["content"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|block| block["type"] == "image")
                .count(),
            3
        );
    }

    #[test]
    fn rejects_invalid_pdf() {
        assert!(extract(b"not a PDF".to_vec()).is_err());
    }
}

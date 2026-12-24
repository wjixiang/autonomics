use std::collections::HashMap;
use std::sync::LazyLock;

use image::{ImageBuffer, ImageEncoder, RgbaImage, codecs::png::PngEncoder};
use pdf_oxide::{
    PdfDocument,
    elements::PathOperation,
    rendering::{RenderOptions, render_page},
};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::extract::{ExtractedImage, MAX_EXTRACTED_IMAGES, MAX_IMAGE_BYTES};

use super::{MAX_IMAGE_TOTAL, Rect, page_rect, union};

const MAX_PATHS: usize = 24_000;
const MAX_GRID_VISITS: usize = 2_000_000;
const MAX_RENDER_PIXELS: u64 = 8_000_000;
const MAX_RENDERED_PAGES: usize = 128;

static CAPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?ix)^\s*(?:(?:supplementary\s+)?(?:fig(?:ure)?\.?|plate)\s*(?:[SA]\s*)?[0-9]+[a-z]?\b|[图圖]\s*[0-9]+)\s*[.：:。–—-]?").expect("figure label regex")
});

pub(super) fn starts_caption(text: &str) -> bool {
    let Some(prefix) = CAPTION.find(text) else {
        return false;
    };
    // Distinguish labels from prose starting with "Figure 2 shows ...".
    let label = prefix.as_str().trim_end();
    let tail = text[prefix.end()..].trim_start();
    if label.ends_with(['.', ':', '：', '。', '–', '—', '-']) || tail.is_empty() {
        return true;
    }
    let first = tail
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    !matches!(
        first.as_str(),
        "shows"
            | "illustrates"
            | "depicts"
            | "compares"
            | "summarizes"
            | "presents"
            | "is"
            | "was"
            | "can"
    )
}

struct Mark {
    bounds: Rect,
    raster: Option<usize>,
    detail: bool,
}

struct Region {
    bounds: Rect,
    marks: usize,
    detailed: bool,
    has_raster: bool,
    raster: Option<usize>,
}

impl Region {
    fn merge(&mut self, other: Self) {
        self.bounds = union(self.bounds, other.bounds);
        self.marks += other.marks;
        self.detailed |= other.detailed;
        self.has_raster |= other.has_raster;
        self.raster = None; // Composites require a page crop in paint order.
    }
}

fn width(r: Rect) -> f32 {
    r[2] - r[0]
}
fn height(r: Rect) -> f32 {
    r[3] - r[1]
}

fn x_overlap(a: Rect, b: Rect) -> f32 {
    a[2].min(b[2]) - a[0].max(b[0])
}

fn y_overlap(a: Rect, b: Rect) -> f32 {
    a[3].min(b[3]) - a[1].max(b[1])
}

fn clip(r: Rect, view: Rect) -> Option<Rect> {
    let rect = [
        r[0].max(view[0]),
        r[1].max(view[1]),
        r[2].min(view[2]),
        r[3].min(view[3]),
    ];
    (r.iter().all(|v| v.is_finite()) && width(rect) > 0.0 && height(rect) > 0.0).then_some(rect)
}

fn pad(r: Rect, amount: f32) -> Rect {
    [r[0] - amount, r[1] - amount, r[2] + amount, r[3] + amount]
}

fn path_marks(document: &PdfDocument, page: usize, view: Rect) -> Vec<Mark> {
    let Ok(paths) = document.extract_paths(page) else {
        return Vec::new();
    };
    paths
        .into_iter()
        .take(MAX_PATHS)
        .filter_map(|path| {
            let [x, y, w, h] = [path.bbox.x, path.bbox.y, path.bbox.width, path.bbox.height];
            let margin = (path.stroke_width * 0.5).clamp(0.4, 4.0);
            let bounds = clip(pad([x, y, x + w, y + h], margin), view)?;
            // Ignore paper-sized backgrounds, very long rules, and white paint.
            let colored = [path.stroke_color, path.fill_color]
                .into_iter()
                .flatten()
                .any(|c| c.r.max(c.g).max(c.b) - c.r.min(c.g).min(c.b) > 0.10);
            let visible = [path.stroke_color, path.fill_color]
                .into_iter()
                .flatten()
                .any(|c| c.r.min(c.g).min(c.b) < 0.96);
            let wide = width(bounds) > width(view) * 0.90;
            let tall = height(bounds) > height(view) * 0.90;
            if path.artifact_type.is_some()
                || !visible
                || (wide && tall)
                || (wide && height(bounds) < 3.0)
                || (tall && width(bounds) < 3.0)
            {
                return None;
            }
            let detail = colored
                || path.operations.len() >= 9
                || path
                    .operations
                    .iter()
                    .any(|op| matches!(op, PathOperation::CurveTo(..)));
            Some(Mark {
                bounds,
                raster: None,
                detail,
            })
        })
        .collect()
}

fn root(parents: &mut [usize], mut index: usize) -> usize {
    while parents[index] != index {
        parents[index] = parents[parents[index]];
        index = parents[index];
    }
    index
}

// Each grid cell stores a representative paint mark. A small margin joins
// nearby strokes and bars within a plot. Large panel gutters remain separate
// until caption matching supplies evidence that the panels belong together.
fn components(marks: Vec<Mark>, view: Rect) -> Vec<Region> {
    let cell_size = 6.0_f32.max(width(view).max(height(view)) / 128.0);
    let cols = ((width(view) / cell_size).ceil() as usize).clamp(1, 128);
    let rows = ((height(view) / cell_size).ceil() as usize).clamp(1, 128);
    let cell_x = |x: f32| (((x - view[0]) / cell_size) as usize).min(cols - 1);
    let cell_y = |y: f32| (((y - view[1]) / cell_size) as usize).min(rows - 1);
    let mut cells = vec![None; cols * rows];
    let mut parents: Vec<_> = (0..marks.len()).collect();
    let mut visits = 0;
    let mut considered = 0;
    for (index, mark) in marks.iter().enumerate() {
        let [x0, y0, x1, y1] = pad(mark.bounds, 2.0);
        let (left, right) = (cell_x(x0), cell_x(x1));
        let (bottom, top) = (cell_y(y0), cell_y(y1));
        visits += (right - left + 1) * (top - bottom + 1);
        if visits > MAX_GRID_VISITS && mark.raster.is_none() {
            break;
        }
        for row in bottom..=top {
            for col in left..=right {
                let cell = &mut cells[row * cols + col];
                if let Some(other) = *cell {
                    let a = root(&mut parents, index);
                    let b = root(&mut parents, other);
                    parents[a.max(b)] = a.min(b);
                } else {
                    *cell = Some(index);
                }
            }
        }
        considered += 1;
    }
    let mut regions: Vec<Option<Region>> = (0..considered).map(|_| None).collect();
    for (index, mark) in marks.into_iter().take(considered).enumerate() {
        let region = Region {
            bounds: mark.bounds,
            marks: 1,
            detailed: mark.detail,
            has_raster: mark.raster.is_some(),
            raster: mark.raster,
        };
        let group = &mut regions[root(&mut parents, index)];
        match group {
            Some(existing) => existing.merge(region),
            None => *group = Some(region),
        }
    }
    regions
        .into_iter()
        .flatten()
        .filter(|r| r.has_raster || (width(r.bounds) >= 16.0 && height(r.bounds) >= 12.0))
        .collect()
}

struct TextBlock {
    index: usize,
    bounds: Rect,
    caption: bool,
    short: bool,
}

fn block_bounds(block: &Value) -> Option<Rect> {
    block
        .pointer("/anchor/pageRects")?
        .as_array()?
        .iter()
        .filter_map(|rect| {
            Some([
                rect[1].as_f64()? as f32,
                rect[2].as_f64()? as f32,
                rect[3].as_f64()? as f32,
                rect[4].as_f64()? as f32,
            ])
        })
        .reduce(union)
}

fn caption_distance(text: &[TextBlock], caption: &TextBlock, rect: Rect) -> Option<f32> {
    let b = caption.bounds;
    let overlap = x_overlap(b, rect) / width(b).min(width(rect));
    if overlap < 0.30 {
        return None;
    }
    let (low, high, penalty) = if rect[1] >= b[3] - 3.0 {
        (b[3], rect[1], 0.0)
    } else if b[1] >= rect[3] - 3.0 {
        (rect[3], b[1], 18.0)
    } else {
        return None;
    };
    if high - low > 104.0 || text_between(text, rect, low, high) {
        return None;
    }
    Some((high - low).max(0.0) + penalty + 20.0 * (1.0 - overlap))
}

fn text_between(text: &[TextBlock], span: Rect, low: f32, high: f32) -> bool {
    text.iter().any(|t| {
        let [_, y0, _, y1] = t.bounds;
        let mid = (y0 + y1) * 0.5;
        (!t.short || t.caption)
            && mid > low + 2.0
            && mid < high - 2.0
            && x_overlap(t.bounds, span) > width(t.bounds).min(width(span)) * 0.24
    })
}

fn adjacent_panels(a: Rect, b: Rect, text: &[TextBlock]) -> bool {
    let gutter = (width(a).min(width(b)) * 0.6).clamp(38.0, 120.0);
    let same_row = y_overlap(a, b) > height(a).min(height(b)) * 0.45 && x_overlap(a, b) > -gutter;
    if same_row {
        let gap = [
            a[2].min(b[2]),
            a[1].max(b[1]),
            a[0].max(b[0]),
            a[3].min(b[3]),
        ];
        return width(gap) <= 0.0
            || !text.iter().any(|t| {
                (!t.short || t.caption)
                    && x_overlap(gap, t.bounds) >= width(gap) * 0.7
                    && y_overlap(gap, t.bounds) > 0.0
            });
    }
    let (low, high) = (a[3].min(b[3]), a[1].max(b[1]));
    x_overlap(a, b) > width(a).min(width(b)) * 0.45
        && high - low < 62.0
        && !text_between(text, union(a, b), low, high)
}

fn group_panels(mut regions: Vec<Region>, text: &[TextBlock]) -> Vec<(Region, Option<usize>)> {
    // Limit matching work on pages with thousands of unrelated drawings.
    regions.sort_by(|a, b| {
        (width(b.bounds) * height(b.bounds)).total_cmp(&(width(a.bounds) * height(a.bounds)))
    });
    regions.truncate(256);
    let matches: Vec<_> = regions
        .iter()
        .map(|region| {
            text.iter()
                .filter(|t| t.caption)
                .filter_map(|t| {
                    caption_distance(text, t, region.bounds)
                        .map(|distance| (t.index, region.bounds[1] >= t.bounds[3] - 3.0, distance))
                })
                .min_by(|a, b| a.2.total_cmp(&b.2))
        })
        .collect();
    // A caption can sit above a figure or below it. Prefer the side with
    // the strongest match, so nearby figures on both sides stay separate.
    let mut sides = HashMap::new();
    for &(index, above, score) in matches.iter().flatten() {
        let best = sides.entry(index).or_insert((above, score));
        if score < best.1 {
            *best = (above, score);
        }
    }
    let mut captions: Vec<_> = matches
        .into_iter()
        .map(|candidate| {
            let (index, above, _) = candidate?;
            (sides[&index].0 == above).then_some(index)
        })
        .collect();
    // An upper row may be outside the caption search distance. Grow from
    // assigned panels through aligned neighbours with no prose in the gap.
    // Distinct directly matched captions retain ownership of their panels.
    let mut frontier: Vec<_> = captions
        .iter()
        .enumerate()
        .filter_map(|(index, caption)| caption.map(|_| index))
        .collect();
    let mut next = 0;
    while let Some(&seed) = frontier.get(next) {
        next += 1;
        let owner = captions[seed].expect("seed has a caption");
        let Some(label) = text.iter().find(|t| t.index == owner) else {
            continue;
        };
        let panel = regions[seed].bounds;
        for (other, caption) in captions.iter_mut().enumerate() {
            let candidate = regions[other].bounds;
            if caption.is_none()
                && adjacent_panels(panel, candidate, text)
                && y_overlap(label.bounds, union(panel, candidate)) <= 3.0
            {
                *caption = Some(owner);
                frontier.push(other);
            }
        }
    }

    // Supplementary figures may have no conventional label. Keep adjacent
    // tracks and panels together using the same gutter/prose constraints.
    let mut parents: Vec<_> = (0..regions.len()).collect();
    let mut owned = HashMap::new();
    for (index, region) in regions.iter().enumerate() {
        if let Some(caption) = captions[index] {
            parents[index] = *owned.entry(caption).or_insert(index);
            continue;
        }
        for (other, neighbour) in regions[..index].iter().enumerate() {
            if captions[other].is_none() && adjacent_panels(region.bounds, neighbour.bounds, text) {
                let a = root(&mut parents, index);
                let b = root(&mut parents, other);
                parents[a.max(b)] = a.min(b);
            }
        }
    }
    let mut grouped: Vec<Option<Region>> = (0..regions.len()).map(|_| None).collect();
    for (index, region) in regions.into_iter().enumerate() {
        let group = &mut grouped[root(&mut parents, index)];
        match group {
            Some(existing) => existing.merge(region),
            None => *group = Some(region),
        }
    }
    let mut figures: Vec<_> = grouped
        .into_iter()
        .zip(captions)
        .filter_map(|(region, caption)| {
            let region = region?;
            let graphic = region.detailed
                && (region.marks >= 2
                    || width(region.bounds) >= 40.0 && height(region.bounds) >= 35.0);
            (caption.is_some() || region.has_raster || graphic).then_some((region, caption))
        })
        .collect();
    figures.sort_by(|(a, _), (b, _)| {
        b.bounds[3]
            .total_cmp(&a.bounds[3])
            .then(a.bounds[0].total_cmp(&b.bounds[0]))
    });
    figures
}

struct PageRaster {
    pixels: RgbaImage,
    view: Rect,
    rotation: i32,
}

impl PageRaster {
    fn render(document: &PdfDocument, page: usize, view: Rect) -> Option<Self> {
        let rotation = document.get_page_rotation(page).ok()?;
        let mut options = RenderOptions::with_dpi(216).as_raw();
        options.render_annotations = false;
        options.max_output_pixels = MAX_RENDER_PIXELS;
        let image = match render_page(document, page, &options) {
            Ok(image) => image,
            Err(error) => {
                tracing::warn!(page, %error, "Rust PDF figure rendering failed");
                return None;
            }
        };
        let pixels = ImageBuffer::from_raw(image.width, image.height, image.data)?;
        Some(Self {
            pixels,
            view,
            rotation,
        })
    }

    fn png(&self, rect: Rect) -> Option<Vec<u8>> {
        // Normalize in PDF coordinates, then rotate into the rendered crop box.
        let [x0, y0, x1, y1] = self.view;
        let (nx0, ny0) = ((rect[0] - x0) / (x1 - x0), (rect[1] - y0) / (y1 - y0));
        let (nx1, ny1) = ((rect[2] - x0) / (x1 - x0), (rect[3] - y0) / (y1 - y0));
        let [left, top, right, bottom] = match self.rotation {
            90 => [ny0, nx0, ny1, nx1],
            180 => [1.0 - nx1, ny0, 1.0 - nx0, ny1],
            270 => [1.0 - ny1, 1.0 - nx1, 1.0 - ny0, 1.0 - nx0],
            _ => [nx0, 1.0 - ny1, nx1, 1.0 - ny0],
        };
        let (w, h) = self.pixels.dimensions();
        let x = (left * w as f32).floor() as u32;
        let y = (top * h as f32).floor() as u32;
        let right = ((right * w as f32).ceil() as u32).min(w);
        let bottom = ((bottom * h as f32).ceil() as u32).min(h);
        let (cw, ch) = (right.checked_sub(x)?, bottom.checked_sub(y)?);
        if cw == 0 || ch == 0 {
            return None;
        }
        let crop = image::imageops::crop_imm(&self.pixels, x, y, cw, ch).to_image();
        if crop.pixels().all(|p| p.0[..3].iter().all(|&v| v >= 250)) {
            return None;
        }
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(crop.as_raw(), cw, ch, image::ExtendedColorType::Rgba8)
            .ok()?;
        Some(png)
    }
}

#[derive(Default)]
pub(super) struct Figures {
    pub(super) images: Vec<ExtractedImage>,
    bytes: usize,
    rendered_pages: usize,
}

impl Figures {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn append_page(
        &mut self,
        document: &PdfDocument,
        page: usize,
        view: Rect,
        blocks: &mut Vec<Value>,
        start: usize,
        paragraphs: &mut Vec<String>,
        paragraph_start: usize,
        export: bool,
    ) {
        let rasters = document.extract_images(page).unwrap_or_default();
        let mut marks: Vec<_> = rasters
            .iter()
            .enumerate()
            .filter_map(|(index, image)| {
                Some(Mark {
                    bounds: super::clipped(image.bbox()?, view)?,
                    raster: Some(index),
                    detail: true,
                })
            })
            .collect();
        marks.extend(path_marks(document, page, view));
        let text: Vec<_> = blocks[start..]
            .iter()
            .enumerate()
            .filter_map(|(index, node)| {
                Some(TextBlock {
                    index,
                    bounds: block_bounds(node)?,
                    caption: starts_caption(&paragraphs[paragraph_start + index]),
                    short: paragraphs[paragraph_start + index].chars().count() <= 32,
                })
            })
            .collect();
        let regions = group_panels(components(marks, view), &text);
        let text_count = paragraphs.len() - paragraph_start;
        let mut links = Vec::new();
        let mut raster = None;
        for (region, caption) in regions {
            let bounds = if region.raster.is_some() {
                region.bounds
            } else {
                crop_bounds(region.bounds, caption, &text, view)
            };
            let mut node = json!({"type": "image", "content": [], "anchor": {"pageRects": [page_rect(page, bounds)]}});
            if let Some(index) = caption {
                let figure = blocks.len();
                let caption = start + index;
                blocks[caption]["type"] = json!("caption");
                blocks[caption]["refs"] = json!([[figure]]);
                node["backRefs"] = json!([[caption]]);
            }
            let can_export =
                export && self.images.len() < MAX_EXTRACTED_IMAGES && self.bytes < MAX_IMAGE_TOTAL;
            if can_export {
                let data = if let Some(index) = region.raster {
                    let image = &rasters[index];
                    (u64::from(image.width()) * u64::from(image.height()) <= 16_000_000)
                        .then(|| image.to_png_bytes().ok())
                        .flatten()
                } else {
                    if raster.is_none() && self.rendered_pages < MAX_RENDERED_PAGES {
                        self.rendered_pages += 1;
                        raster = Some(PageRaster::render(document, page, view));
                    }
                    raster
                        .as_ref()
                        .and_then(|r| r.as_ref())
                        .and_then(|r| r.png(bounds))
                };
                if let Some(name) = data.and_then(|bytes| self.store(bytes)) {
                    let index = caption
                        .or_else(|| {
                            text.iter()
                                .filter_map(|t| {
                                    let gap = bounds[1] - t.bounds[3];
                                    (x_overlap(t.bounds, bounds) > 0.0
                                        && (-3.0..=90.0).contains(&gap))
                                    .then_some((t.index, gap.abs()))
                                })
                                .min_by(|a, b| a.1.total_cmp(&b.1))
                                .map(|(index, _)| index)
                        })
                        .unwrap_or(text_count);
                    links.push((index, format!("![PDF page {}](images/{name})", page + 1)));
                    node["imageRef"] = json!(name);
                }
            }
            blocks.push(node);
        }
        links.sort_by_key(|(index, _)| *index);
        for (index, link) in links.into_iter().rev() {
            paragraphs.insert(paragraph_start + index, link);
        }
    }

    fn store(&mut self, data: Vec<u8>) -> Option<String> {
        if data.is_empty() || data.len() > MAX_IMAGE_BYTES {
            return None;
        }
        let hash = format!("{:x}", Sha256::digest(&data));
        let name = format!("z-{}.png", &hash[..16]);
        if !self.images.iter().any(|image| image.name == name) {
            if self.bytes + data.len() > MAX_IMAGE_TOTAL {
                return None;
            }
            self.bytes += data.len();
            self.images.push(ExtractedImage {
                name: name.clone(),
                data,
            });
        }
        Some(name)
    }
}

fn crop_bounds(rect: Rect, caption: Option<usize>, text: &[TextBlock], view: Rect) -> Rect {
    let mut bounds = pad(rect, 4.0);
    // Short nearby text includes axis ticks and panel letters. Use the
    // original rectangle for the distance test so labels cannot chain.
    let around = pad(rect, 16.0);
    for t in text {
        if t.short
            && !t.caption
            && x_overlap(around, t.bounds) > 0.0
            && y_overlap(around, t.bounds) > 0.0
        {
            bounds = union(bounds, pad(t.bounds, 2.0));
        }
    }
    if let Some(t) = text.iter().find(|t| Some(t.index) == caption) {
        if rect[1] >= t.bounds[3] - 3.0 {
            bounds[1] = bounds[1].max(t.bounds[3].min(rect[1]));
        } else {
            bounds[3] = bounds[3].min(t.bounds[1].max(rect[3]));
        }
    }
    clip(bounds, view).unwrap_or(rect)
}

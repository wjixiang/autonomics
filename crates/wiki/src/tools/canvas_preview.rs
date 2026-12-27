//! Render a saved document in an isolated Chromium profile without gateway access.
use std::{process::Stdio, sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd, html};
use research_tools::{
    ToolResult, ToolResultBlock, tool,
    tools::{ToolError, ToolFunction},
};
use serde_json::{Value, json};
use tokio::{process::Command, sync::Semaphore};

use super::{cell_preview, parse_entry_id, resolve_entry, svc_err, tool_err, validation};
use crate::{
    cells::{Cell, CellBody},
    service::{CellDocument, WikiHandle},
};

#[derive(serde::Deserialize, serde::Serialize, schemars::JsonSchema)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct CanvasRegion {
    /// Left in canvas pixels (may be negative).
    pub x: f64,
    /// Top in canvas pixels (may be negative).
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Default)]
pub struct CanvasPreviewOptions {
    /// Omit to fit all visible cards and edges.
    pub region: Option<CanvasRegion>,
    /// Output PNG width, 256–2048 (default 1600).
    pub width: Option<u32>,
    /// Output PNG height, 256–2048 (default 1000).
    pub height: Option<u32>,
}

#[tool(
    name = "wiki_preview_canvas",
    description = "Return a PNG of the saved Wiki canvas and its canvas-coordinate bounds. Omit region to fit all visible cards and edges. Pass region to crop exactly, preserving aspect ratio with padding. Static preview: interactive cells and drawings show summaries. Use wiki_get for IDs and coordinates."
)]
pub struct WikiPreviewCanvasInput {
    #[desc = "Entry UUID, as an alternative to title"]
    pub id: Option<String>,
    #[desc = "Exact entry title"]
    pub title: Option<String>,
    #[desc = "Optional canvas rectangle {x,y,width,height} in world pixels, with positive dimensions"]
    pub region: Option<CanvasRegion>,
    #[desc = "PNG width in pixels, 256–2048, default 1600"]
    pub width: Option<u32>,
    #[desc = "PNG height in pixels, 256–2048, default 1000"]
    pub height: Option<u32>,
}

pub struct WikiPreviewCanvasTool {
    pub handle: Arc<WikiHandle>,
}

#[async_trait]
impl ToolFunction for WikiPreviewCanvasTool {
    type Input = WikiPreviewCanvasInput;

    async fn run(&self, input: Self::Input) -> Result<ToolResult, ToolError> {
        let entry = resolve_entry(&self.handle, input.id, input.title).await?;
        let document = self
            .handle
            .get_cell_document(parse_entry_id(&entry.id)?)
            .await
            .map_err(tool_err)?;
        let (png, info) = preview_canvas(
            &self.handle,
            document,
            CanvasPreviewOptions {
                region: input.region,
                width: input.width,
                height: input.height,
            },
        )
        .await?;
        Ok(ToolResult::with_blocks(vec![
            ToolResultBlock::text(info.to_string()),
            ToolResultBlock::image_base64("image/png", STANDARD.encode(png)),
        ]))
    }
}

fn markdown(source: &str) -> String {
    let events = Parser::new_ext(
        source,
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH,
    )
    .filter(|event| {
        !matches!(
            event,
            Event::Html(_)
                | Event::InlineHtml(_)
                | Event::Start(Tag::Link { .. } | Tag::Image { .. })
                | Event::End(TagEnd::Link | TagEnd::Image)
        )
    });
    let mut out = String::new();
    html::push_html(&mut out, events);
    out
}

impl CanvasPreviewOptions {
    pub fn dimensions(&self) -> Result<(u32, u32), &'static str> {
        let width = self.width.unwrap_or(1600);
        let height = self.height.unwrap_or(1000);
        if !(256..=2048).contains(&width) || !(256..=2048).contains(&height) {
            return Err("PNG width and height must be 256–2048");
        }
        if let Some(r) = &self.region
            && !(r.x.abs() <= 1e7
                && r.y.abs() <= 1e7
                && (1.0..=1e7).contains(&r.width)
                && (1.0..=1e7).contains(&r.height))
        {
            return Err("region requires |x|, |y| <= 10000000 and width, height in 1–10000000");
        }
        Ok((width, height))
    }
}

static RENDERS: Semaphore = Semaphore::const_new(2);

pub async fn preview_canvas(
    handle: &WikiHandle,
    mut document: CellDocument,
    options: CanvasPreviewOptions,
) -> Result<(Vec<u8>, Value), ToolError> {
    let (width, height) = options.dimensions().map_err(validation)?;
    let _permit = RENDERS
        .try_acquire()
        .map_err(|_| svc_err("Canvas renderer busy, retry shortly"))?;
    let entry = document.entry;
    if document.cells.is_empty() && !entry.content.trim().is_empty() {
        document.cells.push(Cell {
            id: String::new(),
            title: String::new(),
            position: 0,
            kind: "md".into(),
            content: entry.content,
            stored: false,
            layout: Default::default(),
        });
    }
    let mut cells = Vec::new();
    let mut image_budget = 16 * 1024 * 1024;
    for cell in document.cells.iter().filter(|c| !c.stored) {
        let body = CellBody::parse(&cell.kind, &cell.content).map_err(svc_err)?;
        let mut item = json!({
            "id": cell.id, "kind": cell.kind, "title": cell.title,
            "layout": cell.layout, "summary": cell_preview(&body),
        });
        if !cell.layout.collapsed {
            match body {
                CellBody::Md(text) | CellBody::Note(text) => item["html"] = markdown(&text).into(),
                CellBody::Plan(plan) => {
                    let mut text = plan.notes;
                    for step in plan.steps {
                        text.push_str(&format!("\n- {}", step.title));
                    }
                    item["html"] = markdown(&text).into();
                }
                CellBody::Image(img) if image_budget > 0 => {
                    let owner = if img.entry_id.is_empty() {
                        &entry.id
                    } else {
                        &img.entry_id
                    };
                    if let (Ok(owner), Ok(id)) = (owner.parse(), img.attachment_id.parse())
                        && let Ok((meta, data)) = handle.get_attachment(owner, id).await
                        && matches!(
                            meta.mime.as_str(),
                            "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                        )
                        && data.len() <= image_budget
                    {
                        image_budget -= data.len();
                        item["image"] =
                            format!("data:{};base64,{}", meta.mime, STANDARD.encode(data)).into();
                    }
                }
                _ => {}
            }
        }
        cells.push(item);
    }
    let payload = json!({"cells": cells, "edges": document.edges, "region": options.region, "width":width,"height":height});
    let (png, mut info) = screenshot(payload, width, height).await?;
    info["id"] = entry.id.into();
    info["revision"] = document.revision.into();
    Ok((png, info))
}

async fn screenshot(
    payload: Value,
    width: u32,
    height: u32,
) -> Result<(Vec<u8>, Value), ToolError> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let dir = builder.tempdir().map_err(svc_err)?;
    let page = dir.path().join("index.html");
    let png = dir.path().join("preview.png");
    let html = format!(
        r#"<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-preview'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'">
<style>{}
:root{{--background:#f8fafc;--card:white;--foreground:#172033;--card-foreground:var(--foreground);--border:#cbd5e1;--muted-foreground:#475569}}
*{{box-sizing:border-box;transition:none!important}}
body{{margin:0;overflow:hidden;font:16px/1.5 system-ui;color:var(--foreground)}}
.wiki-canvas-preview-body{{padding:14px 18px;overflow:hidden;overflow-wrap:anywhere;white-space:normal}}
.wiki-canvas-preview-body>:first-child{{margin-top:0}}
.wiki-canvas-preview-body>:last-child{{margin-bottom:0}}
pre{{white-space:pre-wrap;background:#f1f5f9;padding:8px}}
table{{border-collapse:collapse}} td,th{{border:1px solid var(--border);padding:4px}}
img{{display:block;width:100%;max-height:100%;object-fit:contain}}
</style><body><script type="application/json" id="data">{}</script><script nonce="preview">{}</script>"#,
        include_str!("../../../../apps/gui/src/features/wiki/canvas/wiki-canvas.css"),
        payload.to_string().replace('<', "\\u003c"),
        include_str!("../../assets/canvas-preview.js"),
    );
    std::fs::write(&page, html).map_err(svc_err)?;
    let browsers = std::env::var("AUTONOMICS_CHROMIUM").map_or_else(
        |_| {
            vec![
                "chromium".into(),
                "google-chrome".into(),
                "chromium-browser".into(),
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into(),
                "msedge.exe".into(),
            ]
        },
        |path| vec![path],
    );
    for browser in browsers {
        let mut cmd = Command::new(browser);
        cmd.kill_on_drop(true)
            .stderr(Stdio::null())
            .args([
                "--headless",
                "--disable-background-networking",
                "--no-first-run",
                "--disable-extensions",
                "--force-device-scale-factor=1",
                "--dump-dom",
            ])
            .arg(format!(
                "--user-data-dir={}",
                dir.path().join("profile").display()
            ))
            .arg(format!("--window-size={width},{height}"))
            .arg(format!("--screenshot={}", png.display()))
            .arg(&page);
        let output = match tokio::time::timeout(Duration::from_secs(15), cmd.output()).await {
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(result) => result.map_err(svc_err)?,
            Err(_) => return Err(ToolError::Timeout { seconds: 15 }),
        };
        // Reject browser error pages and incomplete renders instead of returning a blank PNG.
        let dom = String::from_utf8_lossy(&output.stdout);
        let info = dom
            .split_once("<title>")
            .and_then(|(_, rest)| rest.split_once("</title>"))
            .and_then(|(title, _)| serde_json::from_str::<Value>(title).ok())
            .filter(|v| {
                output.status.success()
                    && v["width"] == width
                    && v["height"] == height
                    && v["scale"].is_number()
            })
            .ok_or_else(|| svc_err("Chromium failed to render Wiki canvas"))?;
        return Ok((std::fs::read(png).map_err(svc_err)?, info));
    }
    Err(svc_err(
        "Install Chromium or set AUTONOMICS_CHROMIUM to its executable path",
    ))
}

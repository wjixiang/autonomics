// Offline, read-only renderer. No workbench, session mounts or demo execution.
import type { CanvasEdge, WikiCell } from "../wiki-api";
import { resolveCellRects } from "./auto-layout";
import { computeEdgeGeometry } from "./edge-geometry";
import { cellKey, colorToCss, defaultNodeDimensions, rectToBBox, type Rect } from "./types";

type PreviewCell = WikiCell & { summary: string; html?: string; image?: string };
type Preview = { width: number; height: number; cells: PreviewCell[]; edges: CanvasEdge[]; region?: Rect };

function element(parent: Element, name: string, text = "") {
  const node = document.createElement("div");
  node.className = "wiki-canvas-" + name;
  node.textContent = text;
  parent.append(node);
  return node;
}

function svg(parent: Element, tag: string, name: string) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  node.classList.add("wiki-canvas-" + name);
  parent.append(node);
  return node;
}

function render({ cells, edges, region, width: outputWidth, height: outputHeight }: Preview) {
  // Chromium's window during load can be smaller than the eventual screenshot.
  document.body.style.width = outputWidth + "px";
  document.body.style.height = outputHeight + "px";
  const frame = element(document.body, "wrapper mod-readonly");
  const stage = element(frame, "stage");
  const initial = resolveCellRects(cells, new Map());
  const nodes = new Map<string, HTMLElement>();
  const heights = new Map<string, number>();
  cells.forEach((cell, index) => {
    const key = cellKey(cell, index);
    const rect = initial.get(key);
    if (!rect) return;
    const layout = cell.layout ?? {};
    const group = cell.kind === "group";
    const node = element(stage, "node");
    nodes.set(key, node);
    node.style.width = rect.width + "px";
    node.style.zIndex = String(group ? -1 : 2 + (layout.z_index ?? 0));
    const accent = colorToCss(layout.color);
    if (accent) {
      node.style.setProperty("--wiki-canvas-node-color", accent);
      node.classList.add("is-themed");
    }
    if (group) node.classList.add("is-group");
    if (cell.kind === "note") node.classList.add("is-note");
    element(node, group ? "group-label" : "node-label", group ? cell.summary : cell.title || cell.kind);
    const box = element(node, "node-container");
    if (layout.height != null || layout.collapsed || defaultNodeDimensions(cell.kind).fixedHeight) {
      node.style.height = rect.height + "px";
    }
    if (group) return;
    const body = element(box, "preview-body");
    if (layout.collapsed) {
      body.textContent = cell.summary;
    } else if (cell.html !== undefined) {
      // Generated from Markdown with raw HTML, images and links stripped in Rust.
      body.innerHTML = cell.html;
    } else if (cell.image) {
      const image = new Image();
      image.src = cell.image;
      body.append(image);
    } else {
      body.textContent = cell.summary;
    }
  });

  // Measure only after all images have loaded, then place unpositioned cells again.
  window.addEventListener("load", () => {
    for (const [key, node] of nodes) heights.set(key, node.offsetHeight);
    const rects = resolveCellRects(cells, heights);
    for (const [key, rect] of rects) {
      nodes.get(key)!.style.transform = `translate(${rect.x}px,${rect.y}px)`;
    }
    const lines = svg(stage, "svg", "edges");
    for (const edge of edges) {
      const from = rects.get(edge.from_cell_id);
      const to = rects.get(edge.to_cell_id);
      if (!from || !to) continue;
      const geom = computeEdgeGeometry(rectToBBox(from), edge.from_side, edge.from_end,
        rectToBBox(to), edge.to_side, edge.to_end, edge.style);
      const layer = svg(lines, "g", "edge-group");
      const accent = colorToCss(edge.color);
      if (accent) layer.style.setProperty("--wiki-canvas-edge-color", accent);
      svg(layer, "path", "edge-line").setAttribute("d", geom.pathD);
      for (const arrow of [geom.fromArrow, geom.toArrow]) {
        if (!arrow) continue;
        const end = svg(layer, "g", "edge-end");
        end.setAttribute("transform", `translate(${arrow.point.x} ${arrow.point.y}) rotate(${arrow.angle})`);
        svg(end, "polygon", "edge-arrow").setAttribute("points", "0,0 6.5,10.4 -6.5,10.4");
      }
      if (edge.label) {
        const wrap = element(stage, "edge-label-wrap");
        wrap.style.transform = `translate(${geom.midpoint.x}px,${geom.midpoint.y}px)`;
        element(wrap, "edge-label", edge.label);
      }
    }

    let bounds = region;
    if (!bounds && nodes.size) {
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (const item of stage.querySelectorAll(".wiki-canvas-node, .wiki-canvas-node-label, .wiki-canvas-group-label, path, polygon, .wiki-canvas-edge-label")) {
        const box = item.getBoundingClientRect();
        left = Math.min(left, box.left);
        top = Math.min(top, box.top);
        right = Math.max(right, box.right);
        bottom = Math.max(bottom, box.bottom);
      }
      bounds = { x: left - 24, y: top - 24, width: right - left + 48, height: bottom - top + 48 };
    }
    bounds ??= { x: 0, y: 0, width: outputWidth, height: outputHeight };
    const { x, y, width, height } = bounds;
    const scale = Math.min(outputWidth / width, outputHeight / height);
    // Clip before centering so letterboxing never exposes neighboring cards.
    const w = width * scale, h = height * scale;
    Object.assign(frame.style, { width: w + "px", height: h + "px",
      left: (outputWidth - w) / 2 + "px", top: (outputHeight - h) / 2 + "px",
      backgroundImage: "radial-gradient(var(--wiki-canvas-dot) 1px, transparent 1px)",
      backgroundSize: "20px 20px" });
    stage.style.transform = `scale(${scale}) translate(${-x}px,${-y}px)`;
    if (!nodes.size) element(frame, "preview-body", "Empty canvas");
    document.title = JSON.stringify({ bounds, scale, cells: nodes.size, width: outputWidth, height: outputHeight });
  });
}

const data = document.getElementById("data")!;
render(JSON.parse(data.textContent!));
data.remove();

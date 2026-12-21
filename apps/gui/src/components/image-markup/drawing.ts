export type Point = { x: number; y: number };
type Shape = "pen" | "highlight" | "arrow" | "rectangle" | "ellipse";
export type Mark = {
  kind: Shape | "note" | "text";
  points: Point[];
  color: string;
  text?: string;
  number?: number;
  selector?: string;
  weight?: number;
};
export type ImageSize = { width: number; height: number };

// Bound the drawing buffer independently of the displayed zoom.
export function markupSize(natural: ImageSize): ImageSize {
  const ratio = Math.min(1, 2048 / Math.max(natural.width, natural.height));
  return {
    width: Math.max(1, Math.round(natural.width * ratio)),
    height: Math.max(1, Math.round(natural.height * ratio)),
  };
}

function trace(mark: Mark, unit: number) {
  const start = mark.points[0];
  const end = mark.points.at(-1)!;
  const path = new Path2D();
  path.moveTo(start.x, start.y);
  switch (mark.kind) {
    case "pen":
    case "highlight":
      for (const point of mark.points) path.lineTo(point.x, point.y);
      if (mark.points.length === 1) path.lineTo(start.x + 0.01, start.y);
      break;
    case "arrow": {
      path.lineTo(end.x, end.y);
      const angle = Math.atan2(end.y - start.y, end.x - start.x);
      const length = Math.min(unit * 4, Math.hypot(end.x - start.x, end.y - start.y) * 0.5);
      for (const offset of [-0.55, 0.55]) {
        path.moveTo(end.x, end.y);
        path.lineTo(end.x - length * Math.cos(angle + offset), end.y - length * Math.sin(angle + offset));
      }
      break;
    }
    case "rectangle":
      path.rect(start.x, start.y, end.x - start.x, end.y - start.y);
      break;
    case "ellipse":
      path.ellipse(
        (start.x + end.x) / 2, (start.y + end.y) / 2,
        Math.abs(end.x - start.x) / 2, Math.abs(end.y - start.y) / 2, 0, 0, 2 * Math.PI,
      );
      break;
  }
  return path;
}

function markUnit(size: ImageSize) {
  return Math.max(0.5, Math.max(size.width, size.height) / 230);
}

function labelBounds(ctx: CanvasRenderingContext2D, mark: Mark, unit: number, size: ImageSize) {
  ctx.font = `600 ${unit * 4}px system-ui, sans-serif`;
  const { x, y } = mark.points[0];
  const width = Math.min(size.width, ctx.measureText(mark.text ?? "").width + 2 * unit);
  const height = 6 * unit;
  return { x: Math.max(0, Math.min(x, size.width - width)), y: Math.max(0, Math.min(y, size.height - height)), width, height };
}

export function pinCenter(mark: Mark, size: ImageSize) {
  const radius = Math.min(size.width / 2, size.height / 2, Math.max(8, 3 * markUnit(size)));

  return {
    radius,
    x: Math.max(radius, Math.min(mark.points[0].x, size.width - radius)),
    y: Math.max(radius, Math.min(mark.points[0].y, size.height - radius)),
  };
}

export function drawMarks(ctx: CanvasRenderingContext2D, marks: Mark[], size: ImageSize, selected?: Mark) {
  const base = markUnit(size);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const mark of marks) {
    const unit = base * (mark.weight ?? 1);
    ctx.save();
    ctx.fillStyle = mark.color;
    ctx.strokeStyle = mark.color;
    if (mark.kind === "note") {
      const [a, b] = mark.points;
      if (b) {
        ctx.globalAlpha = 0.15;
        ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
        ctx.globalAlpha = 1;
        ctx.lineWidth = Math.max(1, unit * 0.65);
        ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
      }
      const { x, y, radius } = pinCenter(mark, size);
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, 2 * Math.PI);
      ctx.fill();
      ctx.strokeStyle = "white";
      ctx.lineWidth = radius * 0.16;
      ctx.stroke();
      ctx.fillStyle = "white";
      ctx.shadowColor = "#0009";
      ctx.shadowBlur = radius / 4;
      ctx.font = `700 ${radius}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(mark.number), x, y, radius * 1.7);
    } else if (mark.kind === "text") {
      const box = labelBounds(ctx, mark, unit, size);
      ctx.fillStyle = "#15161c";
      ctx.fillRect(box.x, box.y, box.width, box.height);
      ctx.fillStyle = mark.color;
      ctx.textBaseline = "middle";
      ctx.fillText(mark.text ?? "", box.x + unit, box.y + box.height / 2, Math.max(1, box.width - 2 * unit));
    } else {
      const highlight = mark.kind === "highlight";
      ctx.lineWidth = unit * (highlight ? 5 : 1.15);
      ctx.globalAlpha = highlight ? 0.4 : 1;
      if (!highlight) {
        ctx.shadowColor = "#000a";
        ctx.shadowBlur = unit * 0.75;
      }
      ctx.stroke(trace(mark, unit));
    }
    if (mark === selected) {
      ctx.globalAlpha = 1;
      ctx.shadowColor = "#000";
      ctx.shadowBlur = unit;
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = unit * 0.7;
      ctx.setLineDash([unit * 1.5, unit]);
      if (mark.kind === "note") {
        const center = pinCenter(mark, size);
        ctx.beginPath();
        ctx.arc(center.x, center.y, center.radius + unit, 0, 2 * Math.PI);
        ctx.stroke();
      } else if (mark.kind === "text") {
        const box = labelBounds(ctx, mark, unit, size);
        ctx.strokeRect(box.x, box.y, box.width, box.height);
      } else {
        ctx.stroke(trace(mark, unit));
      }
    }
    ctx.restore();
  }
}

// Notes have their own DOM hit targets, independent of canvas resolution.
export function hitDrawing(ctx: CanvasRenderingContext2D, marks: Mark[], point: Point, size: ImageSize) {
  const base = markUnit(size);
  ctx.save();
  ctx.lineCap = "round";
  const contains = (mark: Mark) => {
    if (mark.kind === "note") return false;
    const unit = base * (mark.weight ?? 1);
    ctx.lineWidth = Math.max(6 * base, 5 * unit);
    if (mark.kind === "text") {
      const box = labelBounds(ctx, mark, unit, size);
      return point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height;
    }
    return ctx.isPointInStroke(trace(mark, unit), point.x, point.y);
  };
  let index = marks.length - 1;
  while (index >= 0 && !contains(marks[index])) index--;
  ctx.restore();
  return index;
}

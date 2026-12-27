import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Network } from "lucide-react";
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationNodeDatum } from "d3";
import type { EntrySummary } from "./wiki-types";
import type { WikiEdge } from "./global-graph";

type Point = SimulationNodeDatum & { id: string; title: string; degree: number };

function layout(entries: EntrySummary[], edges: WikiEdge[]) {
  const degree = new Map<string, number>();
  for (const { source, target } of edges) {
    degree.set(source, (degree.get(source) ?? 0) + 1);
    degree.set(target, (degree.get(target) ?? 0) + 1);
  }
  // Bound the preview's work and keep endpoints together, even for a star graph.
  const ranked = [...edges].sort((a, b) =>
    degree.get(b.source)! + degree.get(b.target)! - degree.get(a.source)! - degree.get(a.target)!);
  const ids = new Set<string>();
  for (const edge of ranked) {
    if (ids.size === 79 && !ids.has(edge.source) && !ids.has(edge.target)) continue;
    ids.add(edge.source);
    ids.add(edge.target);
    if (ids.size === 80) break;
  }
  const nodes: Point[] = entries.filter(entry => ids.has(entry.id))
    .map(({ id, title }) => ({ id, title, degree: degree.get(id)! }))
    .sort((a, b) => b.degree - a.degree);
  const links = ranked.filter(edge => ids.has(edge.source) && ids.has(edge.target)).slice(0, 160);
  const points = new Map(nodes.map(node => [node.id, node]));
  const lines = links.map(edge => ({ source: points.get(edge.source)!, target: points.get(edge.target)! }));
  forceSimulation(nodes).stop()
    .force("link", forceLink<Point, typeof lines[number]>(lines).distance(44))
    .force("charge", forceManyBody().strength(-90))
    .force("x", forceX().strength(0.045))
    .force("y", forceY().strength(0.36))
    .force("collision", forceCollide(9))
    .tick(90);
  const width = Math.max(90, ...nodes.map(n => Math.abs(n.x!)));
  const height = Math.max(60, ...nodes.map(n => Math.abs(n.y!)));
  for (const node of nodes) {
    node.x = 340 + node.x! * 308 / width;
    node.y = 127 + node.y! * 102 / height;
  }
  const labels: Array<{ id: string; title: string; x: number; y: number }> = [];
  for (const node of nodes) {
    if (labels.length >= 4) break;
    const x = Math.max(78, Math.min(602, node.x!));
    const y = node.y! + 22;
    if (labels.some(other => Math.abs(other.x - x) < 150 && Math.abs(other.y - y) < 26)) continue;
    const title = Array.from(node.title);
    labels.push({ id: node.id, x, y, title: title.length > 12 ? title.slice(0, 11).join("") + "…" : node.title });
  }
  return { nodes, lines, labels };
}

export function GraphPreview({ entries, edges, onOpen }: {
  entries: EntrySummary[];
  edges: WikiEdge[] | null;
  onOpen: () => void;
}) {
  const { t } = useTranslation("wiki");
  const graph = useMemo(() => edges?.length ? layout(entries, edges) : null, [entries, edges]);
  return (
    <button type="button" aria-label={t("graph.openFull")} onClick={onOpen}
      className="group @container flex w-full flex-col overflow-hidden rounded-xl border bg-card text-left transition-colors hover:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary">
      <span className="flex w-full items-center gap-2 px-4 pt-4 text-sm font-semibold">
        <Network className="size-4 text-chart-1" />{t("graph.global")}
        {edges && <span className="hidden text-xs font-normal text-muted-foreground @min-[410px]:inline">
          {t("graph.stats", { entries: entries.length, links: edges.length })}
        </span>}
        <span className="ml-auto flex items-center gap-1 text-xs font-normal text-muted-foreground group-hover:text-primary">
          {t("graph.openFull")}<ArrowUpRight className="size-3.5" />
        </span>
      </span>
      {graph ? (
        <svg viewBox="0 0 680 265" aria-hidden className="my-auto w-full max-h-52">
          <g className="wiki-graph-links" stroke="var(--chart-1)" strokeOpacity=".34">
            {graph.lines.map(({ source, target }, index) => (
              <line key={index} x1={source.x} y1={source.y} x2={target.x} y2={target.y} />
            ))}
          </g>
          {graph.nodes.map(node => (
            <circle key={node.id} cx={node.x} cy={node.y} r={Math.min(8, 2 + Math.sqrt(node.degree))}
              fill={node.degree > 4 ? "var(--chart-3)" : "var(--chart-1)"} stroke="var(--card)" />
          ))}
          {graph.labels.map(node => (
            <text key={node.id} x={node.x} y={node.y} textAnchor="middle"
              fill="var(--foreground)" fontSize="14" stroke="var(--card)" strokeWidth="4" paintOrder="stroke">
              {node.title}
            </text>
          ))}
        </svg>
      ) : (
        <span className="my-auto self-center p-6 text-xs text-muted-foreground">{t(edges ? "graph.noGlobalLinks" : "graph.unavailable")}</span>
      )}
    </button>
  );
}

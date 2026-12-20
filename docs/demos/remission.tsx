import { useLayoutEffect, useRef, useState } from "react";
import { area, curveStepAfter, line, scaleLinear } from "d3";

// MASS::gehan, 21 matched pairs. Each row is [week, remission endings, censored].
// https://stat.ethz.ch/R-manual/R-devel/library/MASS/html/gehan.html
const groups = [
  {
    label: "Control", color: "#ffbb73",
    counts: [
      [1,2,0], [2,2,0], [3,1,0], [4,2,0], [5,2,0], [8,4,0],
      [11,2,0], [12,2,0], [15,1,0], [17,1,0], [22,1,0], [23,1,0],
    ],
  },
  {
    label: "6-MP", color: "#51e7ea",
    counts: [
      [6,3,1], [7,1,0], [9,0,1], [10,1,1], [11,0,1], [13,1,0], [16,1,0],
      [17,0,1], [19,0,1], [20,0,1], [22,1,0], [23,1,0], [25,0,1], [32,0,2],
      [34,0,1], [35,0,1],
    ],
  },
];

type Point = { week: number; risk: number; probability: number; censored: number };
const series = groups.map(({ label, color, counts }) => {
  let risk = counts.reduce((total, [, d, c]) => total + d + c, 0);
  let probability = 1;
  const points: Point[] = [];
  for (let week = 0; week <= counts[counts.length - 1][0]; week++) {
    const [, events, censored] = counts.find(row => row[0] === week) ?? [week, 0, 0];
    // Count everyone still under observation just before this week's events.
    probability *= 1 - events / risk;
    points.push({ week, risk, probability, censored });
    risk -= events + censored;
  }
  return { label, color, points };
});
const y = scaleLinear([0, 1], [163, 13]);
const weeks = Array.from({ length: 36 }, (_, i) => i);

export default function Remission() {
  const zh = navigator.language.startsWith("zh");
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(440);
  const [marked, mark] = useState(true);
  const [week, select] = useState(12);
  const [hover, preview] = useState<number | null>(null);
  const current = hover ?? week;
  useLayoutEffect(() => {
    const el = container.current!;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    setWidth(el.clientWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const x = scaleLinear([0, 35], [41, width - 16]);
  const trace = line<Point>().x(p => x(p.week)).y(p => y(p.probability)).curve(curveStepAfter);
  const fill = area<Point>().x(p => x(p.week)).y0(y(0)).y1(p => y(p.probability)).curve(curveStepAfter);
  const atWeek = (t: number) => zh ? "第 " + t + " 周" : "Week " + t;
  return (
    <section data-remission="" style={{
      background: "linear-gradient(126deg,#142539,#0d1829 74%)", color: "#eef6ff",
      padding: "12px 16px", userSelect: "none", font: "13px/1.25 system-ui, sans-serif",
      fontVariantNumeric: "tabular-nums",
    }}>
      <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", height: 39 }}>
        <div>
          <div style={{ fontSize: 16, letterSpacing: "-.02em", fontWeight: 660 }}>
            {zh ? "白血病缓解持续时间" : "Leukemia remission"}
          </div>
          <div style={{ marginTop: 3, fontSize: 11.5, color: "#adc0d7" }}>Kaplan–Meier · MASS::gehan · n = 42</div>
        </div>
        <button data-censor="" type="button" aria-pressed={marked} onClick={() => mark(!marked)}
          style={{
            display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", font: "600 12px system-ui",
            color: marked ? "#92f3f1" : "#afc3dc", background: marked ? "#184050" : "#101c30",
            border: "1px solid " + (marked ? "#2a6572" : "#314358"), borderRadius: 7, cursor: "pointer",
          }}>
          <svg width="13" height="13" aria-hidden="true"><path d="M1 6.5H12M6.5 1V12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
          {zh ? "删失标记" : "Censor marks"}
        </button>
      </header>
      <div ref={container} style={{ margin: "8px 0 9px", position: "relative", height: 194 }}>
        <svg width="100%" height="194" role="img"
          aria-label={zh ? "两组仍处于缓解状态的估计概率，横轴为随访周数" : "Estimated probability of remaining in remission by week of follow-up"}>
          {[0, 25, 50, 75, 100].map(value => (
            <g key={value}>
              <text x="32" y={y(value / 100) + 4} textAnchor="end" fontSize="11" fill="#a9bfd6">{value}%</text>
              <line x1={x(0)} x2={x(35)} y1={y(value / 100)} y2={y(value / 100)}
                stroke="#345069" strokeDasharray={value ? "3 4" : undefined} opacity=".8" />
            </g>
          ))}
          <line x1={x(current)} x2={x(current)} y1="5" y2="170" stroke="#bdd0df" strokeOpacity=".62" strokeDasharray="3 4" />
          {series.map(({ label, color, points }, i) => (
            <g key={label}>
              <linearGradient id={"km" + i} x1="0" y1="0" x2="0" y2="1">
                <stop stopColor={color} stopOpacity=".19" />
                <stop offset="100%" stopColor={color} stopOpacity=".008" />
              </linearGradient>
              <path d={fill(points) ?? ""} fill={"url(#km" + i + ")"} />
              <path data-curve={label} d={trace(points) ?? ""} fill="none" stroke={color} strokeWidth="2.3" />
              {marked && points.filter(p => p.censored).map(p => (
                <g key={p.week} data-censored={p.week} transform={"translate(" + x(p.week) + "," + y(p.probability) + ")"}>
                  <path d="M-4 0H4M0 -4V4" stroke="#0b2637" strokeWidth="4.8" strokeLinecap="round" />
                  <path d="M-4 0H4M0 -4V4" stroke="#a7fffb" strokeWidth="2" strokeLinecap="round" />
                  {p.censored > 1 && <text x="0" y="-10" fill="#a7fffb" textAnchor="middle" fontSize="11">×{p.censored}</text>}
                </g>
              ))}
              {points[current] && (
                <g transform={"translate(" + x(current) + "," + y(points[current].probability) + ")"}>
                  <circle r="9.5" fill={color} fillOpacity=".23" />
                  <circle r="5" fill={color} stroke="#0c192a" strokeWidth="2" />
                  {marked && points[current].censored > 0 && <path d="M-2.5 0H2.5M0 -2.5V2.5" stroke="#09212f" strokeWidth="1.6" />}
                </g>
              )}
            </g>
          ))}
          {weeks.filter(t => t % 5 === 0 && Math.abs(x(t) - x(current)) > 27).map(t =>
            <text key={t} x={x(t)} y="187" textAnchor="middle" fontSize="11.5" fill="#adc3d9">{t}</text>
          )}
          <rect x={x(current) - 14} y="171" width="28" height="22" rx="5" fill="#2d4b65" />
          <text x={x(current)} y="187" textAnchor="middle" fill="#f4faff" fontSize="12" fontWeight="650">{current}</text>
        </svg>
        <div role="group" aria-label={zh ? "随访周数" : "Follow-up week"}
          style={{ position: "absolute", inset: 0 }} onPointerLeave={() => preview(null)}>
          {weeks.map(t => (
            <button type="button" key={t} aria-label={atWeek(t)} data-week={t} aria-pressed={week === t}
              onClick={() => select(t)} onFocus={() => preview(null)}
              onPointerMove={e => { if (e.pointerType === "mouse") preview(t); }}
              style={{
                position: "absolute", left: x(t), transform: "translateX(-50%)", top: 0, height: "100%",
                width: x(1) - x(0) + .1, padding: 0, background: "transparent", border: 0, cursor: "crosshair",
              }} />
          ))}
        </div>
      </div>
      <div data-comparison={current} aria-live="polite" style={{
        display: "grid", gridTemplateColumns: "1fr 1fr 1fr", borderTop: "1px solid #30465d",
        paddingTop: 9, fontSize: 12, color: "#afc4da",
      }}>
        <div style={{ display: "grid", gridTemplateRows: "18px 28px 16px", alignItems: "center" }}>
          <strong style={{ color: "#f1f6fc", fontSize: 13 }}>{atWeek(current)}</strong>
          <span>{zh ? "仍在缓解期" : "In remission"}</span>
          <span>{zh ? "周初风险集" : "At risk at start"}</span>
        </div>
        {series.map(({ label, color, points }, i) => (
          <div key={label} data-arm={label} style={{
            display: "grid", gridTemplateRows: "18px 28px 16px", alignItems: "center",
            paddingLeft: "16%", borderLeft: "1px solid #30465d",
          }}>
            <span style={{ display: "flex", alignItems: "center", gap: 6, color: "#d7e5f3" }}>
              <span style={{ height: 2.5, width: 13, background: color }} />{!i && zh ? "对照组" : label}
            </span>
            <strong data-probability="" style={{ fontWeight: 650, fontSize: 20, color }}>
              {points[current] ? (points[current].probability * 100).toFixed(1) + "%" : "—"}
            </strong>
            <span data-risk="" style={{ fontWeight: 560 }}>{points[current]?.risk ?? 0}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

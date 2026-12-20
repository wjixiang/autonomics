import { useState } from "react";

// MASS::gehan, 6-MP arm. Each row is [week, events, right-censored].
// https://stat.ethz.ch/R-manual/R-devel/library/MASS/html/gehan.html
const weeks = [
  [6, 3, 1],
  [7, 1, 0],
  [8, 0, 0],
  [9, 0, 1],
  [10, 1, 1],
] as const;

const cohort = 21;

export default function RiskSets() {
  const [index, setIndex] = useState(0);
  const zh = navigator.language.startsWith("zh");
  const weekLabel = (n: number) => zh ? `第 ${n} 周` : `Week ${n}`;
  const [week, events, censored] = weeks[index];
  const risk = weeks.slice(0, index).reduce<number>((n, [, d, c]) => n - d - c, cohort);
  const next = risk - events - censored;
  const groups = [
    { label: zh ? "下周仍在随访" : "Still at risk next week", count: next, color: "#54e1c1" },
    { label: zh ? "缓解结束" : "Remission ended", count: events, color: "#ff967d" },
    { label: zh ? "右删失" : "Right-censored", count: censored, color: "#ffc961" },
  ];

  return (
    <section style={{
      background: "#101e31", color: "#f5f9ff", borderRadius: 12, padding: 22,
      font: "14px/1.5 system-ui, sans-serif", fontVariantNumeric: "tabular-nums",
    }}>
      <div style={{ color: "#8bc4ff", fontWeight: 650, letterSpacing: "0.08em" }}>
        6-MP　·　{zh ? "周初风险集" : "AT RISK AT THE START OF THE WEEK"}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "14px 0 22px" }}>
        {weeks.map(([n], i) => (
          <button key={n} type="button" aria-pressed={i === index} onClick={() => setIndex(i)}
            style={{
              flex: "1 0 76px", padding: "8px 0", border: 0, borderRadius: 6,
              background: i === index ? "#9ecfff" : "#253954",
              color: i === index ? "#0c2239" : "#e0edff",
              font: "inherit", fontWeight: 650, cursor: "pointer",
            }}>
            {weekLabel(n)}
          </button>
        ))}
      </div>
      <div aria-hidden="true" style={{ display: "flex", flexWrap: "wrap", gap: 7 }}>
        {groups.flatMap(({ count, color }) =>
          Array.from({ length: count }, (_, i) => (
            <span key={color + i} style={{ background: color, width: 18, height: 18, borderRadius: "50%" }} />
          ))
        )}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 24px", margin: "16px 0 24px" }}>
        {groups.map(({ label, count, color }) => (
          <span key={label} style={{ color }}><b>{count}</b> {label}</span>
        ))}
      </div>
      <div aria-live="polite" style={{ borderTop: "1px solid #354960", paddingTop: 14 }}>
        {weekLabel(week)} → {weekLabel(week + 1)}
        <div style={{ fontSize: 32, fontWeight: 650 }}>
          {risk} − <span style={{ color: groups[1].color }}>{events}</span> −{" "}
          <span style={{ color: groups[2].color }}>{censored}</span> ={" "}
          <span style={{ color: groups[0].color }}>{next}</span>
        </div>
      </div>
    </section>
  );
}

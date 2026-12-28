import { newId } from "@/lib/utils";
import type { CslItem } from "../citation-renderer";
import { engine, type Style } from "./styles";

export type Ref = {
  id: string;
  locator?: string;
  label?: "page" | "chapter";
  prefix?: string;
  suffix?: string;
};
export type Cluster = { id: string; refs: Ref[]; note: number; lead: string };
export type RecordItem = CslItem & {
  article?: string;
  revision?: string;
  alerts?: string[];
};
export type Manuscript = {
  schema: 1;
  id: string;
  version: number;
  style: string;
  locale: string;
  items: RecordItem[];
  clusters: Cluster[];
};
export type Packet = Manuscript & {
  fields: Record<string, string>;
  bibliography: string;
  warnings: string[];
  styleVersion: string;
};
export type Request = (
  method: "POST" | "GET",
  path: string,
  body?: unknown,
) => Promise<any>;
export const newDoc = (style: string): Manuscript => ({
  schema: 1,
  id: newId(),
  version: 0,
  style,
  locale: "",
  items: [],
  clusters: [],
});
export const cluster = (id: string): Cluster => ({
  id: newId(),
  refs: [{ id }],
  note: 0,
  lead: "",
});
export function validate(doc: Manuscript) {
  if (
    doc.schema !== 1 ||
    !doc.id ||
    !Number.isSafeInteger(doc.version) ||
    doc.version < 0 ||
    !Array.isArray(doc.items) ||
    !Array.isArray(doc.clusters)
  )
    throw Error("Invalid manuscript");
  if (
    typeof doc.id !== "string" ||
    typeof doc.style !== "string" ||
    typeof doc.locale !== "string"
  )
    throw Error("Invalid manuscript metadata");
  for (const item of doc.items) {
    if (
      !item ||
      typeof item.id !== "string" ||
      !item.id ||
      typeof item.type !== "string" ||
      (item.title != null && typeof item.title !== "string") ||
      (item.article != null && typeof item.article !== "string")
    )
      throw Error("Invalid citation record");
  }
  if ("fields" in doc) {
    const packet = doc as Packet;
    if (
      !packet.fields ||
      !Array.isArray(packet.warnings) ||
      !packet.warnings.every((w) => typeof w === "string") ||
      typeof packet.bibliography !== "string"
    )
      throw Error("Invalid citation snapshot");
  }
  const ids = new Set<string>();
  for (const c of doc.clusters) {
    if (
      !/^[a-z0-9-]{1,48}$/i.test(c.id) ||
      c.id === "bibliography" ||
      ids.has(c.id) ||
      typeof c.lead !== "string" ||
      !Array.isArray(c.refs) ||
      !c.refs.length ||
      !Number.isSafeInteger(c.note) ||
      c.note < 0
    )
      throw Error("Invalid or duplicate citation cluster");
    ids.add(c.id);
    for (const ref of c.refs)
      if (
        typeof ref.id !== "string" ||
        !ref.id ||
        [ref.label, ref.locator, ref.prefix, ref.suffix].some(
          (v) => v != null && typeof v !== "string",
        )
      )
        throw Error("Missing reference key");
  }
  if (new Set(doc.items.map((item) => item.id)).size !== doc.items.length)
    throw Error("Duplicate bibliography keys");
}
export function check(doc: Manuscript) {
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const id of new Set(
    doc.clusters.flatMap((c) => c.refs.map((r) => r.id)),
  )) {
    const item = doc.items.find((i) => i.id === id);
    if (!item) {
      warnings.push("Unresolved / 失联 · " + id);
      continue;
    }
    const key = String(item.DOI || item.id)
      .trim()
      .toLowerCase();
    if (seen.has(key)) warnings.push("Duplicate / 重复书目 · " + id);
    seen.add(key);
    for (const field of ["title", "author", "issued"])
      if (
        !item[field] ||
        String(item[field]).trim() === "" ||
        (field === "issued" &&
          !Object.values(item[field] as object).some((v) => String(v).trim()))
      )
        warnings.push(id + " · Missing / 缺少 " + field);
    const status = [item.title, item.status, ...(item.alerts ?? [])].join(" ");
    if (
      /retract|撤稿|correction|erratum|更正|new version|refutes/i.test(status)
    )
      warnings.push(
        id +
          " · Review / 复核 " +
          status +
          " · " +
          doc.clusters
            .filter((c) => c.refs.some((r) => r.id === id))
            .map((c) => c.id)
            .join(", "),
      );
    for (const warning of item.alerts ?? [])
      if (warning.startsWith("Unresolved")) warnings.push(id + " · " + warning);
  }
  for (const c of doc.clusters)
    if (new Set(c.refs.map((r) => r.id)).size !== c.refs.length)
      warnings.push("Repeated item in cluster / 合引重复 · " + c.id);
  return warnings;
}
export function render(doc: Manuscript, styles: Style[]): Packet {
  validate(doc);
  const style = styles.find((s) => s.id === doc.style);
  if (!style)
    throw Error("Install CSL or choose a fallback / 请选择已安装样式");
  const warnings = check(doc);
  const keys = new Set(doc.items.map((i) => i.id));
  const missing = doc.clusters.flatMap((c) =>
    c.refs.filter((r) => !keys.has(r.id)),
  );
  if (missing.length)
    throw Error("Unresolved / 失联 · " + missing.map((r) => r.id).join(", "));
  const cited = new Set(doc.clusters.flatMap((c) => c.refs.map((r) => r.id)));
  const items = doc.items.filter((i) => cited.has(i.id));
  const proc = engine(style, styles, items, doc.locale);
  const clusters = doc.clusters.map((c) => ({
    citationID: c.id,
    citationItems: structuredClone(c.refs),
    properties: { noteIndex: c.note },
  }));
  const fields = Object.fromEntries(
    proc
      .rebuildProcessorState(clusters, "text", [])
      .map(([id, , value]) => [id, value]),
  );
  const bibliography = proc.makeBibliography();
  if (
    clusters.length &&
    (!bibliography || Object.keys(fields).length !== clusters.length)
  )
    throw Error("Incomplete rendering");
  return {
    ...doc,
    items,
    fields,
    bibliography: bibliography ? bibliography[1].join("").trim() : "",
    warnings,
    styleVersion: [
      style.id,
      style.version,
      style.updated,
      style.parent,
      styles.find((s) => s.id === style.parent)?.updated,
    ].join("|"),
  };
}
export function proposal(
  last: Packet | null,
  doc: Manuscript,
  styles: Style[],
) {
  const next = render(doc, styles);
  const changes: string[] = [];
  for (const key of new Set([
    ...Object.keys(last?.fields ?? {}),
    ...Object.keys(next.fields),
    "bibliography",
  ])) {
    const a = key === "bibliography" ? last?.bibliography : last?.fields[key];
    const b = key === "bibliography" ? next.bibliography : next.fields[key];
    if (a !== b) changes.push((a || "∅") + " → " + (b || "∅"));
  }
  const fingerprint = (p: Packet) =>
    JSON.stringify(
      {
        ...p,
        version: 0,
        warnings: p.warnings.filter((w) => !w.startsWith("Unrefreshed field")),
      },
      (_, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v).sort(([a], [b]) => a.localeCompare(b)),
            )
          : v,
    );
  const changed = !last || fingerprint(next) !== fingerprint(last);
  if (changed && !changes.length)
    changes.push("Metadata or document order / 元数据或顺序变更");
  return {
    next: {
      ...next,
      version: (last?.version ?? doc.version) + Number(changed),
    },
    changes,
  };
}
export async function lookup(
  request: Request,
  ids: string[],
): Promise<RecordItem[]> {
  const unique = [...new Set(ids)];
  if (unique.length > 20) {
    const items: RecordItem[] = [];
    for (let i = 0; i < unique.length; i += 20)
      items.push(...(await lookup(request, unique.slice(i, i + 20))));
    return items;
  }
  const rows = await Promise.all(
    unique.map((id) =>
      request("GET", "/articles/" + encodeURIComponent(id) + "?limit=1"),
    ),
  );
  if (!rows.length) return [];
  const response = await request("POST", "/citations/render", {
    article_ids: rows.map((r) => r.article.id),
    format: "csl_json",
  });
  return rows.map(({ article, revision }) => {
    const item = response.items.find((i: RecordItem) => i.id === article.id);
    if (!item) throw Error("Article changed during refresh");
    return {
      ...Object.fromEntries(Object.entries(item).filter(([, v]) => v != null)),
      id: article.id,
      article: article.id,
      revision,
      alerts: [
        ...(article.pub_types ?? []),
        article.extra_fields?.status,
      ].filter(Boolean),
    } as RecordItem;
  });
}
export async function refresh(doc: Manuscript, request: Request) {
  const next = structuredClone(doc);
  const used = new Set(doc.clusters.flatMap((c) => c.refs.map((r) => r.id)));
  const rows = doc.items.filter((i) => i.article && used.has(i.id));
  const relations = rows.length
    ? (await request("GET", "/research-notes")).notes.flatMap(
        (n: any) => n.relations,
      )
    : [];
  for (const old of rows) {
    const [updated] = await lookup(request, [old.article!]).catch((e) => {
      throw Error("Cannot refresh / 无法刷新 · " + old.id + " · " + String(e));
    });
    if (!updated) throw Error("Unresolved / 失联 · " + old.id);
    for (const c of next.clusters)
      for (const r of c.refs) if (r.id === old.id) r.id = updated.id;
    updated.alerts = [
      ...(updated.alerts ?? []),
      ...relations
        .filter(
          (r: any) =>
            [old.article, updated.id].includes(r.to) &&
            ["retraction", "correction", "new version", "refutes"].includes(
              r.kind,
            ),
        )
        .map((r: any) => r.kind + " · " + r.basis + " · " + r.checked),
    ];
    next.items = next.items.filter(
      (i) => i.id !== old.id && i.id !== updated.id,
    );
    next.items.push(updated);
  }
  return next;
}
export function cleanItems(doc: Manuscript) {
  return doc.items.map(({ article, revision, alerts, ...item }) => item);
}
export function markdown(packet: Packet, staticCopy = false) {
  const chinese =
    (packet.locale ||
      (/china-national/.test(packet.style) ? "zh-CN" : "en-US")) === "zh-CN";
  const escape = (text: string) => text.replace(/[\\[\]_*#<>]/g, "\\$&");
  const body = packet.clusters
    .map((c) => {
      const cite = staticCopy
        ? escape(packet.fields[c.id])
        : "[" +
          c.refs
            .map((r) => {
              if (!/^[\p{L}\p{N}_][\p{L}\p{N}_:.-]*$/u.test(r.id))
                throw Error("Unsupported Pandoc key · " + r.id);
              return (
                (r.prefix ? escape(r.prefix) + " " : "") +
                "@" +
                r.id +
                (r.locator
                  ? ", " +
                    (r.label === "chapter"
                      ? chinese
                        ? "章 "
                        : "chap. "
                      : chinese
                        ? "页 "
                        : "p. ") +
                    escape(r.locator)
                  : "") +
                (r.suffix ? " " + escape(r.suffix) : "")
              );
            })
            .join("; ") +
          "]";
      return [escape(c.lead), c.note ? "^[" + cite + "]" : cite]
        .filter(Boolean)
        .join(" ");
    })
    .join("\n\n");
  return staticCopy
    ? body + "\n\n" + escape(packet.bibliography)
    : "---\nbibliography: references.json\ncsl: style.csl\nlang: " +
        (chinese ? "zh-CN" : "en-US") +
        "\n---\n\n" +
        body;
}

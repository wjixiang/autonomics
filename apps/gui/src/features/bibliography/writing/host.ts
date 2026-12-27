import { proposal, type Manuscript, type Packet } from "./model";
import type { Style } from "./styles";

export type Control = { key: string; text: string; note: number };
export type Snapshot = {
  packet: Packet | null;
  controls: Control[];
  stamp: string;
  cursor: number;
  noteAtCursor?: number;
};
export type Host = {
  read: () => Promise<Snapshot>;
  apply: (expected: string, packet: Packet) => Promise<void>;
  undo: () => Promise<void>;
  staticCopy: () => Promise<void>;
};
export function plan(snapshot: Snapshot, draft: Manuscript, styles: Style[]) {
  const { packet, controls } = snapshot;
  if (!packet && draft.version) throw Error("Missing document metadata");
  if (packet && (packet.id !== draft.id || packet.version !== draft.version))
    throw Error("Stale document version / 请重新打开文档");
  const previous = new Set(packet?.clusters.map((c) => c.id));
  const observed = controls.filter((c) => c.key !== "bibliography");
  if (controls.filter((c) => c.key === "bibliography").length > 1)
    throw Error("Duplicate bibliography / 存在重复书目");
  if (new Set(observed.map((c) => c.key)).size !== observed.length)
    throw Error("Duplicate field / 引用域重复");
  if (observed.some((c) => !previous.has(c.key)))
    throw Error("Unlinked field / 失联引用域");
  const missing = [...previous].filter(
    (key) => !observed.some((c) => c.key === key),
  );
  if (missing.length)
    throw Error("Missing citation field / 引用域缺失 · " + missing.join(", "));
  const added = structuredClone(
    draft.clusters.filter((c) => !previous.has(c.id)),
  );
  if (added.length > 1)
    throw Error("Insert one cluster at the cursor per change");
  const ordered = observed.flatMap((field, i) => {
    const c = draft.clusters.find((c) => c.id === field.key);
    const list = c ? [{ ...c, note: field.note }] : [];
    return i === snapshot.cursor ? [...added, ...list] : list;
  });
  if (snapshot.cursor >= observed.length) ordered.push(...added);
  let note = 0;
  for (const c of ordered)
    if (c.note) {
      if (added.includes(c)) c.note = snapshot.noteAtCursor ?? ++note;
      else {
        c.note += added.some(
          (a) => a.note && ordered.indexOf(a) < ordered.indexOf(c),
        )
          ? 1
          : 0;
        note = c.note;
      }
    }
  const result = proposal(packet, { ...draft, clusters: ordered }, styles);
  for (const field of controls) {
    const expected =
      field.key === "bibliography"
        ? packet?.bibliography
        : packet?.fields[field.key];
    if (
      expected !== undefined &&
      field.text.replace(/\r|\v/g, "\n") !== expected
    ) {
      result.next.warnings.push("Unrefreshed field / 未刷新 · " + field.key);
      result.changes.push(
        field.text +
          " → " +
          (field.key === "bibliography"
            ? result.next.bibliography
            : (result.next.fields[field.key] ?? "∅")),
      );
    }
  }
  if (packet && !controls.some((c) => c.key === "bibliography"))
    result.changes.push("Restore bibliography / 补回书目");
  if (result.changes.length && packet && result.next.version === packet.version)
    result.next.version++;
  return { ...result, stamp: snapshot.stamp };
}

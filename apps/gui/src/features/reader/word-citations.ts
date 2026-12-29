import type { DocumentClient, Inline, Paragraph } from "@p10node/office-engine";
import type { Cluster, RecordItem, Packet } from "@/features/bibliography";
import { cut, manuscriptEditor, wordTransaction, type Editor, type Position, type Selection } from "./word-live-review";
import { CitationFields, displayText } from "./word-citation-fields";

type Text = Extract<Inline, { t: "text" }>;
type Field = { key: string; from: number; to: number; run: Text; text: string };
type Change = {
  style?: string;
  insert?: { at: Position; items: RecordItem[] };
  remove?: string;
  updates?: Map<string, RecordItem>;
};

function fieldsIn(fields: CitationFields, p: Paragraph) {
  const result: Field[] = [];
  let offset = 0;
  for (const run of p.runs) {
    const key = fields.key(run);
    const size = run.t === "text" ? run.text.length : 1;
    if (key && run.t === "text") {
      const last = result.at(-1);
      if (last?.key === key && last.to === offset) {
        last.text += run.text;
        last.to += size;
      } else result.push({ key, from: offset, to: offset + size, run, text: run.text });
    }
    offset += size;
  }
  return result;
}

function replaceRange(runs: Inline[], start: number, end: number, replacement: Inline[]) {
  const [left, tail] = cut(runs, start);
  return [...left, ...replacement, ...cut(tail, end - start)[1]];
}

function citationRun(lk: string, text: string, template?: Text): Text {
  return { t: "text", text, lk, s: template?.s ?? {}, d: template?.d };
}

function insertCluster(fields: CitationFields, items: RecordItem[]) {
  const cluster = fields.writing.cluster(items[0].id);
  cluster.refs = items.map(({ id }) => ({ id }));
  return cluster;
}

function mapped(pos: Position, pa: string, from: number, to: number, length: number) {
  if (pos.pa !== pa || pos.o < from || (pos.o === from && to > from)) return pos;
  return { pa, o: pos.o >= to ? pos.o - (to - from) + length : from + length };
}

const heading = /^(References|Bibliography|参考文献)[:：]?$/i;
const textOf = (p: Paragraph) => p.runs.map(r => r.t === "text" ? r.text : "\uFFFC").join("");

// A citation operation changes the affected paragraphs and the generated list
// through the live editor. No editor remount, byte replacement or DOM edits.
export class WordCitations {
  private editor: Editor;
  private updating = false;

  constructor(private client: DocumentClient, readonly fields: CitationFields, private zh: boolean) {
    const editor = manuscriptEditor(client);
    if (!editor) throw Error("Word editor unavailable");
    this.editor = editor;
  }

  cursor() {
    const input = this.editor.input;
    const sel = input.sel();
    if (input.isComposing || !sel || !this.editor.para(sel.f.pa))
      throw Error(this.zh ? "请先在正文中放置光标" : "Place the cursor in the document first");
    return sel.f;
  }

  locate(key: string) {
    return this.editor.allParas().find(row => row.p.runs.some(run => this.fields.key(run) === key))?.pa;
  }

  // Text typed next to a link inherits its target in office-engine. Keep
  // punctuation and subsequent prose outside our generated fields. Deleting
  // a full citation (including via cut) reflows the list in the same undo.
  bind(report: (error: string) => void) {
    const { editor, fields } = this;
    const replace = editor.replace;
    const replaceBlocks = editor.replaceBlocks;
    // A range across a table bypasses replace(). Compare only the affected
    // block range, including citations in cells removed with a row or column.
    editor.replaceBlocks = (start, count, blocks, sel, history, want) => {
      const commit = () => replaceBlocks.call(editor, start, count, blocks, sel, history, want);
      if (this.updating || !fields.packet || history === false) return commit();
      const keys = (n: number) => editor.allParas().flatMap(({ pa, p }) => {
        const bi = Number(pa.split(".")[0]);
        return bi >= start && bi < start + n ? fieldsIn(fields, p).map(m => m.key) : [];
      }).join();
      const before = keys(count);
      commit();
      if (before === keys(blocks.length)) return;
      const entry = editor.history.pop();
      if (!entry) return;
      try {
        this.apply({}, () => { editor.history.push(entry); }, sel ?? undefined);
      } catch (error) {
        report(String(error));
      }
    };
    editor.replace = (pas, next, sel, opts = {}) => {
      const packet = fields.packet;
      if (this.updating || !packet || opts.history === false) return replace.call(editor, pas, next, sel, opts);
      const before = pas.flatMap(pa => {
        const p = editor.para(pa);
        return p ? fieldsIn(fields, p) : [];
      });
      const after: string[] = [];
      let partial = false;
      const clean = next.map(p => {
        let runs = p.runs;
        for (const mark of fieldsIn(fields, p)) {
          const expected = displayText(packet, mark.key);
          if (mark.text === expected) { after.push(mark.key); continue; }
          const start = expected ? mark.text.indexOf(expected) : -1;
          if (start < 0 && before.some(m => m.key === mark.key)) {
            partial = true;
            continue;
          }
          // Preserve all formatting, including comments and revision marks.
          const strip = (from: number, to: number) => {
            if (from >= to) return;
            const [left, rest] = cut(runs, from);
            const [extra, right] = cut(rest, to - from);
            runs = [...left, ...extra.map(run => ({ ...run, lk: undefined, href: undefined })), ...right];
          };
          if (start < 0) strip(mark.from, mark.to);
          else {
            after.push(mark.key);
            strip(mark.from, mark.from + start);
            strip(mark.from + start + expected.length, mark.to);
          }
        }
        return runs === p.runs ? p : { ...p, runs };
      });
      const changed = before.map(m => m.key).join() !== after.join();
      if (partial || (changed && editor.tracking)) {
        report(this.zh ? "请在引用面板中移除完整引用，书目会自动更新。" :
          "Remove the whole citation in the Citations panel. References update automatically.");
        return;
      }
      const commit = () => replace.call(editor, pas, clean, sel, opts);
      if (!changed) return commit();
      try {
        this.apply({}, commit, sel);
      } catch (error) {
        report(String(error));
      }
    };
    return () => { editor.replace = replace; editor.replaceBlocks = replaceBlocks; };
  }

  deleteAt(backward: boolean) {
    const sel = this.editor.input.sel();
    if (!sel || sel.a.o !== sel.f.o || sel.a.pa !== sel.f.pa || this.editor.input.isComposing) return false;
    const p = this.editor.para(sel.f.pa);
    if (!p) return false;
    const mark = fieldsIn(this.fields, p).find(m => m.key !== "bibliography" &&
      (backward ? m.to === sel.f.o : m.from === sel.f.o));
    if (!mark) return false;
    this.apply({ remove: mark.key });
    return true;
  }

  private render(change: Change, places: { pa: string; p: Paragraph; marks: Field[] }[], native: boolean) {
    const { fields } = this;
    const { writing, packet: previous } = fields;
    const { updates } = change;
    const styles = writing.catalog();
    const doc = previous ?? writing.newDoc(change.style ?? styles[1].id);
    const byId = new Map(doc.clusters.map(c => [c.id, c]));
    const items = new Map(doc.items.map(i => [i.id, i]));
    for (const item of updates?.values() ?? change.insert?.items ?? []) items.set(item.id, item);
    const clusters: Cluster[] = [];
    const add = change.insert && insertCluster(fields, change.insert.items);
    const at = change.insert?.at;
    const seen = new Set<string>();
    let bibliography = false;
    for (const { pa, p, marks } of places) {
      const here = at?.pa === pa && add;
      if (here && (at.o > textOf(p).length || marks.some(m =>
        m.key === "bibliography" || (m.from < at.o && at.o < m.to)))) {
        throw Error(this.zh ? "请把光标移到引用域和书目之外" : "Move the cursor outside citations and references");
      }
      let inserted = false;
      for (const m of marks) {
        if (here && !inserted && at.o <= m.from) { clusters.push(here); inserted = true; }
        if (seen.has(m.key)) throw Error("Duplicate citation field / 重复引用域");
        seen.add(m.key);
        if (m.key === "bibliography") { bibliography = true; continue; }
        const cluster = byId.get(m.key);
        if (!cluster) throw Error("Unknown citation / 未知引用");
        if (m.key === change.remove) continue;
        if (!updates) clusters.push(cluster);
        else {
          const refs = cluster.refs.map(ref => ({ ...ref, id: updates.get(ref.id)?.id ?? ref.id }));
          clusters.push({ ...cluster, refs });
        }
      }
      if (here && !inserted) clusters.push(here);
    }
    if (add && !clusters.includes(add)) throw Error("Cursor moved / 光标位置已变化");
    if (!native && doc.clusters.some(c => !seen.has(c.id))) {
      throw Error(this.zh ? "部分引用不在可编辑正文中，已保留原书目" : "Some citations are outside the editable text. References were left intact.");
    }
    const result = writing.proposal(previous, {
      ...doc, items: [...items.values()], clusters, style: change.style ?? doc.style,
    }, styles);
    return { result, add, bibliography };
  }

  apply(change: Change, original?: () => void, nativeSelection?: Selection) {
    const { fields, editor, client } = this;
    if (fields.error) throw Error(fields.error);
    if (client.closed || editor.input.isComposing) throw Error(this.zh ? "请在输入结束后重试" : "Try again after typing");
    const previous = fields.packet;
    let next: Packet | null = previous;
    this.updating = true;
    try {
      wordTransaction(client, collect => {
        original?.();
        collect();
        const rows = editor.allParas();
        const places = rows.map(({ pa, p }) => ({ pa, p, marks: fieldsIn(fields, p) }));
        const { result, add, bibliography } = this.render(change, places, !!original);
        const at = change.insert?.at;
        if (!result.changes.length && !original && bibliography) return false;
        next = result.next;
        const target = at ?? { pa: rows[0]?.pa ?? "0", o: 0 };
        let selection = nativeSelection ?? (at ? null : editor.input.sel()) ?? { a: target, f: target };
        const edits = new Map<string, Paragraph>();
        let drop: string | undefined;
        for (const { pa, p, marks } of places) {
          if (add && at?.pa === pa) {
            const [left, right] = cut(p.runs, at.o);
            const template = [...left.reverse(), ...right].find((r): r is Text => r.t === "text");
            marks.push({ key: add.id, from: at.o, to: at.o, text: "", run: citationRun(fields.link(add.id), "", template) });
          }
          let runs = p.runs;
          // Right-to-left so adjacent citations and multi-digit renumbering
          // keep their original offsets in this paragraph.
          for (const mark of marks.sort((a, b) => b.from - a.from || b.to - a.to)) {
            const text = displayText(next, mark.key) ?? "";
            if (text === mark.text) continue;
            runs = replaceRange(runs, mark.from, mark.to, text ? [{ ...mark.run, text }] : []);
            selection = {
              a: mapped(selection.a, pa, mark.from, mark.to, text.length),
              f: mapped(selection.f, pa, mark.from, mark.to, text.length),
            };
            if (!text && mark.key === "bibliography" && !pa.includes(".") &&
                (!runs.length || /^(References|参考文献)\n$/.test(textOf({ ...p, runs })))) drop = pa;
          }
          if (runs !== p.runs) edits.set(pa, { ...p, runs, edited: true });
        }
        // 'restore' is the engine's untracked replacement path. Generated
        // labels and reference entries must never turn into nested revisions.
        for (const [pa, p] of edits) {
          if (pa === drop && rows.length > 1) continue;
          editor.replace([pa], [p], selection, { label: "restore", remount: true });
          collect();
        }
        if (drop && rows.length > 1) {
          const index = Number(drop);
          const prior = [...rows].reverse().find(row => Number(row.pa) < index);
          if ((selection.f.pa === drop || selection.a.pa === drop) && prior) {
            const pos = { pa: prior.pa, o: textOf(editor.para(prior.pa)!).length };
            selection = { a: pos, f: pos };
          }
          editor.replaceBlocks(index, 1, [], selection);
        } else if (!bibliography && next.bibliography) {
          const last = [...rows].reverse().find(row => !row.pa.includes("."));
          if (!last) throw Error(this.zh ? "请在正文末尾添加段落" : "Add a paragraph at the end of the document");
          const tail = editor.para(last.pa)!;
          const list = editor.emptyPara(tail);
          if (!heading.test(textOf(tail).trim())) {
            list.runs.push({ t: "text", text: (this.zh ? "参考文献" : "References") + "\n", s: { b: true }, d: { b: true } });
          }
          list.runs.push(citationRun(fields.link("bibliography"), next.bibliography));
          editor.replace([last.pa], [tail, list], selection, { label: "restore", remount: true });
        }
      }, undo => fields.set(undo ? previous : next), !change.insert && !original);
      if (next !== previous) fields.set(next);
    } finally {
      this.updating = false;
    }
  }
}

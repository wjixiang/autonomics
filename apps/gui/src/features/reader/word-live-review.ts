import type { Block, DocumentClient, Inline, Paragraph, ParaDirty, RunSet } from "@p10node/office-engine";

export type Position = { pa: string; o: number };
export type Selection = { a: Position; f: Position };
type Entry = { group?: Entry[]; revision?: (undo: boolean) => void };

// The pinned engine exposes these commands on DocxEditor. The Vite adapter
// attaches the live instance to its client, never to a global or another tab.
export interface Editor {
  insertText(text: string): void;
  emptyPara(template: Paragraph): Paragraph;
  replaceBlocks(start: number, count: number, next: Block[], sel: Selection | null, history?: boolean, want?: boolean): void;
  subscribeState(listener: () => void): () => void;
  readonly tracking: boolean;
  readonly writes: number;
  input: {
    root: HTMLElement | null;
    lastSel: Selection | null;
    sel(): Selection | null;
    isComposing: boolean;
    commandSelection: Selection | null;
    formatting: boolean;
  };
  history: Entry[];
  future: Entry[];
  onHistory?: (undo: boolean, redo: boolean) => void;
  onDirty?: () => void;
  allParas(): { pa: string; p: Paragraph }[];
  para(pa: string): Paragraph | undefined;
  next(pa: string): string | undefined;
  review(accept: boolean, all?: boolean): number;
  split(p: Paragraph, left: Inline[], right: Inline[], atEnd: boolean): Paragraph[];
  join(a: Paragraph, b: Paragraph, runs: Inline[]): Paragraph;
  replace(pas: string[], next: Paragraph[], sel: Selection, opts: { label?: string; want?: boolean; remount?: boolean; history?: boolean }): void;
  undo(): void;
  redo(): void;
}

const bound = new WeakSet<Editor>();
function editorFor(client: DocumentClient) {
  const editor = manuscriptEditor(client);
  if (!editor) throw Error("Word editor unavailable");
  if (!bound.has(editor)) {
    // Structural marks live outside the engine. Move their metadata together
    // with the matching native entry, including toolbar and keyboard undo.
    for (const key of ["undo", "redo"] as const) {
      const original = editor[key].bind(editor);
      editor[key] = () => {
        const undo = key === "undo";
        const entry = (undo ? editor.history : editor.future).at(-1);
        original();
        if (entry?.revision && (undo ? editor.future : editor.history).at(-1) === entry) {
          entry.revision(undo);
          editor.onDirty?.();
        }
      };
    }
    bound.add(editor);
  }
  return editor;
}

export function manuscriptEditor(client?: DocumentClient) {
  if (!client || client.closed) return;
  return (client as DocumentClient & { wordEditor?: Editor }).wordEditor;
}

export function paragraphAddresses(client: DocumentClient) {
  return editorFor(client).allParas().map(row => row.pa);
}

export function cut(runs: Inline[], at: number): [Inline[], Inline[]] {
  const left: Inline[] = [], right: Inline[] = [];
  for (const run of runs) {
    const n = run.t === "text" ? run.text.length : 1;
    if (at <= 0) right.push(run);
    else if (at >= n) left.push(run);
    else if (run.t === "text") {
      left.push({ ...run, text: run.text.slice(0, at) });
      right.push({ ...run, text: run.text.slice(at) });
    }
    at -= n;
  }
  if (at > 0) throw Error("Word range extends beyond its paragraph");
  return [left, right];
}

export type LiveChange = {
  paragraph: number;
  offset: number;
  length: number;
  text?: string;
  revisionId?: string;
  format?: RunSet;
  paragraphStyle?: ParaDirty;
  picture?: { old?: Inline; remove: boolean };
  boundary?: "split" | "join";
};

function apply(editor: Editor, pa: string, change: LiveChange, accept: boolean) {
  const p = editor.para(pa);
  if (!p) throw Error("Cannot locate Word paragraph");
  const a = { pa, o: change.boundary === "split" ? 0 : change.offset };
  const f = { pa, o: change.offset + change.length };
  const [left, tail] = cut(p.runs, a.o);
  const [middle, right] = cut(tail, change.length);
  if (change.text !== undefined) {
    if (middle.some(run => !("tc" in run && run.tc)) ||
        middle.map(run => run.t === "text" ? run.text : "\uFFFC").join("") !== change.text) {
      throw Error("The selected Word revision no longer matches the document");
    }
    editor.input.commandSelection = { a, f };
    if (!editor.review(accept)) throw Error("Cannot resolve this text revision");
    return;
  }
  let next = [{ ...p, edited: true } as Paragraph];
  const pas = [pa];
  if (change.format) {
    const formatted = middle.map(run => run.t === "text" ? { ...run, d: { ...run.d, ...change.format } } : run);
    next[0].runs = [...left, ...formatted, ...right];
  } else if (change.paragraphStyle) {
    next[0].pd = { ...p.pd, ...change.paragraphStyle };
  } else if (change.picture) {
    if (change.picture.remove && middle[0]?.t !== "img") throw Error("Cannot locate Word picture");
    next[0].runs = [...left, ...(change.picture.old ? [change.picture.old] : []), ...right];
  } else if (change.boundary === "split") {
    const address = editor.next(pa);
    const following = address && editor.para(address);
    if (!following || !address) throw Error("Cannot join Word paragraphs");
    pas.push(address);
    next = [editor.join(p, following, [...p.runs, ...following.runs])];
  } else if (change.boundary === "join") {
    next = editor.split(p, left, tail, false);
  }
  editor.replace(pas, next, { a, f: a }, { label: "reject", want: true, remount: true });
}

// Imported text revisions have Word IDs. Use them to locate the live runs
// even when a field, a table or a page break changes the paragraph indices.
// Locally typed runs receive their IDs only at export and use offsets instead.
function positions(paragraphs: ReturnType<Editor["allParas"]>) {
  const result = new Map<string, Position | null>();
  for (const { pa, p } of paragraphs) {
    let offset = 0, previous: string | undefined;
    for (const run of p.runs) {
      const id = "tc" in run ? run.tc?.id : undefined;
      if (id && id !== previous) result.set(id, result.has(id) ? null : { pa, o: offset });
      previous = id;
      offset += run.t === "text" ? run.text.length : 1;
    }
  }
  return result;
}

// Each click is one native history step, including a batch. Collect each
// entry as it is created so a large batch cannot evict older typing history.
export function reviewLive(client: DocumentClient, changes: LiveChange[], accept: boolean,
  metadata?: (undo: boolean) => void) {
  const editor = editorFor(client);
  const paragraphs = editor.allParas();
  const addresses = positions(paragraphs);
  wordTransaction(client, collect => {
    for (const change of changes.slice().reverse()) {
      if (accept && change.text === undefined) continue;
      const address = change.revisionId ? addresses.get(change.revisionId) : undefined;
      const pa = address?.pa ?? paragraphs[change.paragraph - 1]?.pa;
      if (!pa) throw Error("Cannot locate Word revision");
      apply(editor, pa, address ? { ...change, offset: address.o } : change, accept);
      collect();
    }
  }, metadata);
}

export function wordTransaction(client: DocumentClient, apply: (collect: () => void) => void | false,
  metadata?: (undo: boolean) => void, keepFocus = true) {
  const editor = editorFor(client);
  const parts: Entry[] = [];
  const input = editor.input;
  const { formatting, commandSelection } = input;
  const future = editor.future;
  const history = editor.history;
  input.formatting = keepFocus;
  editor.history = [];
  try {
    const collect = () => { parts.push(...editor.history.splice(0)); };
    if (apply(collect) === false) return;
    collect();
  } catch (cause) {
    editor.history = [...parts, ...editor.history];
    while (editor.history.length) editor.undo();
    editor.future = future;
    throw cause;
  } finally {
    editor.history = history;
    input.commandSelection = commandSelection;
    input.formatting = formatting;
  }
  const entry: Entry = parts.length === 1 ? parts[0] : { group: parts };
  entry.revision = metadata;
  history.push(entry);
  if (history.length > 500) history.shift();
  editor.future = [];
  editor.onDirty?.();
  editor.onHistory?.(true, false);
}

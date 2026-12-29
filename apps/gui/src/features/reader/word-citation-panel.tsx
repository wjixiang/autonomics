import { BookMarked, RefreshCw, Search, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { ViewerController } from "@p10node/office-engine";
import { searchLibraryForPalette, watchLibraryChanges, type PaletteLiteratureResult } from "@/features/bibliography";
import { WordCitations } from "./word-citations";
import { manuscriptEditor } from "./word-live-review";
import type { WordSession } from "./word-revisions";
import "./word-citation-panel.css";

type Props = {
  session: WordSession;
  bar: RefObject<HTMLDivElement | null>;
  zh: boolean;
  controller: ViewerController;
  saving: boolean;
  open: boolean;
  close: () => void;
};

function describe({ article }: PaletteLiteratureResult) {
  const names = (article?.authors ?? []).map(a => a.last_name || a.name).filter(Boolean);
  return [names.length > 2 ? names[0] + " et al." : names.join(", "), article?.year, article?.journal].filter(Boolean).join(" · ");
}

export function WordCitationPanel({ session, bar, controller, zh, saving, open, close }: Props) {
  const fields = session.citations;
  const { writing } = fields;
  const packet = useSyncExternalStore(fields.subscribe, fields.snapshot);
  const client = session.client;
  const editor = manuscriptEditor(client);
  const live = useMemo(() => client && editor && new WordCitations(client, fields, zh), [client, editor, fields, zh]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [cited, setCited] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<PaletteLiteratureResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [selected, setSelected] = useState<Map<string, string>>(new Map());
  const [preferred, setPreferred] = useState("");
  const panel = useRef<HTMLElement>(null);
  const active = useRef<AbortController | null>(null);
  const styles = useMemo(() => {
    if (!open) return [];
    try { return writing.catalog(); } catch { return []; }
  }, [open, writing]);
  const style = packet?.style ?? (preferred || styles[zh ? 2 : 1]?.id);
  const titles = ["APA 7", "Vancouver (NLM)", zh ? "GB/T 7714 顺序编码" : "GB/T 7714 numeric",
    zh ? "GB/T 7714 著者–出版年" : "GB/T 7714 author–date"];
  const linked = packet?.items.filter(item => item.article) ?? [];
  const disabled = saving || busy || !live || !!fields.error;

  useEffect(() => {
    const workspace = bar.current?.closest<HTMLElement>(".word-workspace");
    if (!live || !editor || !workspace) return;
    const unbind = live.bind(setError);
    // Input attaches after layout. Listen on the stable host so that a
    // remount, or pressing End just before opening search, keeps the caret.
    const remember = (event: FocusEvent) => {
      if (event.target !== editor.input.root || !(event.relatedTarget instanceof Element) ||
          !event.relatedTarget.closest(".ms-citations")) return;
      const sel = editor.input.sel();
      if (sel) editor.input.lastSel = sel;
    };
    const onKey = (event: KeyboardEvent) => {
      if (!fields.packet?.clusters.length || !editor.input.root?.contains(event.target as Node) ||
          event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          (event.key !== "Backspace" && event.key !== "Delete")) return;
      try {
        if (!live.deleteAt(event.key === "Backspace")) return;
      } catch (e) { setError(String(e)); }
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    workspace.addEventListener("focusout", remember, true);
    workspace.addEventListener("keydown", onKey, true);
    return () => {
      unbind();
      workspace.removeEventListener("focusout", remember, true);
      workspace.removeEventListener("keydown", onKey, true);
    };
  }, [bar, editor, live, fields]);

  useEffect(() => {
    if (!live || !client) return;
    const abort = new AbortController();
    // Serialize events so a second edit to the same record wins even if
    // the first request is slow. Never revive an item removed in the meantime.
    let pending = Promise.resolve();
    const stop = watchLibraryChanges(id => {
      if (!fields.packet?.items.some(item => item.article === id)) return;
      pending = pending.then(async () => {
        const records = fields.packet?.items.filter(item => item.article === id);
        if (!records?.length || abort.signal.aborted) return;
        const updates = await writing.libraryUpdates(records, abort.signal);
        if (!client.closed && !abort.signal.aborted && fields.packet?.items.some(item => item.article === id)) {
          live.apply({ updates });
        }
      }).catch(e => { if (!abort.signal.aborted) setError(String(e)); });
    });
    return () => { stop(); abort.abort(); };
  }, [client, live, fields, writing]);

  useEffect(() => {
    if (!open || cited || fields.error) return;
    const abort = new AbortController();
    setSearching(true);
    setSearchError("");
    setHits([]);
    const timer = window.setTimeout(async () => {
      try {
        const tokens = query.trim().split(/\s+/).filter(Boolean);
        const results = await searchLibraryForPalette(tokens, { fulltext: false }, abort.signal);
        if (!abort.signal.aborted) setHits(results);
      } catch (e) {
        if (!abort.signal.aborted) setSearchError(String(e));
      } finally {
        if (!abort.signal.aborted) setSearching(false);
      }
    }, query ? 180 : 0);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [open, query, cited, fields]);

  useEffect(() => {
    setBusy(false);
    setNotice("");
    return () => { active.current?.abort(); };
  }, [open, live]);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    const task = new AbortController();
    active.current?.abort();
    active.current = task;
    setError("");
    setNotice("");
    setBusy(true);
    try {
      await action(task.signal);
    } catch (e) {
      if (!task.signal.aborted) setError(String(e));
    } finally {
      if (!task.signal.aborted) setBusy(false);
    }
  }

  async function insert(signal: AbortSignal) {
    if (!live || !editor || !selected.size) return;
    const at = live.cursor();
    const writes = editor.writes;
    const items = await writing.libraryItems([...selected.keys()], signal);
    signal.throwIfAborted();
    if (editor.writes !== writes || fields.packet !== packet) {
      throw Error(zh ? "正文已更改，请重新定位光标后插入" : "The document changed. Place the cursor and retry.");
    }
    live.apply({ style, insert: { at, items } });
    setSelected(new Map());
    setNotice(zh ? "已插入引用并更新书目" : "Citation inserted and references updated");
    if ((panel.current?.closest(".word-workspace")?.clientWidth ?? 0) < 760) close();
  }

  async function refresh(signal: AbortSignal) {
    const updates = await writing.libraryUpdates(linked, signal);
    signal.throwIfAborted();
    if (fields.packet !== packet) throw Error(zh ? "引用已变更，请重试" : "Citations changed. Please retry.");
    live?.apply({ updates });
    setNotice(zh ? "已从文献库刷新" : "Updated from library");
  }

  function jump(key: string) {
    const address = live?.locate(key);
    if (!address) return;
    controller.goto(address.split(".")[0]);
    if ((panel.current?.closest(".word-workspace")?.clientWidth ?? 0) < 760) close();
  }

  if (!open) return error ? <div className="ms-cite-error" role="alert">{error}
    <button type="button" aria-label={zh ? "关闭" : "Dismiss"} onClick={() => setError("")}><X size={14} /></button>
  </div> : null;
  const label = zh ? "引用与参考文献" : "Citations and references";
  return <aside ref={panel} className="ms-panel ms-citations" aria-label={label}>
    <header><strong>{label}</strong>
      <button type="button" aria-label={zh ? "关闭引用" : "Close citations"} onClick={close}><X /></button>
    </header>
    <div className="ms-cite-style">
      <select value={style ?? ""} aria-label={zh ? "引用样式" : "Citation style"} disabled={disabled}
        onChange={e => {
          const style = e.target.value;
          void run(async () => {
            if (packet) live?.apply({ style });
            setPreferred(style);
          });
        }}>
        {!styles.some(s => s.id === style) && <option value={style}>{zh ? "请选择可用样式" : "Choose an available style"}</option>}
        {styles.map((s, i) => <option key={s.id} value={s.id}>{titles[i] ?? s.title}</option>)}
      </select>
      <button type="button" disabled={disabled || !linked.length} onClick={() => void run(refresh)}
        title={zh ? "从文献库刷新" : "Refresh from library"} aria-label={zh ? "从文献库刷新" : "Refresh from library"}><RefreshCw /></button>
    </div>
    <div className="ms-tabs">
      <button type="button" aria-pressed={!cited} onClick={() => setCited(false)}>{zh ? "文献库" : "Library"}</button>
      <button type="button" aria-pressed={cited} onClick={() => setCited(true)}>
        {zh ? "正文引用" : "In text"} · {packet?.clusters.length ?? 0}
      </button>
    </div>
    {(error || fields.error) && <p role="alert">{error || fields.error}</p>}
    {notice && !error && <p role="status">{notice}</p>}
    {cited ? <>
      <div className="ms-cite-results">
        {!packet?.clusters.length && <p>{zh ? "尚未插入引用" : "No citations yet"}</p>}
        {packet?.clusters.map(c => {
          const title = c.refs.map(r => packet.items.find(i => i.id === r.id)?.title || r.id).join(" · ");
          return <div className="ms-cited" key={c.id}>
            <button type="button" onClick={() => jump(c.id)} title={title}><b>{packet.fields[c.id]}</b><span>{title}</span></button>
            <button type="button" disabled={disabled} aria-label={(zh ? "移除引用 " : "Remove citation ") + title}
              onClick={() => void run(async () => live?.apply({ remove: c.id }))}><Trash2 /></button>
          </div>;
        })}
        {packet?.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
      </div>
      <footer><button type="button" disabled={!packet?.bibliography} onClick={() => jump("bibliography")}><BookMarked />{zh ? "查看参考文献" : "Go to references"} · {packet?.items.length ?? 0}</button></footer>
    </> : <>
      <label className="ms-cite-search"><Search />
        <input type="search" autoFocus placeholder={zh ? "搜索标题、作者或 DOI" : "Title, author or DOI"}
          aria-label={zh ? "搜索文献库" : "Search library"} value={query}
          onChange={e => { setQuery(e.target.value); setNotice(""); }} />
      </label>
      <div className="ms-cite-results">
        {searchError ? <p role="alert">{searchError}</p> : searching ? <p>{zh ? "搜索中…" : "Searching…"}</p>
          : !hits.length && <p>{zh ? "未找到文献" : "No matching articles"}</p>}
        {hits.map(result => {
          const { article_id: id, title } = result.hit;
          const name = title || result.article?.title || id;
          return <label key={id} title={name}>
            <input type="checkbox" checked={selected.has(id)} disabled={disabled} onChange={() => {
              const next = new Map(selected);
              if (next.has(id)) next.delete(id);
              else next.set(id, name);
              setSelected(next);
              setNotice("");
            }} />
            <span>{name}<small>{describe(result)}</small></span>
          </label>;
        })}
      </div>
      <footer>
        {selected.size > 0 && <div>{[...selected].map(([id, title]) =>
          <button key={id} type="button" title={title} disabled={disabled} onClick={() => {
            const next = new Map(selected);
            next.delete(id);
            setSelected(next);
          }}><span>{title}</span><X /></button>)}</div>}
        <button type="button" className="ms-insert" onClick={() => void run(insert)}
          disabled={!selected.size || disabled || !styles.some(s => s.id === style)}>
          {busy ? "…" : (zh ? "插入引用" : "Insert citation")}{selected.size ? " · " + selected.size : ""}
        </button>
        <small>{zh ? "在光标处插入，文末书目自动更新。" : "Insert at the cursor. References update automatically."}</small>
      </footer>
    </>}
  </aside>;
}

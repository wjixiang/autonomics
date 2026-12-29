import { BookOpenText, Maximize2, Minimize2, Omega, Quote, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ViewerController, ViewerOutline } from "@p10node/office-engine";
import { manuscriptEditor } from "./word-live-review";
import { manuscriptIndex } from "./word-manuscript";
import type { WordSession } from "./word-revisions";
import "./word-writing.css";
import { WordCitationPanel } from "./word-citation-panel";

type Props = {
  session: WordSession;
  zh: boolean;
  controller: ViewerController;
  outline: ViewerOutline | null;
  dirty: boolean;
  saving: boolean;
};

const symbols = [
  ["Greek", "希腊字母", "αβγδεζηθικλμνξοπρστυφχψωΔΣΩ"],
  ["Math", "数学", "±×÷−≈≠≤≥∞∑√∝∂∇→↔"],
  ["Units & text", "单位与标点", "°℃‰·²³⁻¹₀₁₂₃₄–—†‡"],
];

function ManuscriptPanel({ session, zh, controller, outline, close }: Props & { close: () => void }) {
  const [tab, setTab] = useState<"sections" | "captions" | "checks">("sections");
  const editor = manuscriptEditor(session.client);
  const [version, setVersion] = useState(0);
  // The controller suppresses identical outlines. Track writes separately so
  // editing body text refreshes counts without rescanning on caret movement.
  useEffect(() => {
    if (!editor) return;
    let timer = 0;
    let last = -1;
    const unsubscribe = editor.subscribeState(() => {
      if (last === editor.writes) return;
      last = editor.writes;
      clearTimeout(timer);
      timer = window.setTimeout(() => setVersion(last), 250);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [editor]);
  const index = useMemo(() => {
    const rows = editor?.allParas() ?? [];
    const fields = session.citations;
    const bibliography = fields.packet && rows.find(row => row.p.runs.some(run => fields.key(run) === "bibliography"));
    return manuscriptIndex(rows, outline, bibliography?.pa);
  }, [session, editor, outline, version]);
  const tabs = {
    sections: zh ? "章节" : "Sections",
    captions: zh ? "图表" : "Captions",
    checks: zh ? "待检查" : "Checks",
  };
  const empty = {
    sections: zh ? "输入正文或添加标题后，章节会显示在这里。" : "Start typing or add headings to see sections.",
    captions: zh ? "未发现题注。可用“图 1”“表 1”或题注样式。" : "No captions found. Use Figure 1, Table 1 or the Caption style.",
    checks: zh ? "未发现 TODO、待补充等标记或常见引用错误。" : "No TODOs, placeholders or common reference errors found.",
  };
  const format = (n: number) => n.toLocaleString(zh ? "zh-CN" : "en-US");
  const active = outline?.items.find(item => item.current)?.id;
  return <aside className="ms-panel" aria-label={zh ? "手稿导航" : "Manuscript navigation"}>
    <header><strong>{zh ? "手稿" : "Manuscript"}</strong>
      <button type="button" aria-label={zh ? "关闭手稿导航" : "Close manuscript"} onClick={close}><X /></button>
    </header>
    <div className="ms-stats">
      <div><strong>{format(index.body)}</strong>{zh ? "不含参考文献" : "Excl. references"}</div>
      <div><strong>{format(index.total)}</strong>{zh ? "全文估算字数" : "Est. total words"}</div>
    </div>
    <p>{zh ? "统计可编辑段落，含标题和表格。汉字按字计，章节包含子节。" :
      "Editable text, including headings and tables. Each Han character counts as one. Sections include subsections."}</p>
    <div className="ms-tabs">
      {(["sections", "captions", "checks"] as const).map(key =>
        <button type="button" key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>
          {tabs[key]} {index[key].length}
        </button>)}
    </div>
    <div className="ms-list" key={tab}>
      {!index[tab].length && <p>{empty[tab]}</p>}
      {index[tab].map((item, i) => {
        const section = tab === "sections" ? index.sections[i] : undefined;
        const title = item.title || (zh ? "开篇" : "Opening");
        return <button type="button" key={item.id + "-" + i} title={title}
          aria-current={section && item.id === active ? "location" : undefined}
          style={{ paddingInlineStart: 10 + (section?.level ?? 0) * 10 }}
          onClick={event => {
            controller.goto(item.id);
            if (event.currentTarget.closest(".word-workspace")!.clientWidth < 760) close();
          }}>
          <span>{title}</span>{section && <small>{format(section.count)}</small>}
        </button>;
      })}
    </div>
  </aside>;
}

export default function WordWriting(props: Props) {
  const { zh, session, dirty, saving } = props;
  const [panel, setPanel] = useState<"outline" | "citations" | null>(null);
  const [palette, setPalette] = useState(false);
  const [focus, setFocus] = useState(false);
  const [hint, setHint] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const workspace = bar.current?.closest<HTMLElement>(".word-workspace");
    if (!workspace || !(palette || focus || panel)) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (workspace.querySelector('[role="dialog"], .de-find')) return;
      if (palette) setPalette(false);
      else if (panel) setPanel(null);
      else setFocus(false);
      event.stopPropagation();
    };
    const outside = (event: PointerEvent) => {
      if (!bar.current?.contains(event.target as Node)) setPalette(false);
    };
    workspace.addEventListener("keydown", dismiss);
    if (palette) document.addEventListener("pointerdown", outside, true);
    return () => {
      workspace.removeEventListener("keydown", dismiss);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [palette, focus, panel]);
  const focusLabel = focus ? (zh ? "退出专注" : "Exit focus") : (zh ? "专注写作" : "Focus");
  function insert(symbol: string) {
    const editor = manuscriptEditor(session.client);
    if (!editor?.input.sel() || editor.input.isComposing) {
      setHint(true);
      return;
    }
    editor.insertText(symbol);
    setHint(false);
    setPalette(false);
  }
  return <>
    <WordCitationPanel {...props} bar={bar} open={panel === "citations"} close={() => setPanel(null)} />
    {panel === "outline" && <ManuscriptPanel {...props} close={() => setPanel(null)} />}
    <div ref={bar} className="ms-bar" data-focus={focus} onMouseDown={event => event.preventDefault()}>
      <button type="button" aria-pressed={panel === "outline"} onClick={() => { setPalette(false); setPanel(panel === "outline" ? null : "outline"); }}>
        <BookOpenText />{zh ? "手稿" : "Manuscript"}
      </button>
      <button type="button" aria-pressed={panel === "citations"}
        onClick={() => { setPalette(false); setPanel(panel === "citations" ? null : "citations"); }}>
        <Quote />{zh ? "引用" : "Citations"}
      </button>
      <button type="button" aria-expanded={palette} onClick={() => { setHint(false); setPalette(!palette); }}>
        <Omega />{zh ? "符号" : "Symbols"}
      </button>
      {palette && <div className="ms-palette">
        <header><strong>{zh ? "插入符号" : "Insert symbol"}</strong>
          <button type="button" aria-label={zh ? "关闭符号" : "Close symbols"} onClick={() => setPalette(false)}><X /></button>
        </header>
        {symbols.map(([en, cn, chars]) => <div key={en}>
          <p>{zh ? cn : en}</p>
          {Array.from(chars, char => <button type="button" key={char} onClick={() => insert(char)}>{char}</button>)}
        </div>)}
        {hint && <p role="status">{zh ? "请先在正文中放置光标。" : "Place the cursor in the document first."}</p>}
      </div>}
      <span>{saving ? (zh ? "保存中…" : "Saving…") : dirty ? (zh ? "未保存" : "Unsaved") : ""}</span>
      <button type="button" title={focusLabel} aria-label={focusLabel} aria-pressed={focus}
        onClick={() => { setPalette(false); setPanel(null); setFocus(!focus); }}>
        {focus ? <Minimize2 /> : <Maximize2 />}<span>{focusLabel}</span>
      </button>
    </div>
  </>;
}

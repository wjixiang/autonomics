import { readContextImage, supportsContextImage, useContextCollector, type ContextResource } from "@/features/context";
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type MutableRefObject, type PointerEvent, type ReactNode } from "react";
import {
  ArrowUpRight, Check, Circle, Copy, Download, Eraser, Hand, Highlighter, LoaderCircle, MessageSquarePlus, Minus, Pencil,
  Plus, Redo2, Square, Trash2, Type, Undo2, Paperclip,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { Popover, PopoverContent } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { newId } from "@/lib/utils";
import { drawMarks, hitDrawing, markupSize, type ImageSize, type Mark, type Point } from "./drawing";
import { moveNote, notePoints, NoteMarker, NotesPanel, removeMark } from "./notes";
import { MarkupToolbar } from "./markup-toolbar";
import { useImageZoom, type ImageViewportState } from "./use-image-zoom";

const TOOLS = {
  pen: Pencil, highlight: Highlighter, arrow: ArrowUpRight, rectangle: Square,
  ellipse: Circle, text: Type, eraser: Eraser,
};
type Tool = keyof typeof TOOLS;
type Mode = "grab" | "annotate" | "draw";
export type MarkupTarget = { selector: string; left: number; top: number; right: number; bottom: number };
export type MarkupHistory = { before: Mark[][]; marks: Mark[]; after: Mark[][] };

function updateHistory(history: MarkupHistory, action: Mark[] | "undo" | "redo"): MarkupHistory {
  const { before, marks, after } = history;
  if (action === "undo") {
    const previous = before.at(-1);
    return previous ? { before: before.slice(0, -1), marks: previous, after: [marks, ...after] } : history;
  }
  if (action === "redo") {
    const next = after[0];
    return next ? { before: [...before, marks], marks: next, after: after.slice(1) } : history;
  }
  return { before: [...before.slice(-49), marks], marks: action, after: [] };
}

type Gesture =
  | { pointer: number; pan: Point; scroll: Point }
  | { pointer: number; mark: Mark; start: Point; index?: number };

export function ImageMarkupView({
  title, bytes, contentType, renderHeader, onCloseStateChange, onHistoryChange,
  initialHistory, initialTarget, initialNoteIndex, contextSource, testId, alt = title, src, wheelZoom = false, viewportClassName = "", initialMode = "grab",
  onEditingChange, onCollect, noteOffset = 0, previousDescription, viewportRef,
}: {
  title: string;
  bytes?: Uint8Array;
  contentType?: string;
  src?: string;
  wheelZoom?: boolean;
  viewportClassName?: string;
  initialMode?: Mode;
  noteOffset?: number;
  previousDescription?: string;
  viewportRef?: MutableRefObject<ImageViewportState | null>;
  onEditingChange?: (editing: boolean) => void;
  onCollect?: (resource: ContextResource) => boolean;
  renderHeader: (controls: ReactNode) => ReactNode;
  onCloseStateChange?: (dirty: boolean, saving: boolean) => void;
  onHistoryChange?: (history: MarkupHistory) => void;
  initialHistory?: MarkupHistory;
  initialTarget?: MarkupTarget;
  initialNoteIndex?: number;
  contextSource?: { source: string; location: NonNullable<ContextResource["location"]> };
  alt?: string;
  testId?: string;
}) {
  const { t } = useTranslation("acp", { keyPrefix: "image" });
  const collectToTray = useContextCollector();
  const add = onCollect ?? collectToTray;
  const { t: contextText } = useTranslation("context");
  const [source, setSource] = useState("");
  const [failed, setFailed] = useState(false);
  const [natural, setNatural] = useState<ImageSize>();
  const { scroller, image, scale, zoom, changeZoom, resetZoom } = useImageZoom(natural, wheelZoom, viewportRef, failed);
  const [mode, setMode] = useState<Mode>(initialMode);
  const [hovered, setHovered] = useState<number>();
  const [noteColor, setNoteColor] = useState("#305cdb");
  const [tool, setTool] = useState<Tool>("pen");
  const [weight, setWeight] = useState(1);
  const [color, setColor] = useState("#ff5656");
  const [history, edit] = useReducer(updateHistory, initialHistory ?? { before: [], marks: [], after: [] });
  const { before, marks, after } = history;
  const [preview, setPreview] = useState<{ mark: Mark; index?: number }>();
  const [editor, setEditor] = useState<{ mark: Mark; index?: number; anchor: Point } | undefined>(() => {
    const mark = initialNoteIndex === undefined ? undefined : marks[initialNoteIndex];
    return mark?.kind === "note" ? { mark, index: initialNoteIndex, anchor: mark.points[0] } : undefined;
  });
  const [collecting, setCollecting] = useState(false);
  const [collected, setCollected] = useState<Mark[]>();
  useEffect(() => {
    if (!collected) return;
    const timer = window.setTimeout(() => setCollected(undefined), 2000);
    return () => window.clearTimeout(timer);
  }, [collected]);
  const textInput = useRef<HTMLTextAreaElement>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const gesture = useRef<Gesture | null>(null);

  useEffect(() => {
    setFailed(false);
  }, [bytes, contentType, src]);

  useEffect(() => {
    if (!bytes) return;
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: contentType }));
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [bytes, contentType]);
  const editing = Boolean(editor);
  useLayoutEffect(() => {
    onEditingChange?.(editing);
  }, [editing, onEditingChange]);
  const dirty = Boolean(marks.length || editor?.mark.text?.trim());
  useLayoutEffect(() => {
    onCloseStateChange?.(dirty, false);
  }, [dirty, onCloseStateChange]);
  useLayoutEffect(() => () => onCloseStateChange?.(false, false), [onCloseStateChange]);

  useLayoutEffect(() => {
    onHistoryChange?.(history);
  }, [history, onHistoryChange]);

  const size = natural ? markupSize(natural) : { width: 1, height: 1 };
  const { width, height } = size;
  const draft = editor?.mark.kind === "note" ? editor.mark : undefined;
  const active = draft ? editor?.index ?? marks.length : hovered;
  const notePreview = preview?.mark.kind === "note" ? preview.mark : undefined;
  const drawingPreview = notePreview ? undefined : preview?.mark;
  const drawingEditor = draft ? undefined : editor;

  function describeMarks(items = marks) {
    return [previousDescription, ...items.map(mark =>
      mark.kind === "note" ? `${mark.number}. ${mark.text}` : mark.text)].filter(Boolean).join("\n");
  }

  useLayoutEffect(() => {
    const ctx = overlay.current?.getContext("2d");
    if (!ctx || !natural) return;
    ctx.clearRect(0, 0, width, height);
    const visible = [...marks];
    if (drawingPreview) visible.push(drawingPreview);
    if (drawingEditor) visible[drawingEditor.index ?? visible.length] = drawingEditor.mark;
    drawMarks(ctx, visible.filter(mark => mark.kind !== "note"), { width, height }, drawingEditor?.mark);
  }, [natural, width, height, marks, drawingPreview, drawingEditor]);

  function setToolMode(next: Mode) {
    gesture.current = null;
    setPreview(undefined);
    setHovered(undefined);
    setMode(next);
    scroller.current?.focus({ preventScroll: true });
  }

  function editNote(index: number) {
    const mark = marks[index];
    setToolMode("annotate");
    setEditor({ mark, index, anchor: mark.points[0] });
    overlay.current?.parentElement?.querySelector(`[data-note-index="${index}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function newNote(position: Point): Mark {
    const number = Math.max(noteOffset, ...marks.map(mark => mark.number ?? 0)) + 1;
    return { kind: "note", points: [position], color: noteColor, number, text: "" };
  }

  function loadImage(element: HTMLImageElement) {
    const { naturalWidth, naturalHeight } = element;
    if (!naturalWidth || !naturalHeight) {
      setFailed(true);
      return;
    }
    const dimensions = { width: naturalWidth, height: naturalHeight };
    setNatural(dimensions);
    if (initialMode === "annotate" && !initialTarget && !editor) scroller.current?.focus({ preventScroll: true });
    if (initialTarget && !natural) {
      const { left, top, right, bottom, selector } = initialTarget;
      const { width, height } = markupSize(dimensions);
      const anchor = { x: left * width, y: top * height };
      const points = [anchor, { x: right * width, y: bottom * height }];
      setEditor({ mark: { ...newNote(anchor), points, selector }, anchor });
    }
  }

  function closeEditor() {
    setEditor(undefined);
    setHovered(undefined);
    scroller.current?.focus({ preventScroll: true });
  }

  function saveEditor() {
    if (!editor) return marks;
    const mark = { ...editor.mark, text: editor.mark.text?.trim() };
    if (mark.text === "") return marks;
    let next = marks;
    if (editor.index === undefined) next = [...marks, mark];
    else if (mark.text !== marks[editor.index].text || mark.color !== marks[editor.index].color ||
        mark.points !== marks[editor.index].points) {
      next = marks.map((item, index) => index === editor.index ? mark : item);
    }
    if (next !== marks) edit(next);
    if (mark.kind === "note") setNoteColor(mark.color);
    closeEditor();
    return next;
  }

  function point(event: PointerEvent<HTMLDivElement>): Point {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(width, (event.clientX - bounds.left) / bounds.width * width)),
      y: Math.max(0, Math.min(height, (event.clientY - bounds.top) / bounds.height * height)),
    };
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary || gesture.current) return;
    const scroll = scroller.current;
    const pointer = event.pointerId;
    event.preventDefault();
    function beginPan(element: HTMLDivElement) {
      gesture.current = {
        pointer, pan: { x: event.clientX, y: event.clientY },
        scroll: { x: element.scrollLeft, y: element.scrollTop },
      };
      event.currentTarget.setPointerCapture(pointer);
    }
    if (!scroll) return;
    if (event.altKey) return beginPan(scroll);
    const marker = (event.target as Element).closest<HTMLElement>("[data-note-index]");
    const noteIndex = marker ? Number(marker.dataset.noteIndex) : undefined;
    if (editor && (!draft || noteIndex !== active)) {
      root.current?.querySelector("textarea")?.focus();
      return;
    }
    const position = point(event);
    const ctx = overlay.current?.getContext("2d");
    const erasing = mode === "draw" && tool === "eraser";
    const hitTest = mode === "grab" || (mode === "draw" && (erasing || tool === "text"));
    const index = noteIndex ?? (ctx && hitTest ? hitDrawing(ctx, marks, position, size) : -1);
    if (erasing) {
      if (index >= 0) edit(removeMark(marks, index, noteOffset));
      setHovered(undefined);
      return;
    }
    if (noteIndex !== undefined) {
      gesture.current = { pointer, start: position, mark: draft ?? marks[noteIndex], index: noteIndex };
    } else if (index >= 0 && (mode === "grab" || (mode === "draw" && tool === "text"))) {
      setEditor({ mark: marks[index], index, anchor: position });
      return;
    } else if (mode === "grab") {
      scroll.focus({ preventScroll: true });
      return beginPan(scroll);
    } else if (mode === "annotate") {
      gesture.current = { pointer, start: position, mark: newNote(position) };
    } else if (tool === "text") {
      setEditor({ anchor: position, mark: { kind: "text", points: [position], color, weight, text: "" } });
      return;
    } else if (tool !== "eraser") {
      const mark = { kind: tool, points: [position], color, weight };
      gesture.current = { pointer, mark, start: position };
      setPreview({ mark });
    }
    if (!editor) scroll?.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(pointer);
  }

  function updateMark(gesture: Extract<Gesture, { mark: Mark }>, event: PointerEvent<HTMLDivElement>) {
    const { mark, start, index } = gesture;
    const end = point(event);
    if (mark.kind !== "note") return extend(mark, end);
    const bounds = event.currentTarget.getBoundingClientRect();
    if (index === undefined) return { ...mark, points: notePoints(start, end, size, bounds) };
    const distance = Math.hypot((end.x - start.x) * bounds.width / width, (end.y - start.y) * bounds.height / height);
    return distance < 5 ? mark : moveNote(mark, start, end, size);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const active = gesture.current;
    if (active?.pointer !== event.pointerId) return;
    if ("pan" in active) {
      scroller.current?.scrollTo(active.scroll.x + active.pan.x - event.clientX, active.scroll.y + active.pan.y - event.clientY);
    } else {
      const mark = updateMark(active, event);
      if (mark.kind !== "note") active.mark = mark;
      setPreview({ mark, index: active.index });
    }
  }

  function extend(mark: Mark, position: Point): Mark {
    const freehand = mark.kind === "pen" || mark.kind === "highlight";
    const last = mark.points.at(-1)!;
    if (freehand && Math.hypot(last.x - position.x, last.y - position.y) < 0.75) return mark;
    return { ...mark, points: [...(freehand ? mark.points : mark.points.slice(0, 1)), position] };
  }

  function finish(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const active = gesture.current;
    if (active?.pointer !== event.pointerId) return;
    gesture.current = null;
    setPreview(undefined);
    if (!commit || !("mark" in active)) return;
    const mark = updateMark(active, event);
    if (mark.kind !== "note") {
      edit([...marks, mark]);
    } else if (active.index === undefined) {
      setEditor({ mark, anchor: mark.points[0] });
    } else if (editor) {
      setEditor({ ...editor, mark });
    } else if (mark === active.mark) {
      editNote(active.index);
    } else {
      edit(marks.map((item, i) => i === active.index ? mark : item));
    }
  }

  function snapshot(items = marks) {
    if (!image.current || !natural) throw new Error(t("loadFailed"));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(t("exportFailed"));
    ctx.drawImage(image.current, 0, 0, width, height);
    drawMarks(ctx, items, { width, height });
    return canvas;
  }

  async function collect() {
    if (!contextSource || collecting) return;
    setCollecting(true);
    try {
      // Include a pending note in both the rendered PNG and its text metadata.
      const items = draft ? saveEditor() : marks;
      const original = !items.length && bytes && contentType && supportsContextImage(contentType);
      const content = original ? await readContextImage(new Blob([bytes as BlobPart], { type: contentType })) : snapshot(items).toDataURL("image/png");
      if (content === "data:,") throw new Error(t("exportFailed"));
      const resource: ContextResource = {
        kind: "image", id: newId(), title,
        scope: original && natural ? `${natural.width} × ${natural.height}` : `${width} × ${height}`, source: contextSource.source,
        location: { ...contextSource.location, originalSize: natural, markupCanvas: { width, height }, marks: items },
        content,
        description: describeMarks(items),
      };
      if (!add?.(resource)) {
        toast.error(contextText("workbench:reader.selectAgentFirst"));
        return;
      }
      setCollected(items);
      toast.success(contextText("tray.collected"));
    } catch {
      toast.error(t("exportFailed"));
    } finally {
      setCollecting(false);
    }
  }

  async function copy() {
    try {
      const canvas = snapshot();
      const description = describeMarks();
      await navigator.clipboard.write([new ClipboardItem({
        ...(description ? { "text/plain": new Blob([description], { type: "text/plain" }) } : {}),
        "image/png": new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error(t("exportFailed"))), "image/png")),
      })]);
      toast.success(t("copied"));
    } catch {
      toast.error(t("copyFailed"));
    }
  }

  function download() {
    try {
      const link = document.createElement("a");
      link.href = snapshot().toDataURL("image/png");
      if (link.href === "data:,") throw new Error(t("exportFailed"));
      link.download = `${title.replace(/\.\w+$/, "")}-markup.png`;
      link.click();
    } catch {
      toast.error(t("exportFailed"));
    }
  }

  function toolButton(label: string, Icon: typeof Hand, action: () => void, options: { pressed?: boolean; disabled?: boolean } = {}) {
    return <Button key={label} size="icon-sm" variant={options.pressed ? "secondary" : "ghost"}
      aria-label={label} aria-pressed={options.pressed} title={label} disabled={options.disabled} onClick={action}><Icon /></Button>;
  }

  const visible = [...marks];
  if (draft) visible[editor?.index ?? visible.length] = draft;
  if (notePreview) visible[preview?.index ?? visible.length] = notePreview;
  const busy = Boolean(editor || preview);
  const saved = collected === marks && !busy;
  const canCollect = natural && !failed && !collecting && !preview && (!editor || draft?.text?.trim());
  const noteCount = marks.filter(mark => mark.kind === "note").length;

  return (
    <div ref={root} className="@container flex min-h-0 min-w-0 flex-1 flex-col" data-testid={testId}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape" && (draft || gesture.current || (!editor && mode !== "grab"))) {
          event.preventDefault();
          event.stopPropagation();
          if (gesture.current) {
            gesture.current = null;
            setPreview(undefined);
          } else if (draft) closeEditor();
          else setToolMode("grab");
          return;
        }
        if (busy || event.target instanceof HTMLElement && event.target.closest("input,textarea,select")) return;
        if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "z") {
          event.preventDefault();
          event.stopPropagation();
          edit(event.shiftKey ? "redo" : "undo");
        } else if (event.key === "Enter" && mode === "annotate" && event.target === scroller.current && natural) {
          event.preventDefault();
          const bounds = overlay.current!.getBoundingClientRect();
          const view = scroller.current.getBoundingClientRect();
          const center = { x: (view.left + view.width / 2 - bounds.left) / bounds.width * width,
            y: (view.top + view.height / 2 - bounds.top) / bounds.height * height };
          setEditor({ mark: newNote(center), anchor: center });
        }
      }}>
      {renderHeader(<div className="flex min-w-0 items-center gap-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none]">
        {toolButton(t("zoomOut"), Minus, () => changeZoom(1 / 1.25), { disabled: !natural })}
        <output className="min-w-12 text-center text-xs tabular-nums">{Math.round(scale * 100)}%</output>
        {toolButton(t("zoomIn"), Plus, () => changeZoom(1.25), { disabled: !natural })}
        <Button size="sm" variant="ghost" disabled={!natural} onClick={() => resetZoom(null)}>{t("fit")}</Button>
        <Button size="sm" variant="ghost" disabled={!natural} onClick={() => resetZoom(1)}>100%</Button>
        {natural && <span className="mx-1 hidden shrink-0 text-xs tabular-nums text-muted-foreground @min-[550px]:inline">{natural.width} × {natural.height}</span>}
      </div>)}

      <div className="flex min-h-0 flex-1 flex-col bg-muted/35 @min-[680px]:flex-row">
        <div className="@container/stage relative flex min-h-0 min-w-0 flex-1 flex-col">
          <div className={`min-h-0 flex-1 overflow-auto overscroll-contain outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring ${viewportClassName}`} ref={scroller} tabIndex={0} aria-label={t("viewport")}>
            {failed ? <p role="alert" className="p-4 text-destructive">{t("loadFailed")}</p> : (
              <div className="grid min-h-full min-w-full w-max place-items-center p-4">
                <div className="relative shrink-0 touch-none" onPointerDown={start} onPointerMove={move}
                  onPointerUp={event => finish(event, true)} onPointerCancel={event => finish(event, false)}
                  onLostPointerCapture={event => finish(event, false)}
                  onDoubleClick={() => { if (!editor && mode === "grab") resetZoom(zoom === null ? 1 : null); }}
                  style={natural ? { width: natural.width * scale, height: natural.height * scale } : undefined}>
                  {(src || source) && <img ref={image} src={src || source} alt={alt} draggable={false}
                    className={natural ? "block size-full select-none" : "invisible absolute size-px"}
                    onLoad={event => loadImage(event.currentTarget)} onError={() => setFailed(true)} />}
                  {editor && !draft && <span ref={anchor} className="pointer-events-none absolute size-px"
                    style={{ left: editor.anchor.x / width * 100 + "%", top: editor.anchor.y / height * 100 + "%" }} />}
                  {natural && <canvas ref={overlay} width={width} height={height} aria-hidden="true" data-testid="image-markup-canvas"
                    className={`absolute inset-0 size-full touch-none ${mode === "grab" ? "cursor-grab active:cursor-grabbing" : "cursor-crosshair"}`} />}
                  {visible.map((mark, index) => mark.kind === "note" && (
                    <NoteMarker key={index} mark={mark} index={index} selected={active === index || mark === notePreview}
                      size={size} interactive={(!editor || (Boolean(draft) && active === index)) && (mode !== "draw" || tool === "eraser")}
                      onHover={setHovered} onEdit={() => { if (!editor) editNote(index); }} />
                  ))}
                </div>
              </div>
            )}
          </div>
          <MarkupToolbar>
            {([["grab", Hand], ["annotate", MessageSquarePlus], ["draw", Pencil]] as const).map(([item, Icon]) =>
              <Button key={item} size="sm" className="@max-[600px]/stage:px-1.5" variant={mode === item ? "default" : "ghost"} aria-pressed={mode === item}
                aria-label={t(item)} title={t(item)} disabled={!natural || busy}
                onClick={() => setToolMode(mode === item ? "grab" : item)}>
                <Icon />
                <span className="hidden @min-[600px]/stage:inline">{t(item)}</span>
                {item === "annotate" && noteCount > 0 && <span className="hidden @min-[420px]/stage:inline text-xs tabular-nums">{noteCount}</span>}
                {item === "annotate" && mode === item && <kbd className="hidden rounded bg-white/20 px-1 text-[10px] @min-[600px]/stage:inline">Esc</kbd>}
              </Button>)}
            {mode === "draw" && (Object.entries(TOOLS) as [Tool, typeof Hand][]).map(([item, Icon]) =>
              toolButton(t(item), Icon, () => setTool(item), { pressed: tool === item, disabled: Boolean(editor) }))}
            {mode === "draw" && tool !== "eraser" && <>
              <input type="color" className="size-7 rounded border bg-background p-0.5"
                aria-label={t("color")} title={t("color")} value={color} onChange={event => setColor(event.target.value)} />
              <div className="flex items-center rounded-md border">
                {([0.5, 1, 2] as const).map(factor => {
                  const label = t(tool === "text" ? "fontSize" : "strokeWidth", { percent: factor * 100 });
                  return <button key={factor} type="button" aria-pressed={factor === weight} aria-label={label} title={label}
                    className="grid size-6 place-items-center rounded hover:bg-muted aria-pressed:bg-accent aria-pressed:text-primary"
                    onClick={() => setWeight(factor)}>
                    {tool === "text" ? <span style={{ fontSize: 8 + factor * 5 }}>A</span>
                      : <span className="rounded-full bg-current" style={{ width: factor * 7, height: factor * 7 }} />}
                  </button>;
                })}
              </div>
            </>}
            <div className="mx-1 hidden h-5 border-l @min-[420px]/stage:block" />
            {toolButton(t("undo"), Undo2, () => edit("undo"), { disabled: !before.length || busy })}
            {toolButton(t("redo"), Redo2, () => edit("redo"), { disabled: !after.length || busy })}
            {toolButton(t("clear"), Trash2, () => edit([]), { disabled: !marks.length || busy })}
            {toolButton(t("copy"), Copy, () => void copy(), { disabled: !natural || busy })}
            {toolButton(t("download"), Download, download, { disabled: !natural || busy })}
            {contextSource && add && (
              <Button size="sm" variant="secondary" className="px-1.5 text-primary @min-[760px]/stage:px-2"
                aria-label={contextText("tray.add")} title={contextText(saved ? "tray.collected" : "tray.add")}
                disabled={!canCollect || saved} onClick={() => void collect()}>
                {collecting ? <LoaderCircle className="animate-spin" /> : saved ? <Check /> : <Paperclip />}
                <span className="hidden @min-[760px]/stage:inline">{contextText(saved ? "tray.collected" : "tray.add")}</span>
              </Button>
            )}
          </MarkupToolbar>
        </div>
        {mode === "annotate" && <NotesPanel marks={marks} active={active} draft={draft}
          onDraft={mark => setEditor(current => current && { ...current, mark })} onSave={saveEditor} onCancel={closeEditor}
          onEdit={editNote} onRemove={index => { edit(removeMark(marks, index, noteOffset)); closeEditor(); }}
          onHover={setHovered} onClose={() => setToolMode("grab")} />}
      </div>

      {editor && !draft && <Popover open onOpenChange={open => { if (!open) setEditor(undefined); }}>
        <PopoverContent container={root.current} anchor={anchor} initialFocus={editor.mark.text !== undefined ? textInput : true} sideOffset={16} aria-label={t(editor.mark.kind)}>
          <form className="flex flex-col gap-2" onSubmit={event => {
            event.preventDefault();
            saveEditor();
          }}>
            <div className="flex items-center gap-2">
              <input type="color" className="size-6 rounded border bg-background p-0.5" aria-label={t("color")}
                value={editor.mark.color} onChange={event => setEditor({ ...editor, mark: { ...editor.mark, color: event.target.value } })} />
              <span className="font-medium">{t(editor.mark.kind)} {editor.mark.number}</span>
              {editor.index !== undefined && <Button className="ml-auto" type="button" variant="ghost" size="icon-sm"
                aria-label={t("deleteMark")} title={t("deleteMark")} onClick={() => {
                  edit(marks.filter((_, index) => index !== editor.index));
                  setEditor(undefined);
                }}><Trash2 /></Button>}
            </div>
            {editor.mark.text !== undefined && <textarea ref={textInput} rows={1}
              aria-label={t("labelText")}
              placeholder={t("labelText")}
              className="resize-y rounded-md border bg-background px-2 py-1.5 text-sm"
              maxLength={160}
              onKeyDown={event => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              value={editor.mark.text} onChange={event => setEditor({ ...editor, mark: { ...editor.mark, text: event.target.value } })} />}
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditor(undefined)}>{t("cancel")}</Button>
              <Button type="submit" size="sm" disabled={editor.mark.text?.trim() === ""}>{t("apply")}</Button>
            </div>
          </form>
        </PopoverContent>
      </Popover>}
    </div>
  );
}

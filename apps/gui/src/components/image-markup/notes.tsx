import { useTranslation } from "react-i18next";
import { CornerDownLeft, MessageSquarePlus, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ImageSize, Mark, Point } from "./drawing";

// Pins use one point. Boxes store the top-left and bottom-right corners
// in the same coordinates as the drawing canvas (including saved PDF pages).
export function notePoints(start: Point, end: Point, size: ImageSize, bounds: DOMRect) {
  const dx = Math.abs(end.x - start.x) * bounds.width / size.width;
  const dy = Math.abs(end.y - start.y) * bounds.height / size.height;
  if (Math.max(dx, dy) < 5 || Math.min(dx, dy) < 2) return [start];
  return [
    { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y) },
    { x: Math.max(start.x, end.x), y: Math.max(start.y, end.y) },
  ];
}

export function moveNote(mark: Mark, start: Point, end: Point, size: ImageSize): Mark {
  const [a, b = a] = mark.points;
  const dx = Math.max(-a.x, Math.min(size.width - b.x, end.x - start.x));
  const dy = Math.max(-a.y, Math.min(size.height - b.y, end.y - start.y));
  return { ...mark, selector: undefined, points: mark.points.map(({ x, y }) => ({ x: x + dx, y: y + dy })) };
}

export function removeMark(marks: Mark[], index: number, offset: number) {
  let number = offset;
  return marks.filter((_, i) => index !== i).map(mark =>
    mark.kind === "note" ? { ...mark, number: ++number } : mark);
}

function Badge({ mark }: { mark: Mark }) {
  return <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1 text-[11px] font-semibold text-white tabular-nums shadow-sm [text-shadow:0_1px_2px_#0009]"
    style={{ backgroundColor: mark.color }}>{mark.number}</span>;
}

export function NoteMarker({ mark, index, size, selected, interactive, onHover, onEdit }: {
  mark: Mark;
  index: number;
  size: ImageSize;
  selected: boolean;
  interactive: boolean;
  onHover: (index?: number) => void;
  onEdit: () => void;
}) {
  const { t } = useTranslation("acp", { keyPrefix: "image" });
  const [a, b] = mark.points;
  const x = a.x / size.width * 100;
  const y = a.y / size.height * 100;
  const label = t("noteNumber", { number: mark.number });
  return (
    <button type="button" data-note-index={index} disabled={!interactive}
      aria-label={mark.text ? `${label} · ${mark.text}` : label} title={mark.text}
      className={`absolute touch-none cursor-grab rounded-xs focus-visible:outline-2 focus-visible:outline-ring active:cursor-grabbing disabled:pointer-events-none ${selected ? "z-10" : ""}`}
      style={b ? {
        left: `${x}%`, top: `${y}%`, width: `${(b.x - a.x) / size.width * 100}%`, height: `${(b.y - a.y) / size.height * 100}%`,
        backgroundColor: `${mark.color}26`, boxShadow: `inset 0 0 0 2px ${mark.color}${selected ? ", inset 0 0 0 5px #ffda55" : ""}`,
      } : { left: `${x}%`, top: `${y}%`, width: 22, height: 22, transform: "translate(-50%, -50%)" }}
      onPointerEnter={() => onHover(index)} onPointerLeave={() => onHover()}
      onFocus={() => onHover(index)} onBlur={() => onHover()}
      onClick={event => { if (event.detail === 0) onEdit(); }}>
      <span className={`absolute ${b ? "top-0 left-0" : "top-1/2 left-1/2"} flex -translate-1/2 rounded-full ring-2 ring-white shadow-md ${selected && !b ? "outline-3 outline-offset-2 outline-amber-300" : ""}`}>
        <Badge mark={mark} />
      </span>
    </button>
  );
}

export function NotesPanel({ marks, active, draft, onDraft, onSave, onCancel, onEdit, onRemove, onHover, onClose }: {
  marks: Mark[];
  active?: number;
  draft?: Mark;
  onDraft: (mark: Mark) => void;
  onSave: () => void;
  onCancel: () => void;
  onEdit: (index: number) => void;
  onRemove: (index: number) => void;
  onHover: (index?: number) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("acp", { keyPrefix: "image" });
  const notes = marks.flatMap((mark, index) => mark.kind === "note" ? [{ mark, index }] : []);
  return (
    <aside aria-label={t("notes")}
      className="m-2 flex max-h-[45%] min-h-0 shrink-0 flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-md @min-[680px]:ml-0 @min-[680px]:max-h-[calc(100%-1rem)] @min-[680px]:w-[clamp(240px,25%,320px)] @min-[680px]:self-start">
      <header className="flex shrink-0 items-center gap-2 border-b py-1.5 pr-2 pl-3">
        <h3 className="text-sm font-semibold">{t("notes")}</h3>
        <span className="text-xs text-muted-foreground tabular-nums" aria-live="polite">{notes.length}</span>
        <Button variant="ghost" size="icon-sm" className="ml-auto" aria-label={t("hideNotes")} title={t("hideNotes")}
          disabled={Boolean(draft)} onClick={onClose}><X /></Button>
      </header>
      <div className="min-h-0 overflow-y-auto overscroll-contain p-2">
        {draft && (
          <form className="flex flex-col gap-2 rounded-lg border bg-background/50 p-2" onSubmit={event => {
            event.preventDefault();
            if (draft.text?.trim()) onSave();
          }}>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Badge mark={draft} />
              {active === marks.length ? t("newNote") : t("noteNumber", { number: draft.number })}
              <input type="color" aria-label={t("color")} title={t("color")} className="ml-auto size-5 cursor-pointer"
                value={draft.color} onChange={event => onDraft({ ...draft, color: event.target.value })} />
            </div>
            {draft.selector && <code className="truncate text-xs text-muted-foreground" title={draft.selector}>{draft.selector}</code>}
            <textarea autoFocus rows={2} maxLength={2000} aria-label={t("noteText")} placeholder={t("noteText")}
              className="min-h-10 resize-y rounded bg-transparent px-1 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring/40"
              value={draft.text} onChange={event => onDraft({ ...draft, text: event.target.value })}
              onKeyDown={event => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }} />
            <div className="flex items-center justify-end gap-1">
              <Button variant="ghost" size="xs" onClick={onCancel}>{t("cancel")}</Button>
              <Button type="submit" size="xs" disabled={!draft.text?.trim()}>{t("apply")}<CornerDownLeft aria-hidden /></Button>
            </div>
          </form>
        )}
        {!draft && !notes.length && <MessageSquarePlus className="mx-auto my-3 size-5 text-muted-foreground" aria-hidden />}
        {notes.map(({ mark, index }) => (
          <div key={index} className={`flex items-start gap-1 rounded-md p-1 hover:bg-muted ${active === index ? "bg-muted" : ""}`}
            onPointerEnter={() => onHover(index)} onPointerLeave={() => onHover()}>
            <button type="button" className="flex min-w-0 flex-1 items-start gap-2 rounded p-1 text-left text-sm"
              disabled={Boolean(draft)} onClick={() => onEdit(index)} onFocus={() => onHover(index)} onBlur={() => onHover()}>
              <Badge mark={mark} /><span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{mark.text}</span>
            </button>
            <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-destructive"
              disabled={Boolean(draft)} onClick={() => onRemove(index)}
              aria-label={t("removeNote", { number: mark.number })} title={t("deleteMark")}><Trash2 /></Button>
          </div>
        ))}
      </div>
      <p className="border-t px-3 py-2 text-xs text-muted-foreground">{t("noteHint")}</p>
    </aside>
  );
}

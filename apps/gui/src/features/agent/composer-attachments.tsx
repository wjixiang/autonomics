import { ChangeSet, type EditorState, StateEffect, StateField, Transaction } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { invertedEffects, isolateHistory } from "@codemirror/commands";
import { useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useTranslation } from "react-i18next";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { X } from "lucide-react";
import { ContextPreview, ContextResourceIcon, contextKindLabel, resourceKey, type ContextResource } from "@/features/context";

export type Chip = {
  resource: ContextResource;
  token: string;
  from: number;
  preview: (resource: ContextResource) => void;
};

function Attachment({ chip, remove }: { chip: Chip; remove: () => void }) {
  const { t } = useTranslation("context");
  const { resource, token, preview } = chip;
  const { title } = resource;
  return (
    <span className="mx-0.5 inline-flex max-w-full max-md:my-0.5 items-center rounded-md border border-border bg-secondary align-middle text-xs text-muted-foreground">
      <button type="button" className="flex min-w-0 items-center gap-1 px-1.5 max-md:min-h-7 max-md:px-2 max-md:text-[13px] hover:text-foreground"
        title={t("draftAttachments.previewTitle", { title })} onClick={() => preview(resource)}>
        <ContextResourceIcon resource={resource} />
        <span className="max-w-48 truncate">{token.slice(1, -1)}</span>
      </button>
      {resource.kind !== "image" && (
        <button type="button" className="grid size-8 md:size-4 shrink-0 place-items-center hover:text-foreground"
          aria-label={t("draftAttachments.removeAttachment", { title })} onClick={remove}>
          <X className="size-3" />
        </button>
      )}
    </span>
  );
}

class AttachmentWidget extends WidgetType {
  private root?: Root;
  constructor(readonly chip: Chip) { super(); }
  eq(other: AttachmentWidget) { return this.chip.resource === other.chip.resource && this.chip.token === other.chip.token; }
  toDOM(view: EditorView) {
    const host = document.createElement("span");
    host.dataset.composerAttachment = this.chip.resource.kind;
    host.onmousedown = event => event.preventDefault();
    this.root = createRoot(host);
    this.root.render(<Attachment chip={this.chip} remove={() => removeAttachment(view, this.chip.resource)} />);
    return host;
  }
  destroy() {
    const root = this.root;
    queueMicrotask(() => root?.unmount());
  }
}

// Keep readable references in the prompt. Only references backed by an
// explicit attachment become widgets, including when undo restores one.
const setChips = StateEffect.define<Chip[]>();
export const attachmentField = StateField.define<Chip[]>({
  create: () => [],
  update(chips, tr) {
    for (const effect of tr.effects) if (effect.is(setChips)) return effect.value;
    if (!tr.docChanged || !chips.length) return chips;
    // Map the actual range, so a typed copy of the label stays plain text.
    const mapped = chips.flatMap(chip => {
      let from = tr.changes.mapPos(chip.from, 1);
      if (tr.newDoc.sliceString(from, from + chip.token.length) !== chip.token) {
        if (!tr.isUserEvent("move")) return [];
        from = tr.newDoc.toString().indexOf(chip.token);
        if (from < 0) return [];
      }
      return [from === chip.from ? chip : { ...chip, from }];
    });
    return mapped.length === chips.length && mapped.every((chip, i) => chip === chips[i]) ? chips : mapped;
  },
});

function buildDecorations(state: EditorState) {
  return Decoration.set(state.field(attachmentField).map(chip => {
    return Decoration.replace({ widget: new AttachmentWidget(chip) }).range(chip.from, chip.from + chip.token.length);
  }), true);
}

const decorations = StateField.define({
  create: buildDecorations,
  update(value, tr) {
    return tr.docChanged || tr.startState.field(attachmentField) !== tr.state.field(attachmentField)
      ? buildDecorations(tr.state) : value;
  },
  provide: field => EditorView.decorations.from(field),
});

export const attachmentExtensions = [
  attachmentField,
  decorations,
  EditorView.atomicRanges.of(view => view.state.field(decorations)),
  invertedEffects.of(tr => tr.startState.field(attachmentField) === tr.state.field(attachmentField)
    ? [] : [setChips.of(tr.startState.field(attachmentField))]),
];

export function removeAttachment(view: EditorView, resource: ContextResource) {
  const chip = view.state.field(attachmentField).find(item => resourceKey(item.resource) === resourceKey(resource));
  if (!chip) return;
  const { from } = chip;
  view.dispatch({ changes: { from, to: from + chip.token.length }, annotations: isolateHistory.of("full") });
  view.focus();
}

export function syncAttachments(view: EditorView, resources: ContextResource[], preview: Chip["preview"], restore: boolean) {
  const previous = view.state.field(attachmentField);
  const text = view.state.doc.toString();
  const chips: Chip[] = [];
  const removed = previous.filter(chip => !resources.some(item => resourceKey(item) === resourceKey(chip.resource)));
  const changes = removed.map(({ token, from }) => ({ from, to: from + token.length }));
  const deletion = view.state.changes(changes);
  const anchor = deletion.mapPos(view.state.selection.main.from);
  const inserted = new Set<Chip>();
  let insert = "";
  for (const resource of resources) {
    const existing = previous.find(chip => resourceKey(chip.resource) === resourceKey(resource));
    if (existing) {
      chips.push(existing.resource === resource ? existing : { ...existing, resource });
      continue;
    }
    const image = resource.kind === "image";
    const label = image ? contextKindLabel.image : resource.title.replace(/[\r\n\[\]]/g, " ").trim() || contextKindLabel[resource.kind];
    let number = image ? 1 : 0;
    let token: string;
    do {
      token = number ? `[${label} #${number}]` : `[${label}]`;
      number++;
    } while (chips.some(chip => chip.token === token) || (!restore && text.includes(token)));
    const restoredAt = restore ? text.indexOf(token) : -1;
    if (restoredAt >= 0) {
      chips.push({ resource, token, preview, from: restoredAt });
    } else {
      const chip = { resource, token, preview, from: anchor + insert.length };
      chips.push(chip);
      inserted.add(chip);
      insert += token;
    }
  }
  if (chips.length === previous.length && chips.every((chip, i) => chip === previous[i])) return;
  const edits = deletion.compose(ChangeSet.of({ from: anchor, insert }, deletion.newLength));
  const next = chips.map(chip => {
    if (inserted.has(chip)) return chip;
    return { ...chip, from: edits.mapPos(chip.from, 1) };
  });
  view.dispatch({
    changes: edits,
    effects: setChips.of(next),
    ...(insert ? { selection: { anchor: anchor + insert.length }, scrollIntoView: true } : {}),
    annotations: insert || changes.length ? isolateHistory.of("full") : Transaction.addToHistory.of(false),
  });
}

export function AttachmentPreviews({ chips, preview, setPreview, remove }: {
  chips: Chip[];
  preview: ContextResource | null;
  setPreview: (resource: ContextResource | null) => void;
  remove: (resource: ContextResource) => void;
}) {
  const { t } = useTranslation("context");
  const images = chips.filter(chip => chip.resource.kind === "image");
  const strip = useRef<HTMLElement>(null);
  const lastImage = images.at(-1)?.resource.id;
  useEffect(() => {
    const el = strip.current;
    if (el && el.scrollWidth > el.clientWidth) el.scrollLeft = el.scrollWidth;
  }, [lastImage]);
  return <>
    {images.length > 0 && (
      <section ref={strip} aria-label={t("draftAttachments.sectionLabel")} className="flex gap-3 overflow-x-auto overscroll-x-contain px-3 pt-3 [scrollbar-width:none] md:flex-wrap md:gap-2 md:overflow-visible">
        {images.map(({ resource, token }) => (
          <div key={resourceKey(resource)} className="relative size-14 shrink-0 md:size-12">
            <button type="button" className="size-full overflow-hidden rounded-lg border border-border"
              aria-label={resource.title} title={t("draftAttachments.previewTitle", { title: resource.title })}
              onClick={() => setPreview(resource)}>
              <img alt="" className="size-full object-cover" src={resource.content} />
              <span className="absolute bottom-0 left-0 rounded bg-black/75 px-1 text-[10px] text-white">{token.slice(token.lastIndexOf("#"), -1)}</span>
            </button>
            <button type="button" className="absolute -right-1 -top-1 grid size-6 md:size-4 max-md:after:absolute max-md:after:-inset-1.5 place-items-center rounded-full border border-border bg-card text-muted-foreground hover:text-foreground"
              aria-label={t("draftAttachments.removeAttachment", { title: resource.title })} onClick={() => remove(resource)}>
              <X className="size-3" />
            </button>
          </div>
        ))}
      </section>
    )}
    {preview && (
      <Dialog open onOpenChange={open => { if (!open) setPreview(null); }}>
        <DialogContent className="max-h-[calc(var(--app-height,100dvh)*0.85)] overflow-y-auto overscroll-contain sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="break-words pr-6">{preview.title}</DialogTitle>
            <DialogDescription>{contextKindLabel[preview.kind]} · {preview.scope}</DialogDescription>
          </DialogHeader>
          <ContextPreview resource={preview} />
        </DialogContent>
      </Dialog>
    )}
  </>;
}

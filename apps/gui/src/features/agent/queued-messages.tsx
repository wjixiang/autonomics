import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Clock,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownRight,
  GripVertical,
  ListEnd,
  Loader2,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { parseContextMessage, serializeContext } from "@/features/context/context-model";
import { cn } from "@/lib/utils";
import type { QueuedMessage } from "@/types";

export type QueuedMessagesProps = {
  messages: QueuedMessage[];
  onEdit?: (id: string, text: string) => Promise<void> | void;
  onDelete?: (id: string) => Promise<void> | void;
  onReorder?: (orderedIds: string[]) => Promise<void> | void;
  onSteer?: (id: string) => Promise<void> | void;
};

/**
 * Queued messages waiting for the agent to pick up, rendered as a rounded card
 * directly above the composer: a collapsible `Queued` header and single-line
 * rows with drag/button reordering, inline editing, copy, delete, and a
 * right-aligned `Steer` action to interrupt the active turn and run next.
 */
export function QueuedMessages({
  messages,
  onEdit,
  onDelete,
  onReorder,
  onSteer,
}: QueuedMessagesProps) {
  const { t } = useTranslation("agent");
  const listId = useId();
  // Open while there is something to show; the header folds it to a count.
  const [folded, setFolded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  useEffect(() => {
    if (!messages.length) {
      setFolded(false);
      setEditingId(null);
    } else if (editingId && !messages.some((m) => String(m.id) === editingId)) {
      setEditingId(null);
    }
  }, [messages, editingId]);

  const mutableIds = useMemo(
    () =>
      messages
        .filter((item) => item.status === "queued" && item.mutable !== false && typeof item.id === "string")
        .map((item) => String(item.id)),
    [messages],
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  if (!messages.length) return null;

  const commitReorder = async (nextIds: string[]) => {
    if (!onReorder) return;
    try {
      await onReorder(nextIds);
    } catch {
      toast.error(t("queued.reorderFailed"));
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = mutableIds.indexOf(String(active.id));
    const newIndex = mutableIds.indexOf(String(over.id));
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
    void commitReorder(arrayMove(mutableIds, oldIndex, newIndex));
  };

  const handleMoveBy = (id: string, delta: -1 | 1) => {
    const index = mutableIds.indexOf(id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= mutableIds.length) return;
    void commitReorder(arrayMove(mutableIds, index, target));
  };

  return (
    <div data-agent-queue="" className="agent-content-width relative shrink-0 px-2 pb-1.5 pt-2 sm:px-3">
      <section
        aria-label={t("queued.ariaLabel")}
        className="mx-auto w-full rounded-2xl border border-border bg-card/85 text-xs text-muted-foreground shadow-xs"
      >
        <div className="flex h-9 items-center gap-1 px-2">
          <button
            type="button"
            aria-expanded={!folded}
            aria-controls={listId}
            aria-label={t("queued.toggle")}
            onClick={() => setFolded((open) => !open)}
            className="group/queue-header inline-flex h-6 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="truncate font-medium text-foreground group-hover/queue-header:text-accent-foreground">
              {folded ? t("queued.queuedCount", { count: messages.length }) : t("queued.queued")}
            </span>
            {folded
              ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              : <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
          </button>
        </div>
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis]}
          onDragEnd={handleDragEnd}
        >
          <SortableContext items={mutableIds} strategy={verticalListSortingStrategy}>
            <ol
              id={listId}
              hidden={folded}
              className="max-h-52 space-y-0.5 overflow-y-auto px-1.5 pb-2"
            >
              {messages.map((item) => {
                const stringId = String(item.id);
                const mutableIndex =
                  item.status === "queued" && item.mutable !== false && typeof item.id === "string"
                    ? mutableIds.indexOf(stringId)
                    : -1;
                return (
                  <QueuedRow
                    key={item.id}
                    message={item}
                    mutableIndex={mutableIndex}
                    mutableCount={mutableIds.length}
                    editing={editingId === stringId}
                    onStartEdit={() => setEditingId(stringId)}
                    onStopEdit={() => setEditingId(null)}
                    onEdit={onEdit}
                    onDelete={onDelete}
                    onMoveUp={onReorder ? () => handleMoveBy(stringId, -1) : undefined}
                    onMoveDown={onReorder ? () => handleMoveBy(stringId, 1) : undefined}
                    onSteer={onSteer}
                  />
                );
              })}
            </ol>
          </SortableContext>
        </DndContext>
      </section>
    </div>
  );
}

type QueuedRowProps = {
  message: QueuedMessage;
  mutableIndex: number;
  mutableCount: number;
  editing: boolean;
  onStartEdit: () => void;
  onStopEdit: () => void;
  onEdit?: (id: string, text: string) => Promise<void> | void;
  onDelete?: (id: string) => Promise<void> | void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onSteer?: (id: string) => Promise<void> | void;
};

function QueuedRow({
  message,
  mutableIndex,
  mutableCount,
  editing,
  onStartEdit,
  onStopEdit,
  onEdit,
  onDelete,
  onMoveUp,
  onMoveDown,
  onSteer,
}: QueuedRowProps) {
  const { t, i18n } = useTranslation("agent");
  const parsed = parseContextMessage(message.text);
  const text = parsed?.text ?? message.text;
  const sending = message.status === "sending";
  const isMutable = mutableIndex >= 0;
  const canReorder = isMutable && mutableCount > 1 && Boolean(onMoveUp && onMoveDown) && !editing;
  const canEdit = isMutable && Boolean(onEdit);
  const canDelete = isMutable && Boolean(onDelete);
  const canSteer = isMutable && message.scheduledAt == null && Boolean(onSteer);

  const [editDraft, setEditDraft] = useState(text);
  const [busyAction, setBusyAction] = useState<"edit" | "delete" | "steer" | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!editing) return;
    setEditDraft(text);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
    });
  }, [editing, text]);

  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: String(message.id),
    disabled: !canReorder,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("queued.copied"));
    } catch {
      toast.error(t("queued.copyFailed"));
    }
  }

  async function saveEdit() {
    if (!onEdit || !isMutable || busyAction) return;
    const trimmed = editDraft.trim();
    const hasRefs = Boolean(parsed?.resources.length);
    if (!trimmed && !hasRefs) return;
    const nextPayload = editDraft + serializeContext(parsed?.resources ?? []);
    if (nextPayload === message.text) {
      onStopEdit();
      return;
    }
    setBusyAction("edit");
    try {
      await onEdit(String(message.id), nextPayload);
      onStopEdit();
    } catch {
      toast.error(t("queued.editFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDelete() {
    if (!onDelete || !isMutable || busyAction) return;
    setBusyAction("delete");
    try {
      await onDelete(String(message.id));
    } catch {
      toast.error(t("queued.deleteFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSteer() {
    if (!onSteer || !isMutable || busyAction) return;
    setBusyAction("steer");
    try {
      await onSteer(String(message.id));
    } catch {
      toast.error(t("queued.steerFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  const refCount = parsed?.resources.length ?? 0;

  return (
    <li
      ref={setNodeRef}
      style={style}
      data-queued-message-id={message.id}
      data-queued-message-state={message.status}
      data-queued-dragging={isDragging ? "true" : undefined}
      className={cn(
        "group/queued relative flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 outline-none transition-colors",
        editing
          ? "bg-muted/60 ring-1 ring-ring/50"
          : "hover:bg-foreground/5 focus-within:bg-foreground/5",
        isDragging && "z-10 bg-accent/80 shadow-sm ring-1 ring-border",
      )}
    >
      {/* Left queue indicator / drag handle */}
      {sending ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
      ) : canReorder ? (
        <button
          type="button"
          data-queued-drag-handle=""
          aria-label={t("queued.dragHandle")}
          title={t("queued.dragHandle")}
          className="flex size-5 shrink-0 cursor-grab items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:cursor-grabbing"
          {...attributes}
          {...listeners}
        >
          <ListEnd
            className={cn(
              "size-3.5",
              isDragging ? "hidden" : "group-hover/queued:hidden group-focus-within/queued:hidden",
            )}
            aria-hidden="true"
          />
          <GripVertical
            className={cn(
              "size-3.5",
              isDragging ? "block" : "hidden group-hover/queued:block group-focus-within/queued:block",
            )}
            aria-hidden="true"
          />
        </button>
      ) : (
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
          <ListEnd className="size-3.5" aria-hidden="true" />
        </span>
      )}

      {message.taskLabel && <span className="max-w-40 truncate text-xs text-primary" title={message.taskLabel}>{message.taskLabel}</span>}
      {message.scheduledAt != null && (
        <span className="flex shrink-0 items-center gap-1">
          <Clock className="size-3" aria-hidden="true" />
          <time dateTime={new Date(message.scheduledAt).toISOString()}>
            {t("queued.scheduledAt", {
              time: new Date(message.scheduledAt).toLocaleString(i18n.resolvedLanguage, {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })}
          </time>
        </span>
      )}

      {/* Center: inline editor or clean single-line text + optional compact badges */}
      {editing ? (
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <textarea
            ref={textareaRef}
            rows={1}
            data-queued-edit-input=""
            aria-label={t("queued.editInput")}
            value={editDraft}
            disabled={busyAction === "edit"}
            onChange={(event) => {
              setEditDraft(event.target.value);
              const el = event.target;
              el.style.height = "auto";
              el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onStopEdit();
                return;
              }
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void saveEdit();
              }
            }}
            className="min-w-0 flex-1 resize-none bg-transparent text-sm leading-snug text-foreground outline-none placeholder:text-muted-foreground"
          />
          <button
            type="button"
            data-queued-edit-save=""
            disabled={busyAction === "edit" || (!editDraft.trim() && refCount === 0)}
            aria-label={t("queued.saveEdit")}
            title={t("queued.saveEdit")}
            onClick={() => void saveEdit()}
            className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
          >
            {busyAction === "edit"
              ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              : <Check className="size-3.5" aria-hidden="true" />}
          </button>
          <button
            type="button"
            data-queued-edit-cancel=""
            disabled={busyAction === "edit"}
            aria-label={t("queued.cancelEdit")}
            title={t("queued.cancelEdit")}
            onClick={onStopEdit}
            className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <p
              className="min-w-0 truncate text-sm text-foreground"
              title={text}
              onDoubleClick={canEdit ? onStartEdit : undefined}
            >
              {text}
            </p>
            {sending && (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                {t("queued.sending")}
              </span>
            )}
            {refCount > 0 && (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                {t("queued.attachedRefs", { count: refCount })}
              </span>
            )}
          </div>

          {/* Right actions: hover utility buttons + always-visible Steer */}
          <div className="flex shrink-0 items-center gap-0.5">
            <div className="pointer-events-none flex items-center gap-0.5 opacity-0 transition-opacity group-hover/queued:pointer-events-auto group-hover/queued:opacity-100 group-focus-within/queued:pointer-events-auto group-focus-within/queued:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
              {canReorder && (
                <>
                  <button
                    type="button"
                    data-queued-move-up=""
                    disabled={mutableIndex === 0 || busyAction !== null}
                    aria-label={t("queued.moveUp")}
                    title={t("queued.moveUp")}
                    onClick={onMoveUp}
                    className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-30"
                  >
                    <ArrowUp className="size-3" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    data-queued-move-down=""
                    disabled={mutableIndex === mutableCount - 1 || busyAction !== null}
                    aria-label={t("queued.moveDown")}
                    title={t("queued.moveDown")}
                    onClick={onMoveDown}
                    className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-30"
                  >
                    <ArrowDown className="size-3" aria-hidden="true" />
                  </button>
                </>
              )}
              {canEdit && (
                <button
                  type="button"
                  data-queued-edit=""
                  disabled={busyAction !== null}
                  aria-label={t("queued.edit")}
                  title={t("queued.edit")}
                  onClick={onStartEdit}
                  className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
                >
                  <Pencil className="size-3" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                aria-label={t("queued.copy")}
                title={t("queued.copy")}
                onClick={() => void copy()}
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <Copy className="size-3" aria-hidden="true" />
              </button>
              {canDelete && (
                <button
                  type="button"
                  data-queued-delete=""
                  disabled={busyAction !== null}
                  aria-label={t("queued.delete")}
                  title={t("queued.delete")}
                  onClick={() => void handleDelete()}
                  className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/15 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
                >
                  {busyAction === "delete"
                    ? <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                    : <Trash2 className="size-3" aria-hidden="true" />}
                </button>
              )}
            </div>
            {canSteer && (
              <button
                type="button"
                data-queued-steer=""
                disabled={busyAction !== null}
                aria-label={t("queued.steer")}
                title={t("queued.steerTitle")}
                onClick={() => void handleSteer()}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
              >
                {busyAction === "steer"
                  ? <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  : <CornerDownRight className="size-3" aria-hidden="true" />}
                <span>{t("queued.steer")}</span>
              </button>
            )}
          </div>
        </>
      )}
    </li>
  );
}

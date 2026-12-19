// Port of Orca's NativeChatMessageRail.tsx: a column of ticks beside the transcript, one
// per user message. Hovering the rail opens a filterable message list panel and syncs the
// hovered tick to the corresponding row; clicking any tick or row jumps directly to it.

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { railItemLabel } from "./rail-label";
import { selectRailTicks, type RailItems } from "./rail-items";
import { RailMessagePanel } from "./rail-message-panel";
import { useMessageRail, type MessageRailState } from "./use-message-rail";
import { useRailListOpen } from "./use-rail-list-open";

const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;
/** Nominal line height for line-mode wheel deltas, which arrive as ~3 per notch. */
const WHEEL_LINE_PX = 16;

function railKeyStep(key: string, index: number, count: number): number | null {
  if (key === "ArrowDown") return index + 1;
  if (key === "ArrowUp") return index - 1;
  if (key === "Home") return 0;
  return key === "End" ? count - 1 : null;
}

export const TranscriptRail = memo(function TranscriptRail({
  rail,
  viewport,
  mountedKey,
  onReveal,
  listEnabled = true,
}: {
  rail: RailItems;
  viewport: HTMLElement | null;
  /** Changes whenever the transcript window mounts a different set of rows. */
  mountedKey: unknown;
  /** Mounts a message the transcript window left out. */
  onReveal?: (id: number) => void;
  /** The conversation's transcript is shown: the list may open. */
  listEnabled?: boolean;
}): React.JSX.Element | null {
  const { t } = useTranslation("agent");
  const state = useMessageRail({ viewport, rail, mountedKey, onReveal });
  const railRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();
  const { items, focusId, hoveredId, onHover, pendingId } = state;
  const canOpenList = state.visible && listEnabled;
  const list = useRailListOpen({ enabled: canOpenList, railRef, panelRef });
  const { openerId } = list;
  const ticks = useMemo(
    () =>
      selectRailTicks({
        items,
        keepIds: [state.activeId, openerId, focusId, pendingId, hoveredId],
        maxTicks: state.maxTicks,
      }),
    [items, state.activeId, openerId, focusId, pendingId, hoveredId, state.maxTicks],
  );
  const positions = useMemo(() => new Map(items.map((item, index) => [item.id, index])), [items]);
  // Picks resolve against committed rows, so a stale row cannot start a jump.
  const itemsRef = useRef(items);
  useLayoutEffect(() => {
    itemsRef.current = items;
  }, [items]);

  const { dropOpener } = list;
  useEffect(() => {
    if (openerId !== null && !positions.has(openerId)) dropOpener();
  }, [dropOpener, openerId, positions]);

  const wasOpenRef = useRef(list.open);
  useEffect(() => {
    if (wasOpenRef.current && !list.open) onHover(null);
    wasOpenRef.current = list.open;
  }, [list.open, onHover]);

  const clearHover = useCallback(() => onHover(null), [onHover]);

  // A message an arrow key asked to focus, whose tick may not be drawn until the next render.
  const focusRequest = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (focusRequest.current !== focusId) return;
    const index = ticks.findIndex((item) => item.id === focusId);
    if (index !== -1) {
      focusRequest.current = null;
      railRef.current?.querySelectorAll("button")[index]?.focus();
    }
  }, [focusId, railRef, ticks]);

  if (!state.visible) return null;

  // One tab stop for the whole rail; arrow keys walk it from there.
  const restingTabId =
    [focusId, state.activeId].find((id) => id !== null && ticks.some((item) => item.id === id)) ?? ticks[0]?.id;
  // While focus is in the list, Shift+Tab returns to the tick that opened it.
  const tabId =
    list.open && list.mode === "focus" && openerId != null && ticks.some((item) => item.id === openerId)
      ? openerId
      : restingTabId;

  const focusTick = (id: number | null) => {
    const tick = Array.from(railRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
      (button) => button.dataset.transcriptRailTick === String(id),
    );
    if (tick && !tick.closest("[inert]") && tick.getClientRects().length > 0) tick.focus();
  };
  const pickListed = (id: number) => {
    const item = itemsRef.current.find((candidate) => candidate.id === id);
    if (!item) return;
    const restoreTo = list.mode === "focus" ? openerId : null;
    list.close("pick");
    if (restoreTo !== null) focusTick(restoreTo);
    state.onSelect(item);
  };

  return (
    <>
      <div
        ref={railRef}
        role="toolbar"
        data-transcript-rail=""
        aria-label={t("transcript.railLabel")}
        aria-orientation="vertical"
        data-list-open={list.open || undefined}
        onPointerEnter={list.pointerEnter}
        onPointerLeave={(event) => {
          list.pointerLeave(event);
          if (!list.open) onHover(null);
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) state.onFocusItem(null);
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented) return;
          if (event.altKey && event.key === "ArrowDown") {
            if (
              canOpenList &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.shiftKey &&
              event.target instanceof HTMLButtonElement &&
              event.target.dataset.transcriptRailTick === String(tabId)
            ) {
              event.preventDefault();
              list.openFromKeyboard(tabId ?? null);
            }
            return;
          }
          // Through every message, not only the drawn ticks: a long thread samples them.
          const next = railKeyStep(
            event.key,
            items.findIndex((item) => item.id === tabId),
            items.length,
          );
          if (next === null) return;
          event.preventDefault();
          const item = items[next];
          if (item) {
            focusRequest.current = item.id;
            state.onFocusItem(item.id);
          }
        }}
        // Forward wheel deltas to the overlaid transcript, converting platform line/page units to pixels.
        onWheel={(event) => {
          const element = viewport;
          if (!element || event.ctrlKey) return;
          const scale =
            event.deltaMode === WHEEL_DELTA_LINE
              ? WHEEL_LINE_PX
              : event.deltaMode === WHEEL_DELTA_PAGE
                ? element.clientHeight
                : 1;
          element.scrollTop += event.deltaY * scale;
        }}
        // Subtle at rest; hover, keyboard focus, or an open list expands and brightens ticks.
        className="group/rail absolute top-1/2 right-2.5 z-10 flex w-6 -translate-y-1/2 flex-col"
      >
        {ticks.map((item) => {
          // Hover ownership overrides scroll-position highlighting.
          const lit = item.id === (hoveredId ?? state.activeId);
          const pending = item.id === pendingId;
          const tabStop = item.id === tabId;
          const opensList = canOpenList && tabStop;
          return (
            <button
              key={item.id}
              type="button"
              data-transcript-rail-tick={item.id}
              tabIndex={tabStop ? 0 : -1}
              aria-label={t("transcript.railTickLabel", {
                index: (positions.get(item.id) ?? 0) + 1,
                count: items.length,
                text: railItemLabel(item, t),
              })}
              aria-expanded={opensList ? list.open : undefined}
              aria-controls={opensList && list.open ? panelId : undefined}
              aria-keyshortcuts={opensList ? "Alt+ArrowDown" : undefined}
              aria-current={item.id === state.activeId ? "true" : undefined}
              aria-busy={pending ? true : undefined}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") onHover(item.id);
              }}
              onFocus={() => {
                state.onFocusItem(item.id);
              }}
              onClick={() => {
                if (list.open && list.mode === "focus") list.close("pick");
                state.onSelect(item);
              }}
              // Padding, not a gap, so the pointer never falls between two ticks; 4.5px + 2px tick keeps the 11px hit height.
              className="flex w-full shrink-0 cursor-pointer items-center justify-center rounded-sm py-[4.5px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span
                aria-hidden
                className={cn(
                  "h-[2px] rounded-full transition-[width,background-color] duration-150 ease-out motion-reduce:transition-none",
                  lit
                    ? cn(
                        "w-2.5 group-hover/rail:w-5 group-hover/rail:bg-foreground group-has-[:focus-visible]/rail:w-5 group-has-[:focus-visible]/rail:bg-foreground group-data-list-open/rail:w-5 group-data-list-open/rail:bg-foreground",
                        pending ? "bg-foreground/50" : "bg-foreground/30",
                      )
                    : cn(
                        "w-2 group-hover/rail:w-3 group-hover/rail:bg-foreground/50 group-has-[:focus-visible]/rail:w-3 group-has-[:focus-visible]/rail:bg-foreground/50 group-data-list-open/rail:w-3 group-data-list-open/rail:bg-foreground/50",
                        pending ? "bg-foreground/50" : "bg-foreground/18",
                      ),
                  pending && "animate-pulse motion-reduce:animate-none motion-reduce:opacity-60",
                )}
              />
            </button>
          );
        })}
      </div>
      {list.open ? (
        <RailMessagePanel
          panelRef={panelRef}
          panelId={panelId}
          items={items}
          positions={positions}
          activeId={state.activeId}
          hoveredId={hoveredId}
          mode={list.mode}
          focusRequest={list.focusRequest}
          onPick={pickListed}
          onEscape={() => {
            const restoreTo = openerId;
            list.close("escape");
            focusTick(restoreTo);
          }}
          onPromote={() => {
            onHover(null);
            list.promote(restingTabId ?? null);
          }}
          onFocusLeave={() => list.close("blur")}
          onClearHover={clearHover}
          onPointerEnter={list.pointerEnter}
          onPointerLeave={list.pointerLeave}
        />
      ) : null}
    </>
  );
});

export type { MessageRailState };

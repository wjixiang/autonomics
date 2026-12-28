// Stacked collapsible sections that share a sidebar's height, following
// VS Code's sidebar `SplitView`: each expanded section starts at its natural
// content height, leftover space goes to the last expanded section, a deficit
// is shared proportionally with independent scrolling, a dragged sash resizes
// adjacent expanded sections (persisted), and double-clicking resets sizes.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Splits `available` pixels between views. Each view starts at `base` (a
 * dragged size) or `preferred` (its content height); collapsed views stay at 0.
 * When there is surplus height, each section keeps its desired height and the
 * last expanded section absorbs the remaining space so top sections stay tight.
 * When there is a deficit, height is allocated proportionally (water-filling).
 */
export function allocateSplitHeights(
  available: number,
  preferred: readonly number[],
  base?: readonly (number | null | undefined)[],
): number[] {
  const sizes = preferred.map((want, index) => {
    if (want <= 0) return 0;
    return Math.max(0, base?.[index] ?? want);
  });
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= 0 || available <= 0) return sizes.map(() => 0);

  if (total <= available) {
    let lastExpanded = -1;
    for (let index = sizes.length - 1; index >= 0; index -= 1) {
      if (preferred[index]! > 0) {
        lastExpanded = index;
        break;
      }
    }
    if (lastExpanded >= 0) {
      sizes[lastExpanded] = sizes[lastExpanded]! + (available - total);
    }
    return sizes;
  }

  const flex = sizes.map((size) => size > 0);
  for (let pass = 0; pass < sizes.length; pass += 1) {
    const flexTotal = sizes.reduce((sum, size, index) => sum + (flex[index] ? size : 0), 0);
    if (flexTotal <= 0) break;
    const ratio = available / flexTotal;
    let clipped = false;
    for (let index = 0; index < sizes.length; index += 1) {
      if (!flex[index]) continue;
      const next = sizes[index]! * ratio;
      if (next < 1e-3) {
        sizes[index] = 0;
        flex[index] = false;
        clipped = true;
      } else {
        sizes[index] = next;
      }
    }
    if (!clipped) break;
  }
  return sizes;
}

function loadStoredHeights(storageKey: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] >= 0,
      ),
    );
  } catch {
    return {};
  }
}

export function SplitSectionHeader(props: {
  label: string;
  count?: number;
  countTitle?: string;
  collapsed: boolean;
  onToggle: () => void;
  actions?: ReactNode;
}) {
  return (
    <div className="px-1.5 py-1.5">
      <div className="group/section flex items-center gap-x-1 rounded-md pr-0.5 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-auto min-h-6 min-w-0 flex-1 justify-start px-1.5 py-1 text-left hover:bg-transparent aria-expanded:bg-transparent dark:hover:bg-transparent"
          aria-expanded={!props.collapsed}
          onClick={props.onToggle}
        >
          <span className="min-w-0 flex-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase group-hover/section:text-sidebar-accent-foreground">
            <span className="flex min-w-0 items-center gap-1">
              <span className="min-w-0 truncate" title={props.label}>
                {props.label}
              </span>
              {props.count !== undefined && (
                <span className="shrink-0 text-[11px] font-medium tabular-nums" title={props.countTitle}>
                  {props.count}
                </span>
              )}
              <ChevronDown
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 transition-transform",
                  props.collapsed && "-rotate-90",
                )}
              />
            </span>
          </span>
        </Button>
        {props.actions ? (
          <div className="ml-auto flex shrink-0 items-center justify-end">{props.actions}</div>
        ) : null}
      </div>
    </div>
  );
}

export function SplitSectionPane(props: {
  id: string;
  label: string;
  count?: number;
  countTitle?: string;
  height?: number;
  collapsed: boolean;
  onToggle: () => void;
  stacked?: boolean;
  actions?: ReactNode;
  className?: string;
  bodyClassName?: string;
  /** Optional extra data attributes forwarded to the section root. */
  dataAttrs?: Record<string, string | undefined>;
  children: ReactNode;
}) {
  return (
    <section
      data-split-section={props.id}
      data-collapsed={props.collapsed ? "true" : "false"}
      {...props.dataAttrs}
      className={cn("flex min-h-0 flex-col", props.className)}
      style={props.stacked || props.height === undefined ? undefined : { height: props.height }}
    >
      <div data-split-measure={`header:${props.id}`} className="shrink-0">
        <SplitSectionHeader
          label={props.label}
          count={props.count}
          countTitle={props.countTitle}
          collapsed={props.collapsed}
          onToggle={props.onToggle}
          actions={props.actions}
        />
      </div>
      <div
        hidden={props.collapsed}
        className={cn(props.stacked ? undefined : "min-h-0 flex-1 overflow-y-auto overflow-x-hidden")}
      >
        <div data-split-measure={`body:${props.id}`} className={cn("px-2 pb-2", props.bodyClassName)}>
          {props.children}
        </div>
      </div>
    </section>
  );
}

export type SplitSectionItem = {
  id: string;
  collapsed?: boolean;
  render: (height: number | undefined) => ReactNode;
};

export function SplitSections(props: {
  sections: readonly SplitSectionItem[];
  storageKey: string;
  sashLabel: string;
  sashTitle?: string;
  /** Give fill-height panels equal initial space and scroll when their minimums no longer fit. */
  minBodyHeight?: number;
  /** In stacked mode (e.g. mobile drawer), sections expand naturally without a fixed split container. */
  stacked?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [containerHeight, setContainerHeight] = useState(0);
  const [measured, setMeasured] = useState<Record<string, number>>({});
  const [stored, setStored] = useState<Record<string, number>>(() =>
    loadStoredHeights(props.storageKey),
  );
  const [drag, setDrag] = useState<{
    startY: number;
    index: number;
    sizes: number[];
  } | null>(null);

  const sectionSignature = props.sections
    .map((section) => `${section.id}:${section.collapsed ? 1 : 0}`)
    .join("|");

  useLayoutEffect(() => {
    if (props.stacked) return;
    const root = rootRef.current;
    if (!root) return;
    const measureAll = () => {
      setContainerHeight(root.getBoundingClientRect().height);
      const next: Record<string, number> = {};
      root.querySelectorAll<HTMLElement>("[data-split-measure]").forEach((element) => {
        next[element.dataset.splitMeasure!] = element.getBoundingClientRect().height;
      });
      setMeasured((current) =>
        Object.keys(next).length === Object.keys(current).length &&
        Object.entries(next).every(([key, value]) => current[key] === value)
          ? current
          : next,
      );
    };
    const observed = new Set<HTMLElement>();
    const resizeObserver = new ResizeObserver(measureAll);
    resizeObserver.observe(root);

    const syncObserved = (forceMeasure: boolean) => {
      const currentNodes = new Set(root.querySelectorAll<HTMLElement>("[data-split-measure]"));
      let changed = false;
      for (const element of observed) {
        if (!currentNodes.has(element)) {
          resizeObserver.unobserve(element);
          observed.delete(element);
          changed = true;
        }
      }
      for (const element of currentNodes) {
        if (!observed.has(element)) {
          resizeObserver.observe(element);
          observed.add(element);
          changed = true;
        }
      }
      if (forceMeasure || changed) measureAll();
    };

    syncObserved(true);
    const mutationObserver = new MutationObserver(() => syncObserved(false));
    mutationObserver.observe(root, { childList: true, subtree: true });
    return () => {
      mutationObserver.disconnect();
      resizeObserver.disconnect();
    };
  }, [props.stacked, sectionSignature]);

  if (props.stacked) {
    return (
      <div data-split-sections="" className="flex flex-col">
        {props.sections.map((section, index) => (
          <div key={section.id} className={cn(index > 0 && "border-t border-sidebar-border")}>
            {section.render(undefined)}
          </div>
        ))}
      </div>
    );
  }

  const ids = props.sections.map((section) => section.id);
  const headerHeights = ids.map((id) => measured[`header:${id}`] ?? 0);
  const available = containerHeight - headerHeights.reduce((sum, height) => sum + height, 0);
  const minimum = props.minBodyHeight ?? 0;
  const expandedCount = props.sections.filter(section => !section.collapsed).length;
  const preferred = props.sections.map(section => {
    if (section.collapsed) return 0;
    if (minimum) return Math.max(minimum, available / expandedCount);
    return measured[`body:${section.id}`] ?? 0;
  });
  const hasMeasurement = containerHeight > 0 && headerHeights.some((height) => height > 0);
  const bodyHeights = hasMeasurement
    ? allocateSplitHeights(
        available,
        preferred,
        drag ? drag.sizes : ids.map((id) => stored[id]),
      ).map((size, i) => preferred[i] ? Math.max(minimum, size) : 0)
    : preferred.map(() => 0);

  const findNeighbours = (index: number) => {
    let above = index - 1;
    while (above >= 0 && preferred[above]! <= 0) above -= 1;
    let below = index;
    while (below < preferred.length && preferred[below]! <= 0) below += 1;
    return above >= 0 && below < preferred.length ? { above, below } : null;
  };

  const sashProps = (index: number, resizable: boolean) => ({
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!resizable) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      setDrag({
        startY: event.clientY,
        index,
        sizes: bodyHeights.map((height, at) => (preferred[at]! > 0 ? height : 0)),
      });
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!drag) return;
      const neighbours = findNeighbours(drag.index);
      if (!neighbours) return;
      const sizes = drag.sizes.slice();
      const delta = Math.max(
        minimum - sizes[neighbours.above]!,
        Math.min(sizes[neighbours.below]! - minimum, event.clientY - drag.startY),
      );
      if (delta === 0) return;
      sizes[neighbours.above] = sizes[neighbours.above]! + delta;
      sizes[neighbours.below] = sizes[neighbours.below]! - delta;
      setDrag({ startY: event.clientY, index: drag.index, sizes });
    },
    onPointerUp: () => {
      if (!drag) return;
      const saved: Record<string, number> = {};
      drag.sizes.forEach((size, at) => {
        if (size > 0) saved[ids[at]!] = size;
      });
      try {
        window.localStorage.setItem(props.storageKey, JSON.stringify(saved));
      } catch {
        // Persisting the split is a convenience only.
      }
      setStored(saved);
      setDrag(null);
    },
    onDoubleClick: () => {
      try {
        window.localStorage.removeItem(props.storageKey);
      } catch {
        // Ignore.
      }
      setStored({});
      setDrag(null);
    },
  });

  return (
    <div ref={rootRef} data-split-sections="" className={cn("flex min-h-0 flex-1 flex-col overflow-x-hidden", minimum ? "overflow-y-auto" : "overflow-y-hidden")}>
      {props.sections.map((section, index) => {
        const resizable = index > 0 && findNeighbours(index) !== null;
        const paneHeight = hasMeasurement ? headerHeights[index]! + bodyHeights[index]! : undefined;
        return (
          <div key={section.id} className="contents">
            {index > 0 ? (
              <div
                role="separator"
                aria-orientation="horizontal"
                aria-label={props.sashLabel}
                title={resizable ? props.sashTitle : undefined}
                data-split-sash={section.id}
                className={cn(
                  "group/sash relative z-10 h-0 shrink-0 touch-none select-none",
                  resizable ? "cursor-row-resize" : "cursor-default",
                )}
                {...sashProps(index, resizable)}
              >
                <div className="absolute inset-x-0 -top-1.5 h-3">
                  <div
                    className={cn(
                      "absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-sidebar-border transition-colors",
                      resizable && "group-hover/sash:bg-ring",
                    )}
                  />
                </div>
              </div>
            ) : null}
            <div className="shrink-0" style={paneHeight === undefined ? undefined : { height: paneHeight }}>
              {section.render(paneHeight)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

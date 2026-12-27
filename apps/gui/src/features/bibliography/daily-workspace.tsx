import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { memo, useCallback, useRef, useState, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { BibArticle } from "@/types";
import { manualTags, type BatchPreset } from "./batch-organize";
import {
  inventory,
  readSetting,
  saveSetting,
  type Inventory,
} from "./daily-model";

export const views = [
  ["", "All", "全部"],
  ["added", "Recently added", "最近添加"],
  ["read", "Recently read", "最近阅读"],
  ["unread", "Unread", "未读"],
  ["star", "Starred", "星标"],
  ["missing", "Missing file", "缺少附件"],
  ["abstract", "No abstract", "缺摘要"],
  ["fields", "Incomplete metadata", "字段不全"],
  ["failed", "Extraction failed", "提取失败"],
  ["withdrawn", "Retracted / corrected", "撤稿或更正"],
  ["review", "Needs review", "待复核"],
];
type Flags = Record<
  string,
  { read?: number; star?: boolean; review?: boolean }
>;
type TagConfig = Record<string, { color?: string; digit?: string }>;
export function useDaily(
  articles: BibArticle[],
  checked: string[],
  active: boolean,
  revision: number,
  batch: (ids: string[], preset: BatchPreset) => void,
) {
  const { i18n } = useTranslation();
  const l = (en: string, zh: string) =>
    i18n.language.startsWith("zh") ? zh : en;
  const [view, choose] = useState(() => readSetting("view", ""));
  const [tags, filter] = useState(() => readSetting<string[]>("tags", []));
  const [flags, setFlags] = useState(() => readSetting<Flags>("flags", {}));
  const [prefs, setPrefs] = useState(() =>
    readSetting<TagConfig>("tag-config", {}),
  );

  const [report, load] = useState<Inventory>({ files: [], pending: [] });
  const [warning, warn] = useState("");
  // Search and pagination change the article page, not the library inventory.
  // Share the pending request across effect restarts, including StrictMode.
  const cached = useRef<{
    revision: number;
    scan: boolean;
    request: Promise<Inventory>;
  } | null>(null);
  const scan = view === "missing";
  useEffect(() => {
    if (!active) return;
    let live = true;
    if (cached.current?.revision !== revision || cached.current.scan !== scan) {
      cached.current = { revision, scan, request: inventory(scan) };
    }
    const entry = cached.current;
    void entry.request
      .then((status) => {
        if (live) {
          load(status);
          warn("");
        }
      })
      .catch((e) => {
        if (cached.current === entry) cached.current = null;
        if (live) warn(String(e));
      });
    return () => {
      live = false;
    };
  }, [active, revision, scan]);
  const files = useMemo(() => {
    const index = new Map<string, Inventory["files"]>();
    for (const f of report.files) {
      const list = index.get(f.id) ?? [];
      list.push(f);
      index.set(f.id, list);
    }
    return index;
  }, [report]);
  const groups = useMemo(() => {
    const out = new Map<string, { ids: string[]; manual: number }>();
    for (const article of report.tags ?? []) {
      const manual = new Set(manualTags(article));
      for (const tag of article.keywords ?? []) {
        const group = out.get(tag) ?? { ids: [], manual: 0 };
        group.ids.push(article.id);
        if (manual.has(tag)) group.manual++;
        out.set(tag, group);
      }
    }
    return [...out].sort(([a], [b]) => a.localeCompare(b));
  }, [report.tags]);
  function mark(id: string, patch: Flags[string]) {
    const next = { ...flags, [id]: { ...flags[id], ...patch } };
    setFlags(next);
    saveSetting("flags", next);
  }
  const visible = useMemo(
    () =>
      articles
        .filter((a) => {
          if (!tags.every((tag) => a.keywords?.includes(tag))) return false;
          const mark = flags[a.id];
          const list = files.get(a.id) ?? [];
          switch (view) {
            case "added":
              return (
                Date.parse(a.created_at ?? "") > Date.now() - 30 * 86400000
              );
            case "read":
              return (mark?.read ?? 0) > Date.now() - 30 * 86400000;
            case "unread":
              return !mark?.read;
            case "star":
              return mark?.star;
            case "missing":
              return !list.length || list.some((f) => f.missing);
            case "abstract":
              return !a.abstract_text?.trim();
            case "fields":
              return !a.authors?.length || !a.year || !a.title;
            case "failed":
              return list.some((f) => /fail|error/i.test(f.status));
            case "withdrawn":
              return /retract|erratum|correction|撤稿|更正/i.test(
                [a.title, ...(a.pub_types ?? []), a.extra_fields?.status].join(
                  " ",
                ),
              );
            case "review":
              return mark?.review || a.extra_fields?.needs_review === "true";
            default:
              return true;
          }
        })
        .sort((a, b) =>
          view === "read"
            ? (flags[b.id]?.read ?? 0) - (flags[a.id]?.read ?? 0)
            : view === "added"
              ? Date.parse(b.created_at!) - Date.parse(a.created_at!)
              : 0,
        ),
    [articles, tags, view, flags, files],
  );
  const toggleTag = useCallback(
    (tag: string) => {
      const next = tags.includes(tag)
        ? tags.filter((v) => v !== tag)
        : [...tags, tag];
      filter(next);
      saveSetting("tags", next);
    },
    [tags],
  );
  useEffect(() => {
    if (!active) return;
    function press(e: KeyboardEvent) {
      if (
        e.isComposing ||
        e.ctrlKey ||
        e.altKey ||
        e.metaKey ||
        !/^\d$/.test(e.key) ||
        document.querySelector("dialog[open]") ||
        (e.target as HTMLElement)?.closest?.(
          "input,textarea,select,[contenteditable]",
        )
      )
        return;
      const tag = groups.find(([tag]) => prefs[tag]?.digit === e.key)?.[0];
      if (tag) {
        e.preventDefault();
        if (checked.length)
          batch(checked, { operation: "add-tags", value: tag });
        else toggleTag(tag);
      }
    }
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, [active, checked, batch, groups, prefs, toggleTag]);
  const panel = (
    <section className="space-y-1 border-t p-2 text-xs">
      <select
        aria-label={l("Pinned view", "固定视图")}
        className="w-full rounded border p-1"
        value={view}
        onChange={(e) => {
          choose(e.target.value);
          saveSetting("view", e.target.value);
        }}
      >
        {views.map(([key, en, zh]) => (
          <option key={key} value={key}>
            {l(en, zh)}
          </option>
        ))}
      </select>
      <strong>
        {l("Tags", "标签")} · {groups.length}
      </strong>
      {tags.length > 0 && (
        <button
          onClick={() => {
            filter([]);
            saveSetting("tags", []);
          }}
        >
          {l("Clear filters", "清除筛选")}
        </button>
      )}
      {warning && <p role="alert">{warning}</p>}
      <TagList
        groups={groups}
        prefs={prefs}
        setPrefs={setPrefs}
        tags={tags}
        toggleTag={toggleTag}
        batch={batch}
        active={active}
      />
    </section>
  );
  return {
    l,
    panel,
    flags,
    mark,
    visible,
    files,
    report,
    view,
    tags,
    filtered: Boolean(view || tags.length),
  };
}

const TagList = memo(function TagList({
  groups,
  prefs,
  setPrefs,
  tags,
  toggleTag,
  batch,
  active,
}: {
  groups: [string, { ids: string[]; manual: number }][];
  prefs: TagConfig;
  setPrefs: (next: TagConfig) => void;
  tags: string[];
  toggleTag: (tag: string) => void;
  batch: (ids: string[], preset: BatchPreset) => void;
  active: boolean;
}) {
  const { i18n } = useTranslation();
  const l = (en: string, zh: string) =>
    i18n.language.startsWith("zh") ? zh : en;
  const viewport = useRef<HTMLDivElement>(null);
  // Browser find only sees mounted rows. Search all tags, including offscreen ones.
  const [query, setQuery] = useState("");
  const matches = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return term
      ? groups.filter(([tag]) => tag.toLocaleLowerCase().includes(term))
      : groups;
  }, [groups, query]);
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [focused, setFocused] = useState<number | null>(null);
  const virtualizer = useVirtualizer({
    count: matches.length,
    getScrollElement: () => viewport.current,
    getItemKey: useCallback((index: number) => matches[index][0], [matches]),
    estimateSize: () => 40,
    overscan: 6,
    // Keep keyboard focus when a user scrolls past an open editor.
    rangeExtractor: useCallback(
      (range: Parameters<typeof defaultRangeExtractor>[0]) => {
        const indices = defaultRangeExtractor(range);
        if (
          focused !== null &&
          focused < range.count &&
          !indices.includes(focused)
        ) {
          indices.push(focused);
          indices.sort((a, b) => a - b);
        }
        return indices;
      },
      [focused],
    ),
  });
  function configure(tag: string, patch: TagConfig[string]) {
    const next = { ...prefs, [tag]: { ...prefs[tag], ...patch } };
    if (patch.digit)
      for (const name of Object.keys(next))
        if (tag !== name && next[name].digit === patch.digit)
          next[name] = { ...next[name], digit: "" };
    setPrefs(next);
    saveSetting("tag-config", next);
  }
  return (
    <>
      {(groups.length > 30 || query) && (
        <input
          type="search"
          className="w-full rounded border p-1"
          aria-label={l("Find tag", "查找标签")}
          placeholder={l("Find tag", "查找标签")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            viewport.current?.scrollTo({ top: 0 });
          }}
        />
      )}
      <div ref={viewport} data-bib-tags="" className="max-h-80 overflow-y-auto">
        <div
          className="relative"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {active &&
            virtualizer.getVirtualItems().map((row) => {
              const [tag, g] = matches[row.index];
              const config = prefs[tag];
              const scope = l("Entire library", "全库");
              return (
                <div
                  key={tag}
                  data-index={row.index}
                  ref={virtualizer.measureElement}
                  className="absolute left-0 top-0 flex w-full items-start gap-1 pb-1"
                  style={{ transform: `translateY(${row.start}px)` }}
                  onFocus={() => setFocused(row.index)}
                  onBlur={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget))
                      setFocused(null);
                  }}
                >
                  <label className="min-w-0 flex-1 break-words">
                    <input
                      type="checkbox"
                      checked={tags.includes(tag)}
                      onChange={() => toggleTag(tag)}
                    />{" "}
                    <span style={{ color: config?.color }}>
                      {config?.digit} {tag}
                    </span>{" "}
                    ({g.ids.length})
                    <small className="block text-muted-foreground">
                      {l("Manual", "人工")} {g.manual} · {l("Auto", "自动")}{" "}
                      {g.ids.length - g.manual}
                    </small>
                  </label>
                  <details
                    open={expanded.has(tag)}
                    onToggle={(event) => {
                      const open = event.currentTarget.open;
                      setExpanded((current) => {
                        if (current.has(tag) === open) return current;
                        const next = new Set(current);
                        if (open) next.add(tag);
                        else next.delete(tag);
                        return next;
                      });
                    }}
                  >
                    <summary aria-label={tag + " " + l("Settings", "设置")}>
                      …
                    </summary>
                    {expanded.has(tag) && (
                      <>
                        <input
                          aria-label={l("Color", "颜色")}
                          className="w-6"
                          type="color"
                          value={config?.color ?? "#64748b"}
                          onChange={(e) =>
                            configure(tag, { color: e.target.value })
                          }
                        />
                        <select
                          aria-label={l("Shortcut", "快捷键")}
                          value={config?.digit ?? ""}
                          onChange={(e) =>
                            configure(tag, { digit: e.target.value })
                          }
                        >
                          {["", ..."1234567890"].map((n) => (
                            <option key={n} value={n}>
                              {n || "—"}
                            </option>
                          ))}
                        </select>
                        <button
                          className="block"
                          onClick={() =>
                            batch(g.ids, {
                              operation: "rename-tags",
                              value: tag,
                              scope,
                            })
                          }
                        >
                          {l("Rename / merge", "改名或合并")}
                        </button>
                        <button
                          className="block"
                          onClick={() =>
                            batch(g.ids, {
                              operation: "remove-tags",
                              value: tag,
                              scope,
                            })
                          }
                        >
                          {l("Remove globally", "全库移除")}
                        </button>
                      </>
                    )}
                  </details>
                </div>
              );
            })}
        </div>
      </div>
    </>
  );
});

export function useColumnLayout(
  wide: boolean,
  enabled: Record<string, boolean>,
) {
  const [order, move] = useState(() =>
    readSetting("order", ["creator", "year", "journal", "files"]),
  );
  const [width, resize] = useState(() =>
    readSetting<Record<string, number>>("width", {}),
  );
  const keys = order.filter(
    (k) => enabled[k] && (wide || !["creator", "journal"].includes(k)),
  );
  const sizes: Record<string, number> = {
    creator: 160,
    year: 56,
    journal: 160,
    files: wide ? 80 : 56,
    ...width,
  };
  const columns = [
    "24px",
    width.title ? width.title + "px" : "minmax(0,1fr)",
    ...keys.map((k) => sizes[k] + "px"),
  ].join(" ");
  const style = (key: string) => ({
    gridColumn: keys.indexOf(key) + 3,
    gridRow: 1,
  });
  function controls(k: string, label: string) {
    const change = (n: number) => {
      const next = { ...width, [k]: Math.max(44, Math.min(600, n)) };
      resize(next);
      saveSetting("width", next);
    };
    function swap(index: number) {
      const next = order.filter((key) => key !== k);
      next.splice(index, 0, k);
      move(next);
      saveSetting("order", next);
    }
    return (
      <span
        key={k}
        style={k === "title" ? { gridColumn: 2, gridRow: 1 } : style(k)}
        className="flex min-w-0 items-center"
      >
        <button
          className="min-w-0 flex-1 truncate text-left"
          draggable={k !== "title"}
          onDragStart={(e) =>
            e.dataTransfer.setData("application/x-bib-column", k)
          }
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            const from = e.dataTransfer.getData("application/x-bib-column");
            if (order.includes(from) && k !== "title") {
              const next = order.filter((v) => v !== from);
              next.splice(order.indexOf(k), 0, from);
              move(next);
              saveSetting("order", next);
            }
          }}
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            const d = e.key === "ArrowLeft" ? -1 : 1;
            if (e.shiftKey && k !== "title")
              swap(Math.max(0, order.indexOf(k) + d));
            else change((sizes[k] ?? e.currentTarget.offsetWidth) + d * 8);
          }}
        >
          {label}
        </button>
        <span
          className="w-2 cursor-col-resize border-r py-2"
          onPointerDown={(e) => {
            const x = e.clientX;
            const base = e.currentTarget.parentElement!.offsetWidth;
            const drag = (event: PointerEvent) =>
              change(base + event.clientX - x);
            window.addEventListener("pointermove", drag);
            window.addEventListener(
              "pointerup",
              () => window.removeEventListener("pointermove", drag),
              { once: true },
            );
          }}
        />
      </span>
    );
  }
  return { columns, keys, style, controls };
}

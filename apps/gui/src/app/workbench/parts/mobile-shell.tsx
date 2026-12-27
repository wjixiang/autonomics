import { ProjectSidebar } from "./project-sidebar";
/** Phone navigation. The keyboard takes the place of the bottom bar while editing. */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Compass,
  Copy,
  FilePlus2,
  PanelRight,
  Network,
  SlidersHorizontal,
  Plus,
  Ellipsis,
  Languages,
  Library,
  LogOut,
  Monitor,
  Moon,
  PanelLeft,
  Rss,
  Search,
  Settings,
  Sun,
  Target,
  Terminal,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useTheme } from "@/hooks/use-theme";
import { cycleThemeMode } from "@/lib/theme";
import { useKeyboardOpen } from "@/lib/viewport";
import { languages, setLanguage } from "@/i18n";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { createWikiEntry } from "@/features/wiki";
import { openAcpHarnessesTab, useAcpSelector, useAcpPendingPermissionCount } from "@/features/acp";
import { openPalette } from "../command-registry";
import { useActiveEditorContext } from "../active-editor-context";
import { editorKind } from "../editor-registry";
import { getEditorTitleOverride, useEditorTitleVersion } from "../editor-tab-api";
import { useDirtyDocuments } from "../dirty-documents";
import { useWorkbenchRuntime } from "../runtime-context";
import { toggleEditorSidebar, useHasEditorSidebarToggle } from "../sidebar-toggle-registry";
import { openBibliographyEditor } from "../static-commands";
import {
  activateEditor,
  allGroups,
  closeEditor,
  openEditor,
  stepWikiHistory,
  type WikiEntryEditorState,
  useWorkbenchState,
  type EditorRef,
  type GroupId,
} from "../workbench-store";
import { MobileTabPreview } from "./mobile-tab-preview";
import { ContextTrayPopover } from "./context-tray-popover";

/** Which bottom-nav destination the active editor belongs to. */
function useActiveDestination(): string | null {
  const { editor } = useActiveEditorContext();
  if (!editor) return null;
  switch (editor.kind) {
    case "bibliography": {
      const workspace = String(editor.params.workspace ?? "library");
      return workspace === "library" ? "library" : "more";
    }
    case "reader":
      return "library";
    case "wiki":
    case "wiki-entry":
    case "wiki-graph":
      return "wiki";
    case "acp":
    case "acp-session":
    case "acp-harnesses":
    case "acp-skill":
      return "acp";
    default:
      return "more";
  }
}

function useEditorTitle() {
  useEditorTitleVersion();
  return (editor: EditorRef) => {
    const kind = editorKind(editor.kind);
    const title = getEditorTitleOverride(editor.id) ?? kind?.title(editor) ?? editor.id;
    const name = getEditorTitleOverride(editor.id) ?? kind?.name?.(editor) ?? title;
    return { title, name, Icon: kind?.icon?.(editor), iconNode: kind?.renderIcon?.(editor) };
  };
}

function useOpenTabs() {
  const state = useWorkbenchState();
  return allGroups(state.groups).flatMap(([groupId, group]) =>
    group.editors.map((editor) => ({ groupId, editor, active: editor.id === group.activeId && groupId === state.groups.active })),
  );
}

// ---------------------------------------------------------------------------
// Top app bar
// ---------------------------------------------------------------------------

export function MobileAppBar(props: { onOpenTabs: () => void; onMore: () => void }) {
  const { t } = useTranslation("workbench");
  const { t: tc } = useTranslation();
  const runtime = useWorkbenchRuntime();
  const { editor } = useActiveEditorContext();
  const describe = useEditorTitle();
  const pending = useAcpPendingPermissionCount();
  const sessionId = editor?.kind === "acp-session" ? String(editor.params.sessionId) : null;
  const harness = useAcpSelector(s => sessionId ? s.details[sessionId]?.harness_name : undefined);
  const status = useAcpSelector(s => sessionId ? s.details[sessionId]?.status : undefined);
  const rightId = editor && sessionId ? `settings:${editor.id}` : undefined;
  const hasRight = useHasEditorSidebarToggle(rightId);
  const hasSidebar = useHasEditorSidebarToggle(editor?.id);
  const info = editor ? describe(editor) : null;

  return (
    <header
      data-mobile-app-bar=""
      className="shrink-0 bg-background pt-safe px-safe"
    >
      <div className="grid h-13 grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-0.5 px-2">
        <div className="flex flex-1 items-center">
          {hasSidebar && editor && (
            <button type="button" aria-label={t("commands.toggleSidebar")} onClick={() => toggleEditorSidebar(editor.id)}
              className="grid size-11 place-items-center rounded-full active:bg-accent">
              <PanelLeft className="size-5" />
            </button>
          )}
          <ContextTrayPopover mobile />
        </div>
        <button type="button" onClick={props.onOpenTabs} aria-label={t("mobile.openTabs")} title={info?.name}
          className="flex h-11 min-w-0 max-w-[calc(100vw-12.5rem)] flex-col items-center justify-center rounded-xl px-1 active:bg-accent">
          <span className="block max-w-full truncate text-[15px] font-semibold">{info?.title ?? "Autonomics ARE"}</span>
          {harness && <span className="max-w-full truncate text-[11px] text-muted-foreground">{harness}{status && ` · ${t(`acp:status.${status}`)}`}</span>}
        </button>
        <div className="flex flex-1 items-center justify-end">
          <button type="button" data-mobile-nav="more" aria-label={t("mobile.more")} onClick={props.onMore}
            className="relative grid size-11 place-items-center rounded-full active:bg-accent">
            <Ellipsis className="size-5" />
            {pending > 0 && <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-destructive" />}
          </button>
          {hasRight && rightId && <button type="button" aria-label={t("acp:rightSidebar.toggle")} onClick={() => toggleEditorSidebar(rightId)}
            className="grid size-11 place-items-center rounded-full active:bg-accent"><PanelRight className="size-5" /></button>}
        </div>
      </div>
      {!runtime.connected && (
        <div role="status" className="flex items-center gap-2 border-t border-destructive/30 bg-destructive/10 px-3 py-1 text-xs text-destructive">
          <span aria-hidden className="size-2 rounded-full bg-destructive" />
          {tc("workbench.statusbar.disconnected")}
        </div>
      )}
    </header>
  );
}

// ---------------------------------------------------------------------------
// Tab switcher
// ---------------------------------------------------------------------------

export function MobileTabSwitcher(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation("workbench");
  const tabs = useOpenTabs();
  const describe = useEditorTitle();
  const dirtyDocuments = useDirtyDocuments();
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!props.open) return;
    const frame = requestAnimationFrame(() => {
      list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [props.open]);

  const select = (groupId: GroupId, editor: EditorRef) => {
    activateEditor(groupId, editor.id);
    props.onOpenChange(false);
  };
  const close = (editor: EditorRef) => {
    closeEditor(editor.id);
  };
  const closeOthers = () => {
    for (const { editor, active } of tabs) {
      if (!active && !editor.pinned) close(editor);
    }
  };

  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent side="bottom" showCloseButton={false} className="gap-0 px-0 pb-0" aria-label={t("mobile.openTabs")}>
        <SheetHeader className="flex-row items-center justify-between px-4 pr-2 pb-2">
          <SheetTitle>{t("mobile.tabCount", { count: tabs.length })}</SheetTitle>
          {tabs.length > 1 && (
            <button type="button" onClick={closeOthers} className="h-9 rounded-lg px-3 text-sm text-primary active:bg-accent">
              {t("mobile.closeOthers")}
            </button>
          )}
        </SheetHeader>
        <div ref={list} role="listbox" aria-label={t("mobile.openTabs")} className="grid min-h-0 grid-cols-2 items-start gap-3 overflow-y-auto overscroll-contain px-4 pt-1 pb-[max(1rem,env(safe-area-inset-bottom))] min-[540px]:grid-cols-3">
          {tabs.length === 0 && <p className="col-span-full px-3 py-8 text-center text-sm text-muted-foreground">{t("mobile.noTabs")}</p>}
          {tabs.map(({ groupId, editor, active }) => {
            const { title, name, Icon, iconNode } = describe(editor);
            const resource = editorKind(editor.kind)?.resource?.(editor);
            const dirty = resource ? dirtyDocuments.includes(resource) : Boolean((editor.state as { dirty?: boolean } | null)?.dirty);
            return (
              <div
                key={editor.id}
                role="option"
                aria-selected={active}
                data-mobile-tab={editor.id}
                className={cn("relative min-w-0 overflow-hidden rounded-2xl border bg-background", active && "border-primary ring-1 ring-primary")}
              >
                <button
                  type="button"
                  title={name}
                  onClick={() => select(groupId, editor)}
                  className="block w-full text-left active:opacity-75"
                >
                  <span className="flex h-11 min-w-0 items-center gap-2 border-b bg-card pl-3 pr-10">
                    <span className="shrink-0 text-muted-foreground">{iconNode ?? (Icon && <Icon className="size-4" aria-hidden />)}</span>
                    <span className="truncate text-[13px] font-medium">{title}</span>
                    {dirty && <span aria-label={t("editorTabs.unsaved")} className="size-1.5 shrink-0 rounded-full bg-current" />}
                  </span>
                  <MobileTabPreview id={editor.id} fallback={iconNode ?? (Icon && <Icon className="size-8" />)} />
                </button>
                <button
                  type="button"
                  aria-label={t("editorTabs.close", { title })}
                  disabled={editor.pinned}
                  onClick={() => close(editor)}
                  className="absolute right-0 top-0 grid size-11 place-items-center rounded-full text-muted-foreground active:bg-accent disabled:opacity-30"
                >
                  <X className="size-4" />
                </button>
              </div>
            );
          })}
        </div>
      </SheetContent>
    </Sheet>
  );
}

// ---------------------------------------------------------------------------
// Bottom navigation
// ---------------------------------------------------------------------------

export function MobileNavBar(props: { onOpenTabs: () => void; onNewSession: () => void }) {
  const { t } = useTranslation("workbench");
  const keyboardOpen = useKeyboardOpen();
  const tabs = useOpenTabs();
  const { editor } = useActiveEditorContext();
  const history = editor?.kind === "wiki-entry" ? editor.state as WikiEntryEditorState | null : null;
  const start = useRef<{ x: number; y: number } | null>(null);
  const button = "grid size-11 place-items-center rounded-full active:bg-accent";
  if (keyboardOpen) return null;
  return (
    <nav aria-label={t("mobile.navAria")} data-mobile-nav-bar=""
      className="flex touch-pan-y items-center justify-between gap-2 bg-background pb-safe px-safe"
      onTouchStart={event => {
        const touch = event.touches[0];
        start.current = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY } : null;
      }}
      onTouchCancel={() => { start.current = null; }}
      onTouchEnd={event => {
        const origin = start.current;
        start.current = null;
        if (!origin || event.touches.length) return;
        const touch = event.changedTouches[0];
        const dx = touch.clientX - origin.x;
        if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(touch.clientY - origin.y) * 2) return;
        const index = tabs.findIndex(tab => tab.active);
        const next = tabs[index + (dx < 0 ? 1 : -1)];
        if (index >= 0 && next) activateEditor(next.groupId, next.editor.id);
      }}>
      <div className="my-2 ml-3 flex items-center gap-1 rounded-full border bg-card px-1 py-0.5 shadow-sm">
        <button type="button" data-mobile-tab-count="" className={cn(button, "relative")}
          aria-label={t("mobile.tabCount", { count: tabs.length })} onClick={props.onOpenTabs}>
          <Copy className="size-5" />
          <span className="absolute right-1 top-1 rounded-full bg-card px-0.5 text-[10px] font-semibold tabular-nums">{tabs.length}</span>
        </button>
        <button type="button" className={button} aria-label={t("activityBar.search")} onClick={() => openPalette("all")}><Search className="size-5" /></button>
        {editor && history && history.cursor > 0 &&
          <button type="button" className={button} aria-label={t("navigation.back")} onClick={() => stepWikiHistory(editor, -1)}><ChevronLeft className="size-5" /></button>}
        {editor && history && history.cursor < history.stack.length - 1 &&
          <button type="button" className={button} aria-label={t("navigation.forward")} onClick={() => stepWikiHistory(editor, 1)}><ChevronRight className="size-5" /></button>}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger aria-label={t("mobile.new")} className="mr-3 grid size-12 place-items-center rounded-full bg-primary text-primary-foreground shadow-sm active:scale-95">
          <Plus className="size-6" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end" className="w-52 rounded-2xl p-1.5">
          <DropdownMenuItem className="min-h-11" onClick={() => void createWikiEntry()}><FilePlus2 />{t("commands.newWikiEntry")}</DropdownMenuItem>
          <DropdownMenuItem className="min-h-11" onClick={props.onNewSession}><Terminal />{t("acp:sidebar.newSession")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </nav>
  );
}

// ---------------------------------------------------------------------------
// "More" sheet
// ---------------------------------------------------------------------------

function MoreTile(props: { label: string; icon: LucideIcon; active?: boolean; badge?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      aria-current={props.active ? "page" : undefined}
      className={cn(
        "relative flex min-h-20 flex-col items-center justify-center gap-1.5 rounded-xl border bg-background px-1 py-3 text-xs font-medium active:bg-accent",
        props.active && "border-primary text-primary",
      )}
    >
      <props.icon className="size-5" aria-hidden />
      <span className="max-w-full truncate">{props.label}</span>
      {props.badge && <span aria-hidden className="absolute right-2 top-2 size-2 rounded-full bg-destructive" />}
    </button>
  );
}

function MoreRow(props: { icon: LucideIcon; label: string; detail?: ReactNode; destructive?: boolean; onClick?: () => void }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      className={cn("flex min-h-12 w-full items-center gap-3 px-4 text-left text-sm active:bg-accent", props.destructive && "text-destructive")}
    >
      <props.icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{props.label}</span>
      {props.detail}
    </button>
  );
}

export function MobileMoreSheet(props: { open: boolean; onOpenChange: (open: boolean) => void; onLogout: () => void }) {
  const { t, i18n } = useTranslation("workbench");
  const { t: tc } = useTranslation();
  const runtime = useWorkbenchRuntime();
  const { editor } = useActiveEditorContext();
  const { mode } = useTheme();
  const destination = useActiveDestination();
  const pending = useAcpPendingPermissionCount();
  const workspace = editor?.kind === "bibliography" ? String(editor.params.workspace ?? "library") : null;
  const theme =
    mode === "light"
      ? { icon: Sun, label: t("theme.light") }
      : mode === "dark"
        ? { icon: Moon, label: t("theme.dark") }
        : { icon: Monitor, label: t("theme.system") };
  const go = (action: () => void) => {
    props.onOpenChange(false);
    action();
  };
  const current = i18n.language === "en" ? "en" : "zh";

  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent side="bottom" showCloseButton={false} className="gap-0 px-0 pb-0" aria-label={t("mobile.more")}>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <SheetHeader className="px-4 pb-3">
            <SheetTitle>{t("mobile.workspaces")}</SheetTitle>
          </SheetHeader>
          <ProjectSidebar onSelect={() => props.onOpenChange(false)} />
          <div className="grid grid-cols-3 gap-2 px-4">
            <MoreTile label={t("bibViews.library")} icon={Library} active={destination === "library"} onClick={() => go(() => openBibliographyEditor("library"))} />
            <MoreTile label={t("views.wiki")} icon={BookOpen} active={destination === "wiki"} onClick={() => go(() => openEditor({ kind: "wiki" }))} />
            <MoreTile label={t("work:hub")} icon={Target} active={editor?.kind === "task-center"} onClick={() => go(() => openEditor({ kind: "task-center" }))} />
            <MoreTile label={t("mobile.acp")} icon={Terminal} active={destination === "acp"} badge={pending > 0} onClick={() => go(() => openEditor({ kind: "acp" }))} />
            <MoreTile label={t("bibViews.discover")} icon={Compass} active={workspace === "discover"} onClick={() => go(() => openBibliographyEditor("discover"))} />
            <MoreTile label={t("bibViews.subscriptions")} icon={Rss} active={workspace === "subscriptions"} onClick={() => go(() => openBibliographyEditor("subscriptions"))} />
            <MoreTile label={t("activityBar.configTitle")} icon={Settings} active={editor?.kind === "config"} onClick={() => go(() => openEditor({ kind: "config" }))} />
          </div>

          <div className="mt-4 border-y">
            {destination === "wiki" && <MoreRow icon={Network} label={t("views.wikiGraph")} onClick={() => go(() => openEditor({ kind: "wiki-graph" }))} />}
            {destination === "acp" && <MoreRow icon={SlidersHorizontal} label={t("acp:sidebar.manageHarnesses")} onClick={() => go(openAcpHarnessesTab)} />}
            <MoreRow icon={theme.icon} label={t("mobile.theme")} detail={<span className="text-xs text-muted-foreground">{theme.label}</span>} onClick={cycleThemeMode} />
            <div className="flex min-h-12 items-center gap-3 px-4 text-sm">
              <Languages className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{tc("app.language.label")}</span>
              <span role="radiogroup" aria-label={tc("app.language.switch")} className="flex rounded-lg border p-0.5">
                {languages.map((lang) => (
                  <button
                    key={lang.value}
                    type="button"
                    role="radio"
                    aria-checked={lang.value === current}
                    onClick={() => setLanguage(lang.value)}
                    className={cn("h-8 rounded-md px-3 text-xs", lang.value === current ? "bg-accent font-semibold text-foreground" : "text-muted-foreground")}
                  >
                    {lang.label}
                  </button>
                ))}
              </span>
            </div>
            <MoreRow icon={LogOut} label={t("activityBar.logout")} destructive onClick={() => go(props.onLogout)} />
          </div>

          <dl className="space-y-1 px-4 py-3 text-xs text-muted-foreground">
            <div className="flex items-center gap-2">
              <span aria-hidden className={cn("size-2 rounded-full", runtime.connected ? "bg-primary" : "bg-destructive")} />
              <dt className="sr-only">{tc("workbench.statusbar.label")}</dt>
              <dd>{runtime.connected ? tc("workbench.statusbar.connected") : tc("workbench.statusbar.disconnected")}</dd>
            </div>
          </dl>
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** Mobile chrome state bundled for the shell. */
export function useMobileSheets() {
  const [tabsOpen, setTabsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  return { tabsOpen, setTabsOpen, moreOpen, setMoreOpen };
}

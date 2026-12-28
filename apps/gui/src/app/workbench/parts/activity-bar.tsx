/**
 * Activity bar: application launcher rail (vertical on desktop, compact
 * horizontal bar on mobile). Each workspace icon opens or focuses its
 * corresponding editor container, which independently owns its own sidebar.
 */

import { useTranslation } from "react-i18next";
import {
  PanelLeft,
  BookOpen,
  Compass,
  Database,
  Globe,
  Library,
  LogOut,
  Monitor,
  Moon,
  Rss,
  Search,
  Settings,
  Sun,
  Target,
  Terminal,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/hooks/use-theme";
import { cycleThemeMode } from "@/lib/theme";
import { useAcpPendingPermissionCount, useAcpUnreadCompletionCount } from "@/features/acp";
import { openPalette } from "../command-registry";
import { useActiveEditorContext } from "../active-editor-context";
import { openBibliographyEditor } from "../static-commands";
import { openBrowserTab, openEditor, toggleProjectSidebar, useProjectIndex } from "../workbench-store";

function RailButton(props: {
  label: string;
  title: string;
  icon: LucideIcon;
  mobile?: boolean;
  active?: boolean;
  badge?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      size="icon"
      variant="ghost"
      className={cn(
        "relative size-10 shrink-0 rounded-none text-muted-foreground",
        props.active &&
          (props.mobile
            ? "text-foreground shadow-[inset_0_-2px_0_0] shadow-primary"
            : "text-foreground shadow-[inset_2px_0_0_0] shadow-primary"),
      )}
      aria-label={props.label}
      aria-current={props.active ? "page" : undefined}
      title={props.title}
      onClick={props.onClick}
    >
      <props.icon className="size-5" />
      {props.badge && (
        <span aria-hidden className="absolute right-1.5 top-1.5 size-2 rounded-full bg-primary" />
      )}
    </Button>
  );
}

export function ActivityBar(props: {
  mobile: boolean;
  onLogout: () => void;
}) {
  const { t } = useTranslation("workbench");
  const { collapsed, projects, active } = useProjectIndex();
  const { mode } = useTheme();
  const theme =
    mode === "light"
      ? { icon: Sun, label: t("theme.light") }
      : mode === "dark"
        ? { icon: Moon, label: t("theme.dark") }
        : { icon: Monitor, label: t("theme.system") };

  const { editor: activeEditor } = useActiveEditorContext();
  const activeWorkspace =
    activeEditor?.kind === "bibliography" ? (activeEditor.params.workspace ?? "library") : null;
  const bibActive = activeWorkspace === "library" || activeEditor?.kind === "reader";
  const wikiActive =
    activeEditor?.kind === "wiki" ||
    activeEditor?.kind === "wiki-entry" ||
    activeEditor?.kind === "wiki-graph";
  const acpActive =
    activeEditor?.kind === "acp" ||
    activeEditor?.kind === "acp-session" ||
    activeEditor?.kind === "acp-harnesses";
  const datalakeActive = activeEditor?.kind === "datalake";
  const pendingAcpApprovals = useAcpPendingPermissionCount();
  const unreadAcpCompletions = useAcpUnreadCompletionCount();


  return (
    <nav
      aria-label={t("activityBar.navAria")}
      className={cn(
        "flex shrink-0 items-center bg-sidebar text-sidebar-foreground",
        props.mobile
          ? "h-11 w-full overflow-x-auto border-b px-1"
          : "w-11 min-h-0 flex-col overflow-y-auto border-r py-1",
      )}
    >
      <div className={cn("flex items-center gap-0.5", !props.mobile && "flex-col")}>
        <RailButton
          mobile={props.mobile}
          label={t("views.bibliography")}
          title={t("views.bibliography")}
          icon={Library}
          active={bibActive}
          onClick={() => openBibliographyEditor("library")}
        />
        <RailButton
          mobile={props.mobile}
          label={t("bibViews.discover")}
          title={t("bibViews.discover")}
          icon={Compass}
          active={activeWorkspace === "discover"}
          onClick={() => openBibliographyEditor("discover")}
        />
        <RailButton
          mobile={props.mobile}
          label={t("bibViews.subscriptions")}
          title={t("bibViews.subscriptions")}
          icon={Rss}
          active={activeWorkspace === "subscriptions"}
          onClick={() => openBibliographyEditor("subscriptions")}
        />
        <RailButton
          mobile={props.mobile}
          label={t("views.wiki")}
          title={t("activityBar.wikiTitle")}
          icon={BookOpen}
          active={wikiActive}
          onClick={() => openEditor({ kind: "wiki" })}
        />
        <RailButton
          mobile={props.mobile}
          label={t("work:hub")}
          title={t("work:hubTitle")}
          icon={Target}
          active={activeEditor?.kind === "task-center"}
          onClick={() => openEditor({ kind: "task-center" })}
        />
        <RailButton
          mobile={props.mobile}
          label={t("views.acp")}
          title={t("views.acp")}
          icon={Terminal}
          active={acpActive}
          badge={pendingAcpApprovals > 0 || unreadAcpCompletions > 0}
          onClick={() => openEditor({ kind: "acp" })}
        />
        <RailButton
          mobile={props.mobile}
          label={t("views.datalake")}
          title={t("views.datalake")}
          icon={Database}
          active={datalakeActive}
          onClick={() => openEditor({ kind: "datalake" })}
        />
        {window.autonomicsBrowser && (
          <RailButton
            mobile={props.mobile}
            label={t("views.browser")}
            title={t("views.browser")}
            icon={Globe}
            active={activeEditor?.kind === "browser"}
            onClick={() => openBrowserTab()}
          />
        )}
      </div>
      <div
        className={props.mobile ? "min-w-2 flex-1" : "min-h-2 w-full flex-1"}
      />
      <div className={cn("flex shrink-0 items-center gap-0.5", !props.mobile && "flex-col")}>
        {!props.mobile && (
          <RailButton mobile={false} label={t("projects.toggle")} icon={PanelLeft}
            title={projects.find(p => p.id === active)?.name ?? t("projects.global")}
            active={!collapsed} onClick={toggleProjectSidebar} />
        )}
        <RailButton
          mobile={props.mobile}
          label={t("activityBar.search")}
          title={t("activityBar.searchTitle")}
          icon={Search}
          onClick={() => openPalette("all")}
        />
        <RailButton
          mobile={props.mobile}
          label={t("activityBar.configTitle")}
          title={t("activityBar.configTitle")}
          icon={Settings}
          active={activeEditor?.kind === "config"}
          onClick={() => openEditor({ kind: "config" })}
        />
        <RailButton
          mobile={props.mobile}
          label={t("activityBar.themeLabel", { mode: theme.label })}
          title={t("activityBar.themeTitle", { mode: theme.label })}
          icon={theme.icon}
          onClick={cycleThemeMode}
        />
        <RailButton
          mobile={props.mobile}
          label={t("activityBar.logout")}
          title={t("activityBar.logout")}
          icon={LogOut}
          onClick={props.onLogout}
        />
      </div>
    </nav>
  );
}

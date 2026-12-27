/**
 * Status bar for the gateway, active editor and ACP account usage.
 */

import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { AcpActivityStatusSegment, AcpUsageStatusSegment } from "@/features/acp";
import { RssSyncStatus } from "@/features/discovery";
import { ResourceUsageStatusSegment } from "@/features/system";
import type { GatewayRuntime } from "../runtime-context";
import { ContextTrayPopover } from "./context-tray-popover";
import { useActiveEditorContext } from "../active-editor-context";

export function StatusBar({ runtime }: { runtime: GatewayRuntime }) {
  const { t } = useTranslation();
  const { editor, kind } = useActiveEditorContext();
  return (
    <footer className="flex h-6 shrink-0 items-center gap-3 border-t bg-sidebar px-2 text-[11px] text-sidebar-foreground" aria-label={t("workbench.statusbar.label")}>
      <span
        className="flex shrink-0 items-center gap-1.5"
        title={runtime.connected ? t("workbench.statusbar.connected") : t("workbench.statusbar.disconnected")}
      >
        <span aria-hidden className={cn("size-2 rounded-full", runtime.connected ? "bg-primary" : "bg-destructive")} />
        {runtime.connected ? t("workbench.statusbar.connected") : t("workbench.statusbar.disconnected")}
      </span>
      {editor && <span aria-label={t("workbench.statusbar.editor")} title={kind?.name?.(editor) ?? editor.id} className="min-w-0 truncate text-muted-foreground">{kind?.title(editor) ?? editor.kind}</span>}
      <span className="ml-auto flex min-w-0 items-center gap-3">
        <RssSyncStatus />
        <AcpActivityStatusSegment />
        <ContextTrayPopover />
        <ResourceUsageStatusSegment connected={runtime.connected} />
        <AcpUsageStatusSegment />
      </span>
    </footer>
  );
}

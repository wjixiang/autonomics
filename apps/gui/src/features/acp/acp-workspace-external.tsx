import { AppWindow, Code2, ExternalLink, FolderOpen, Terminal, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { openAcpWorkspaceFileOnDesktop, type AcpFileOpenAction } from "@/gateway";

export const acpExternalApps = [
  { action: "terminal", label: "workspace.openInTerminal", icon: Terminal },
  { action: "vscode", label: "workspace.openInVSCode", icon: Code2 },
  { action: "rstudio", label: "workspace.openInRStudio", icon: AppWindow },
] as const;

type OpenTarget = { workspaceId: string; path?: string };

export function hasAcpDesktopFileActions() {
  return Boolean(window.autonomicsDesktop?.openAcpWorkspaceFile);
}

function useExternalActions({ workspaceId, path }: OpenTarget) {
  const { t } = useTranslation("acp");
  const actions: readonly { action: AcpFileOpenAction; label: string; icon: LucideIcon }[] = path
    ? [
      ...acpExternalApps,
      { action: "default_app", label: "session.fileLinkDefaultApp", icon: ExternalLink },
      { action: "containing_folder", label: "session.fileLinkContainingFolder", icon: FolderOpen },
    ]
    : acpExternalApps;
  return actions.map(({ action, label, icon }) => ({
    action,
    label: t(label),
    icon,
    run: () => {
      void openAcpWorkspaceFileOnDesktop(workspaceId, path ?? "", action)
        .catch((error: unknown) => toast.error(t("session.fileLinkSystemError", { error: String(error) })));
    },
  }));
}

export function AcpExternalOpenContextMenu(props: OpenTarget) {
  const { t } = useTranslation("acp");
  const actions = useExternalActions(props);
  if (!hasAcpDesktopFileActions()) return null;
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger><ExternalLink className="size-3.5" />{t("workspace.openExternally")}</ContextMenuSubTrigger>
      <ContextMenuSubContent>
        {actions.map(({ action, label, icon: Icon, run }) => (
          <ContextMenuItem key={action} onClick={run}><Icon />{label}</ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

export function AcpExternalOpenButton(props: OpenTarget) {
  const { t } = useTranslation("acp");
  const actions = useExternalActions(props);
  if (!hasAcpDesktopFileActions()) return null;
  const label = t("workspace.openExternally");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={label} title={label} />}>
        <ExternalLink aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {actions.map(({ action, label, icon: Icon, run }) => (
          <DropdownMenuItem key={action} onClick={run}><Icon />{label}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

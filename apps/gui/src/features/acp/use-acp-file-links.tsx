import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, File, FolderOpen } from "lucide-react";
import { toast } from "sonner";
import { openAcpWorkspaceFileOnDesktop, type AcpFileOpenAction } from "@/gateway";
import { isFileLink } from "@/lib/file-links";
import type { AgentFileLink, AgentLinkAction } from "@/features/agent";
import { resolveAcpFileLink } from "./acp-file-links";
import { fetchAcpWorkspaceFiles } from "./acp-workspace-api";
import { acpExternalApps } from "./acp-workspace-external";
import { openAcpWorkspaceFile } from "./acp-workspace-file-opener";

export function useAcpFileLinks(
  workspaceId: string | null | undefined,
  rootPath: string,
  sourceEditorId?: string,
) {
  const { t } = useTranslation("acp");
  const openNativeFile = useCallback((path: string, action: AcpFileOpenAction) => {
    if (!workspaceId) return;
    void openAcpWorkspaceFileOnDesktop(workspaceId, path, action)
      .catch((error: unknown) => toast.error(t("session.fileLinkSystemError", { error: String(error) })));
  }, [t, workspaceId]);

  const openMessageFileLink = useCallback((href: string) => {
    const target = resolveAcpFileLink(href, rootPath);
    if (!workspaceId || !rootPath || !target) {
      toast.error(t("session.fileLinkOutsideWorkspace"));
      return;
    }
    const slash = target.path.lastIndexOf("/");
    void fetchAcpWorkspaceFiles(workspaceId, slash < 0 ? "" : target.path.slice(0, slash))
      .then((files) => {
        const file = files.find((entry) => entry.path === target.path && !entry.is_dir);
        if (!file) throw new Error(t("session.fileLinkNotFound", { path: target.path }));
        openAcpWorkspaceFile({ workspaceId, ...target, writable: file.writable }, sourceEditorId);
      })
      .catch((error: unknown) => toast.error(String(error)));
  }, [rootPath, sourceEditorId, t, workspaceId]);

  const describeFileLink = useCallback((href: string): AgentFileLink | undefined => {
    if (!isFileLink(href)) return undefined;
    const target = resolveAcpFileLink(href, rootPath);
    if (!workspaceId || !rootPath || !target) return { address: href, hint: t("session.fileLinkOutsideWorkspace") };

    const cwd = rootPath.replace(/[/\\]+$/, "");
    const separator = /^[a-z]:\\|^\\\\/i.test(rootPath) ? "\\" : "/";
    const path = cwd + separator + target.path.replaceAll("/", separator);
    const location = target.position
      ? `:${target.position.lineNumber}${target.position.column > 1 ? `:${target.position.column}` : ""}`
      : "";
    const actions: AgentLinkAction[] = [
      { label: t("session.fileLinkOpen"), icon: <File />, group: "primary", run: () => openMessageFileLink(href) },
    ];
    if (window.autonomicsDesktop?.openAcpWorkspaceFile) {
      actions.push(
        { label: t("session.fileLinkDefaultApp"), icon: <ExternalLink />, group: "external", run: () => openNativeFile(target.path, "default_app") },
        { label: t("session.fileLinkContainingFolder"), icon: <FolderOpen />, group: "external", run: () => openNativeFile(target.path, "containing_folder") },
        ...acpExternalApps.map(({ label, action, icon: Icon }) => ({
          label: t(label),
          icon: <Icon />,
          group: "external" as const,
          run: () => openNativeFile(target.path, action),
        })),
      );
    }
    return { address: path + location, actions };
  }, [rootPath, openMessageFileLink, openNativeFile, t, workspaceId]);

  const canOpenFile = useCallback((path: string) =>
    !!(workspaceId && rootPath && resolveAcpFileLink(path, rootPath)), [workspaceId, rootPath]);

  return { describeFileLink, openMessageFileLink, openNativeFile, canOpenFile };
}

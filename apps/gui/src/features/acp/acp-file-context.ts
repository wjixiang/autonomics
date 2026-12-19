import i18n from "@/i18n";
import type { ContextLocation, ContextResource } from "@/features/context";
import { getAcpWorkspaceState } from "./acp-workspace-store";

export function acpFileLocation(workspaceId: string, path: string): ContextLocation {
  const workspace = getAcpWorkspaceState().workspaces?.find(item => item.id === workspaceId);
  const join = (root?: string | null) => root ? `${root.replace(/\/$/, "")}/${path}` : undefined;
  return {
    uri: `acp:${workspaceId}/${path}`,
    workspaceId,
    path,
    workspacePath: join(workspace?.root_path),
    remotePath: join(workspace?.remote_root_path),
    targetLocationId: workspace?.target_location_id,
  };
}

export function acpFileReference(workspaceId: string, path: string, isDirectory = false): ContextResource {
  const location = acpFileLocation(workspaceId, path);
  return {
    kind: "file",
    id: JSON.stringify([workspaceId, path]),
    title: path,
    scope: i18n.t(isDirectory ? "acp:workspace.folderReference" : "acp:workspace.fileReference"),
    source: location.uri,
    location: isDirectory ? { ...location, isDirectory } : location,
    content: path,
  };
}

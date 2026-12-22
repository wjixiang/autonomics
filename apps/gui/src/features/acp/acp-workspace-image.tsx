import type { ComponentProps } from "react";
import { ImageMarkupView } from "@/components/image-markup/image-markup-view";
import { acpFileLocation } from "./acp-file-context";

export function AcpWorkspaceImage({ path, workspaceId, ...props }: {
  path: string;
  workspaceId: string;
} & Pick<ComponentProps<typeof ImageMarkupView>, "bytes" | "contentType" | "renderHeader" | "onCloseStateChange" | "viewportRef">) {
  return <ImageMarkupView {...props} title={path.split("/").pop() ?? path} alt={path} testId="acp-workspace-image"
    contextSource={{ source: `acp:${workspaceId}/${path}`, location: acpFileLocation(workspaceId, path) }} />;
}

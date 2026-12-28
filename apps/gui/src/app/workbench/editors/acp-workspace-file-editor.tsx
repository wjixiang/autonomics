import { FileType, getFileType } from "@/components/reui/file-type";
import { useCallback, useLayoutEffect, useRef } from "react";
import { File } from "lucide-react";
import i18next from "i18next";
import { acpFileLocation, AcpWorkspaceFile, registerAcpWorkspaceFileOpener, type AcpWorkspaceFileSpec } from "@/features/acp";
import { registerEditorKind, type EditorContext } from "../editor-registry";
import { setEditorSelection, sourceRange } from "@/features/context";
import { resolveEditorTitle } from "../editor-tab-api";
import { classifyAttachment, type PdfReaderHandle } from "@/features/reader";
import { useEditorSidebarToggle } from "../sidebar-toggle-registry";
import { closeEditor, focusWorkspaceProject, resourceEditorId, getGroup, openEditor, patchEditorParams, useWorkbenchState } from "../workbench-store";

const KIND = "acp-workspace-file";
const closeStates = new Map<string, { dirty: boolean; saving: boolean }>();

function WorkspaceFileBody({ editor, tab }: EditorContext) {
  const { workspaceId, path, writable, position } = editor.params as AcpWorkspaceFileSpec;
  const { groups } = useWorkbenchState();
  const pdfReaderRef = useRef<PdfReaderHandle | null>(null);
  const isPdf = classifyAttachment({ filename: path }).kind === "pdf";
  useEditorSidebarToggle(isPdf ? editor.id : undefined, () => pdfReaderRef.current?.toggleSidebar());
  const onPdfClose = useCallback(() => { closeEditor(editor.id); }, [editor.id]);
  const onCloseStateChange = useCallback((dirty: boolean, saving: boolean) => {
    if (dirty || saving) closeStates.set(editor.id, { dirty, saving });
    else closeStates.delete(editor.id);
  }, [editor.id]);
  useLayoutEffect(() => () => { closeStates.delete(editor.id); }, [editor.id]);
  return (
    <AcpWorkspaceFile
      workspaceId={workspaceId}
      path={path}
      writable={writable}
      position={position}
      sourceEditorId={editor.id}
      visible={tab?.active && getGroup(groups, groups.active)?.activeId === editor.id}
      pdfReaderRef={pdfReaderRef}
      onPdfClose={onPdfClose}
      onCloseStateChange={onCloseStateChange}
      onSelectionChange={(text, lines, ranges, code) => setEditorSelection({
        editorId: editor.id,
        editorKind: editor.kind,
        editorTitle: resolveEditorTitle(editor),
        text,
        source: `acp:${workspaceId}/${path}${lines ? `#${lines}` : ""}`,
        location: { ...acpFileLocation(workspaceId, path), ranges: ranges?.map(sourceRange), ...code },
        range: null,
      })}
    />
  );
}

export function registerAcpWorkspaceFileEditorKind(): void {
  registerEditorKind({
    kind: KIND,
    title: ({ params }) => String(params.path).split("/").pop() ?? String(params.path),
    name: ({ params }) => String(params.path),
    icon: () => File,
    renderIcon: editor => <FileType type={getFileType(String(editor.params.path ?? ""))} size="mini" aria-hidden />,
    body: WorkspaceFileBody,
    mount: "keep-alive",
    hideMode: "visibility",
    confirmLeave: ({ id }) => {
      const state = closeStates.get(id);
      return Boolean(state?.saving || (state?.dirty && !window.confirm(i18next.t("acp:workspace.fileDiscardPrompt"))));
    },
  });

  registerAcpWorkspaceFileOpener(({ workspaceId, path, writable, position }, sourceEditorId) => {
    focusWorkspaceProject(workspaceId);
    const params = { workspaceId, path };
    const hasDraft = closeStates.has(resourceEditorId(KIND, params));
    const id = openEditor({ kind: KIND, params, besideEditorId: hasDraft ? undefined : sourceEditorId });
    patchEditorParams(id, { writable, position });
  });
}

import type { ContextResource } from "@/features/context";
import i18n from "@/i18n";
import { editorKind } from "./editor-registry";
import { resolveEditorTitle } from "./editor-tab-api";
import { allGroups, getWorkbenchState, type EditorRef } from "./workbench-store";

export function editorContextResource(editor: EditorRef, revision: number): ContextResource | null {
  const kind = editorKind(editor.kind);
  const snapshot = kind?.agentContext?.(editor);
  if (!kind || !snapshot) return null;
  const { entryId, articleId, attachmentKey, filename } = snapshot;
  const uri = typeof entryId === "string" && entryId ? `wiki:${entryId}`
    : typeof articleId === "string" && articleId ? `bib:${articleId}${attachmentKey ? `/${attachmentKey}` : ""}`
    : `workbench:${editor.id}`;
  return {
    kind: "editor", id: editor.id, title: kind.title(editor), source: editor.id,
    scope: typeof snapshot.scope === "string" ? snapshot.scope : "文档当前状态（每次发送时更新）",
    location: { uri, entryId, articleId, attachmentKey, filename, path: editor.params.path },
    revision: String(revision), content: JSON.stringify(snapshot, null, 2),
  };
}

export function editorTabDragResource(target: Element): ContextResource | undefined {
  const tabId = target.closest<HTMLElement>("[data-context-tab-id]")?.dataset.contextTabId;
  if (!tabId || target.closest("button")) return;
  return editorDragResource(tabId);
}

export function editorDragResource(tabId: string): ContextResource | undefined {
  const current = getWorkbenchState();
  const editor = allGroups(current.groups).flatMap(([, group]) => group.editors).find(item => item.id === tabId);
  if (!editor) return;
  const title = resolveEditorTitle(editor);
  const resource = editorContextResource(editor, current.revision);
  if (resource) return { ...resource, title, id: resource.location?.uri ?? resource.id };

  const uri = `workbench:${editor.id}`;
  return {
    kind: "editor", id: uri, title, source: uri,
    scope: i18n.t("context:tray.tabMetadata"),
    location: { uri, editorKind: editor.kind },
    content: JSON.stringify({ title, editorKind: editor.kind }, null, 2),
  };
}

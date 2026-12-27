import { File } from "lucide-react";
import { editorKind } from "../editor-registry";
import type { EditorRef } from "../workbench-store";

export function EditorTabIcon({ editor }: { editor: EditorRef }) {
  const kind = editorKind(editor.kind);
  if (kind?.renderIcon) return kind.renderIcon(editor);
  const Icon = kind?.icon?.(editor) ?? File;
  return <Icon className="size-3.5 shrink-0" aria-hidden />;
}

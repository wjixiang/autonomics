import { BookMarked, BookOpen, Highlighter, ImageIcon, PanelsTopLeft, ScrollText, TextSelect } from "lucide-react";
import { FileEntryIcon } from "@/components/file-manager/file-icon";
import { cn } from "@/lib/utils";
import type { ContextResource } from "./context-model";

const icons = {
  article: BookOpen,
  evidence: TextSelect,
  knowledge: BookMarked,
  editor: PanelsTopLeft,
  image: ImageIcon,
  manuscript: ScrollText,
};

export function ContextResourceIcon({ resource, className }: { resource: ContextResource; className?: string }) {
  const { kind, location } = resource;
  const filename = location?.filename;
  const size = cn("size-3 shrink-0", className);
  if (kind === "file" || (kind === "editor" && typeof filename === "string")) {
    const path = typeof filename === "string" ? filename : typeof location?.path === "string" ? location.path : resource.title;
    return <FileEntryIcon path={path} isDir={location?.isDirectory === true} className={size} />;
  }
  const Icon = kind === "evidence" && typeof location?.annotationId === "string" ? Highlighter : icons[kind];
  return <Icon aria-hidden className={size} />;
}

import i18n from "@/i18n";
import type { ContextResource } from "@/features/context";
import type { ReaderSelection } from "./reader-target";

export function readerSelectionReference(
  params: { articleId: string; title: string; attachmentKey?: string | null; expectedHash?: string | null },
  selection: ReaderSelection,
): ContextResource {
  return {
    kind: "evidence",
    id: JSON.stringify([params.articleId, params.attachmentKey ?? null, selection.page ?? null, selection.start ?? null, selection.end ?? null, selection.annotationId ?? null, selection.regions, selection.text]),
    title: i18n.t("workbench:reader.selectionTitle", { title: params.title }),
    scope: "阅读器选中文本（非全文）",
    source: `bib:${params.articleId}${params.attachmentKey ? ` · ${params.attachmentKey}` : ""}${selection.page ? ` · 第 ${selection.page} 页` : ""}${selection.start !== undefined ? ` · 字符 ${selection.start}–${selection.end}` : ""}`,
    location: { uri: `bib:${params.articleId}`, articleId: params.articleId, attachmentKey: params.attachmentKey, contentHash: params.expectedHash, page: selection.page, start: selection.start, end: selection.end, annotationId: selection.annotationId, regions: selection.regions },
    content: selection.text,
    description: selection.description,
  };
}

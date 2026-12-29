import "../src/i18n";
import { createRoot } from "react-dom/client";
import { ManagedEmbedding } from "../src/features/system/managed-embedding";

export function mount() {
  createRoot(document.body).render(<ManagedEmbedding />);
}

// The isolated library harnesses have no workbench renderer. Render the
// index panel only after the shortcut has activated the embedding tab.
export async function mountRequestedIndexSettings() {
  const { findEditor, resourceEditorId } = await import("../src/app/workbench/workbench-store");
  const editor = findEditor(resourceEditorId("config", {}));
  if ((editor?.state as { tab?: string })?.tab !== "embedding") {
    throw new Error("Expected the embedding settings tab");
  }
  const { EmbeddingIndexStatus } = await import("../src/features/system/embedding-index-status");
  const target = document.body.appendChild(document.createElement("div"));
  createRoot(target).render(<EmbeddingIndexStatus />);
}

import "../src/i18n";
import { createRoot } from "react-dom/client";
import { ManagedEmbedding } from "../src/features/system/managed-embedding";

export function mount() {
  createRoot(document.body).render(<ManagedEmbedding />);
}

import "@/i18n";
import { createRoot } from "react-dom/client";
import { LibraryMaintenance } from "@/features/bibliography/library-maintenance";

export function mountMaintenance(root: HTMLElement) {
  createRoot(root).render(<LibraryMaintenance onClose={() => undefined} />);
}

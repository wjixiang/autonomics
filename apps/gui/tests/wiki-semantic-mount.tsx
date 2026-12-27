import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { WikiSidebarView } from "../src/features/wiki/wiki-sidebar-view";
import { registerWikiCellOpener } from "../src/features/wiki/wiki-state";

export function mount() {
  registerWikiCellOpener(id => { document.body.dataset.opened = id; });
  createRoot(document.body).render(<><WikiSidebarView /><Toaster /></>);
}

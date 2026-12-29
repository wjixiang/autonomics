import { createRoot } from "react-dom/client";
import "@/i18n";
import { WikiEntrySurface } from "@/features/wiki/wiki-editor";

createRoot(document.getElementById("root")!).render(<WikiEntrySurface entryId="alpha" onNavigate={() => {}} />);

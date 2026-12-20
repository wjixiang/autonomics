// Test-only mount helper: served by Vite so bare 'react' imports resolve.
// In the app the workspace tabs live in the sidebar; standalone harnesses
// recreate that tab strip here so workflow tests can switch workspaces.
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { ContextTrayPopover } from "@/app/workbench/parts/context-tray-popover";
import { ContextBasketProvider, DraftContextAttachments, useContextBasket } from "@/features/context";
import { BibliographyView, type BibliographyWorkspace } from "@/features/bibliography";

const workspaces: Array<[BibliographyWorkspace, string]> = [
  ["library", "Library"],
  ["discover", "Discover"],
  ["subscriptions", "Subscriptions"],
];

// `focusArticleId` replays an internal `bib://` link jump, the way the
// workbench hands a deep-linked record to the library view.
function DragDestinations() {
  const agent = useContextBasket()?.forScope("test-agent", "");
  return createElement("footer", { className: "flex shrink-0 items-center justify-between px-2" },
    createElement("div", { "data-context-drop": "test-agent" },
      agent?.resources.length ? createElement(DraftContextAttachments, { resources: agent.resources, onRemove: agent.remove }) : "Agent draft"),
    createElement(ContextTrayPopover),
  );
}

export function mountBibliography(target: HTMLElement, options: { focusArticleId?: string; focusNonce?: number; contextDrag?: boolean } = {}) {
  target.style.height = "100vh"; target.style.display = "flex"; target.style.flexDirection = "column";
  function Harness() {
    const [workspace, setWorkspace] = useState<BibliographyWorkspace>("library");
    return createElement("div", { style: { display: "flex", minHeight: 0, flex: 1, flexDirection: "column" } },
      createElement("nav", { "aria-label": "Bibliography workspace", style: { display: "flex", flexWrap: "wrap", gap: 2, padding: 4, borderBottom: "1px solid #ddd" } },
        workspaces.map(([id, label]) => createElement("button", { key: id, type: "button", "aria-current": workspace === id ? "page" : undefined, onClick: () => setWorkspace(id) }, label)),
      ),
      createElement(BibliographyView, { workspace, focusArticleId: options.focusArticleId, focusNonce: options.focusNonce }),
      options.contextDrag && createElement(DragDestinations),
    );
  }
  const view = createElement(Harness);
  createRoot(target).render(options.contextDrag
    ? createElement(ContextBasketProvider, { scope: "tray", contextLabel: "Context", children: view })
    : view);
}

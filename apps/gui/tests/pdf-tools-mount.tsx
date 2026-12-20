import { useLayoutEffect } from "react";
import { Toaster } from "sonner";
import { createRoot } from "react-dom/client";
import { ContextBasketProvider, useContextBasket, useSelectionTrayDrop, type ContextResource } from "@/features/context";

const noWorkbenchResource = () => undefined;

export function mountHighlightDropTarget(onDraft: (resources: ContextResource[]) => void) {
  function DropTarget() {
    const resources = useContextBasket()?.forScope("test-agent", "").resources;
    useSelectionTrayDrop(true, noWorkbenchResource);
    useLayoutEffect(() => { if (resources) onDraft(resources); }, [resources]);
    return <div data-context-drop="test-agent" style={{
      position: "fixed", left: 8, bottom: 8, width: 90, height: 32, zIndex: 9999,
    }}>Agent draft</div>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  createRoot(container).render(
    <ContextBasketProvider scope="tray" contextLabel="Context">
      <DropTarget />
      <Toaster />
    </ContextBasketProvider>,
  );
}

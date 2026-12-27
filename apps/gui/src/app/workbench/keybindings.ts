/**
 * Global workbench keybindings. Installed once by the shell.
 * Browser-reserved combinations (Ctrl+T/W/N…) are deliberately untouched.
 */

import { cycleProject } from "./workbench-store";
import { useEffect } from "react";
import { openPalette, togglePalette } from "./command-registry";
import { toggleActiveEditorSidebar } from "./sidebar-toggle-registry";

/** Cycle workbench regions independently of each region's internal Tab order. */
function cycleWorkbenchFocus(backward: boolean) {
  const regions = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-project-sidebar], [data-container-sidebar], [data-editor-group]',
    ),
  ).filter(
    (element) =>
      element.getClientRects().length > 0 &&
      element.getBoundingClientRect().width > 0 &&
      element.getBoundingClientRect().height > 0,
  );
  if (!regions.length) return;
  const current = regions.findIndex((region) => region.contains(document.activeElement));
  const next = regions[(current + (backward ? -1 : 1) + regions.length) % regions.length];
  const focusable = Array.from(
    next.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]',
    ),
  ).find((element) => element.getClientRects().length > 0 && !element.closest("[inert]"));
  if (focusable) focusable.focus();
  else {
    next.tabIndex = -1;
    next.focus();
  }
}

export function useWorkbenchKeybindings(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "F6" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (document.activeElement?.closest('[role="dialog"]')) return;
        event.preventDefault();
        cycleWorkbenchFocus(event.shiftKey);
        return;
      }
      if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey &&
          (event.key === "ArrowUp" || event.key === "ArrowDown") &&
          !event.defaultPrevented && !document.activeElement?.closest('[role="dialog"], input, textarea, [contenteditable="true"]')) {
        event.preventDefault();
        cycleProject(event.key === "ArrowUp" ? -1 : 1);
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === "k" && !event.shiftKey && !event.altKey) {
        // Unified search & command palette (tabs, commands, knowledge base).
        event.preventDefault();
        togglePalette("all");
      } else if (key === "p" && event.shiftKey && !event.altKey) {
        // Power-user shortcut directly scoped to commands.
        event.preventDefault();
        openPalette("commands");
      } else if (key === "b" && !event.shiftKey && !event.altKey) {
        // Forward Ctrl+B to whichever container/editor tab is currently focused.
        event.preventDefault();
        toggleActiveEditorSidebar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
}

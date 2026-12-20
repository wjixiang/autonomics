import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import i18n from "@/i18n";
import { useContextBasket } from "./context-basket";
import { activateContextDropTarget, contextDropTargetAt } from "./context-drag";
import type { ContextResource } from "./context-model";
import { findDomEditorSelection } from "./editor-selection";
import { findSelectionCaptureSource, selectionResource, SELECTION_ASSISTANT_MAX_CHARS } from "./selection-assistant-source";

type DragSource = (x: number, y: number, target: Element) => ContextResource | undefined;
const dragSources = new WeakMap<Element, { resource: DragSource; onDragChange?: (active: boolean) => void }>();

export function registerContextDragSource(element: Element, resource: DragSource, onDragChange?: (active: boolean) => void) {
  dragSources.set(element, { resource, onDragChange });
  return () => { dragSources.delete(element); };
}

function registeredDragResource(target: Element, x: number, y: number) {
  for (let element: Element | null = target; element; element = element.parentElement) {
    const source = dragSources.get(element);
    const resource = source?.resource(x, y, target);
    if (resource) return { resource, onDragChange: source?.onDragChange };
  }
}

function resourceAt(event: PointerEvent): ContextResource | undefined {
  const { clientX: x, clientY: y, target } = event;
  if (!(target instanceof Element)) return;
  const modelResource = findSelectionCaptureSource(target, x, y);
  if (modelResource) return modelResource;

  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!Array.from(range.getClientRects()).some(rect =>
    rect.width > 0 && rect.height > 0 && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
  )) return;
  const domResource = findSelectionCaptureSource(target, x, y, range);
  if (domResource) return domResource;

  const saved = findDomEditorSelection(range);
  if (saved) {
    const uri = saved.source ?? saved.editorId;
    return selectionResource({
      title: saved.editorTitle, source: uri, location: saved.location ?? { uri },
    }, saved.text);
  }
}

function previewOffset(pointer: number, size: number, viewport: number) {
  const gap = 12;
  const position = pointer + gap + size <= viewport ? pointer + gap : pointer - gap - size;
  return Math.max(0, Math.min(position, viewport - size));
}

function positionPreview(element: HTMLDivElement, x: number, y: number) {
  const left = previewOffset(x, element.offsetWidth, window.innerWidth);
  const top = previewOffset(y, element.offsetHeight, window.innerHeight);
  element.style.transform = `translate(${left}px, ${top}px)`;
}

export function useSelectionTrayDrop(enabled: boolean, workbenchResource: (target: Element) => ContextResource | undefined) {
  const basket = useContextBasket();
  const basketRef = useRef(basket);
  basketRef.current = basket;
  const targetRef = useRef<HTMLButtonElement>(null);
  const dropZoneRef = useRef<HTMLDivElement>(null);
  const previewElement = useRef<HTMLDivElement | null>(null);
  const previewPointer = useRef({ x: 0, y: 0 });
  const previewRef = useCallback((element: HTMLDivElement | null) => {
    previewElement.current = element;
    if (element) positionPreview(element, previewPointer.current.x, previewPointer.current.y);
  }, []);
  const [dragResource, setDragResource] = useState<ContextResource | null>(null);
  const [dragState, setDragState] = useState<"idle" | "dragging" | "over" | "agent">("idle");

  useEffect(() => {
    if (!enabled) return;
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    let pending: { pointerId: number; x: number; y: number; resource: ContextResource; menuTrigger?: Element; onDragChange?: (active: boolean) => void } | null = null;
    let dragging = false;
    let suppressMenuUntil = 0;
    let highlighted: HTMLElement | null = null;
    const highlight = (target: HTMLElement | null) => {
      if (highlighted === target) return;
      highlighted?.removeAttribute("data-selection-drop-active");
      target?.setAttribute("data-selection-drop-active", "");
      highlighted = target;
    };
    const clearDragCursor = () => {
      delete document.documentElement.dataset.selectionDragCursor;
    };
    const reset = () => {
      if (dragging) pending?.onDragChange?.(false);
      pending = null;
      dragging = false;
      highlight(null);
      clearDragCursor();
      setDragResource(null);
      setDragState("idle");
    };
    const overTray = (event: PointerEvent) => {
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      return Boolean(hit && (targetRef.current?.contains(hit) || dropZoneRef.current?.contains(hit)));
    };

    document.addEventListener("pointerdown", event => {
      if (pending) reset();
      suppressMenuUntil = 0;
      if (event.button !== 2 || event.pointerType !== "mouse") return;
      if (!(event.target instanceof Element) || event.target.closest("[data-context-card]")) return;
      const source = registeredDragResource(event.target, event.clientX, event.clientY);
      const explicitResource = source?.resource ?? workbenchResource(event.target);
      const resource = explicitResource ?? resourceAt(event);
      if (!resource?.content.trim()) return;
      const menuTrigger = explicitResource ? event.target.closest('[data-context-menu="custom"]') ?? undefined : undefined;
      pending = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, resource, menuTrigger, onDragChange: source?.onDragChange };
      // Preserve the text before editors handle the right press as a caret move.
      event.preventDefault();
      event.stopPropagation();
    }, options);
    document.addEventListener("pointermove", event => {
      if (!pending || event.pointerId !== pending.pointerId) return;
      if (!(event.buttons & 2)) {
        reset();
        return;
      }
      const { clientX, clientY } = event;
      if (!dragging) {
        if (Math.hypot(clientX - pending.x, clientY - pending.y) < 6) return;
        dragging = true;
        setDragResource(pending.resource);
        pending.onDragChange?.(true);
      }
      previewPointer.current = { x: clientX, y: clientY };
      if (previewElement.current) positionPreview(previewElement.current, clientX, clientY);
      const isTray = overTray(event);
      const agentTarget = isTray ? null : contextDropTargetAt(event.clientX, event.clientY);
      highlight(agentTarget);
      document.documentElement.dataset.selectionDragCursor = isTray || agentTarget ? "copy" : "grabbing";
      setDragState(isTray ? "over" : agentTarget ? "agent" : "dragging");
    }, options);
    document.addEventListener("pointerup", event => {
      if (!pending || event.pointerId !== pending.pointerId || event.button !== 2) return;
      const { resource, menuTrigger } = pending;
      const openMenu = !dragging && menuTrigger && event.target instanceof Node && menuTrigger.contains(event.target);
      const isTray = dragging && overTray(event);
      const agentTarget = dragging && !isTray ? contextDropTargetAt(event.clientX, event.clientY) : null;
      const agentScope = agentTarget?.dataset.contextDrop;
      suppressMenuUntil = performance.now() + 500;
      reset();
      // On platforms that fire contextmenu on press, defer the row's menu until
      // release so a right-click can still open it without interfering with a drag.
      if (openMenu) {
        menuTrigger.dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true, cancelable: true, button: 2, clientX: event.clientX, clientY: event.clientY,
        }));
      }
      if (!isTray && !agentScope) return;
      const current = basketRef.current;
      if (!current?.available) {
        toast.info(i18n.t("workbench:reader.selectAgentFirst"));
        return;
      }
      const content = resource.content;
      const snapshot = resource.kind !== "editor" && resource.kind !== "article" && content.length > SELECTION_ASSISTANT_MAX_CHARS
        ? { ...resource, content: `${content.slice(0, SELECTION_ASSISTANT_MAX_CHARS)}…` }
        : resource;
      if (agentTarget && agentScope) {
        current.forScope(agentScope, "").addMany([snapshot]);
        activateContextDropTarget(agentTarget);
        toast.success(i18n.t("context:tray.addedToDraft"));
        return;
      }
      current.add(snapshot);
      toast.success(i18n.t("context:tray.collected"));
    }, options);
    document.addEventListener("contextmenu", event => {
      if (event.isTrusted && event.button === 2 && (pending || performance.now() < suppressMenuUntil)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, options);
    document.addEventListener("pointercancel", reset, options);
    window.addEventListener("blur", reset, { signal: events.signal });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && pending) {
        event.preventDefault();
        event.stopPropagation();
        suppressMenuUntil = performance.now() + 500;
        reset();
      }
    }, options);
    return () => {
      events.abort();
      if (dragging) pending?.onDragChange?.(false);
      highlight(null);
      clearDragCursor();
    };
  }, [enabled, workbenchResource]);

  return { targetRef, dropZoneRef, dragState, dragResource, previewRef };
}

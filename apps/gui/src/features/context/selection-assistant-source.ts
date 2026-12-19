import { useSyncExternalStore } from "react";
import type { ContextLocation } from "./context-location";
import type { ContextResource } from "./context-model";

export const SELECTION_ASSISTANT_MAX_CHARS = 12_000;

export type SelectionEdit = {
  isCurrent: () => boolean;
  currentText: () => string | null;
  subscribe: (notify: () => void) => () => void;
  normalize: (text: string) => string;
  apply: (text: string) => boolean;
};

export type SelectionAssistantSource = {
  owner: HTMLElement;
  resource: ContextResource;
  anchor: (compact?: boolean) => DOMRect | null;
  containsPoint?: (x: number, y: number) => boolean;
  focus?: () => void;
  edit?: SelectionEdit;
  /** The component already has its own selection toolbar. */
  hasToolbar?: boolean;
};

export type SelectionSourceInfo = { title: string; source: string; location: ContextLocation };

export function selectionResource(info: SelectionSourceInfo, text: string): ContextResource {
  return {
    kind: "evidence",
    id: JSON.stringify([info.location, text]),
    ...info,
    scope: "Selected passage",
    content: text,
  };
}

export function selectionRangeAnchor(range: Range): DOMRect | null {
  if (!range.startContainer.isConnected || !range.endContainer.isConnected || range.collapsed) return null;
  return Array.from(range.getClientRects()).filter(rect => rect.width && rect.height).at(-1) ?? null;
}

type Intent = "ask" | "rewrite";
type SourceState = {
  source: SelectionAssistantSource | null;
  request: { source: SelectionAssistantSource; intent: Intent } | null;
};

let state: SourceState = { source: null, request: null };
const listeners = new Set<() => void>();

function setState(next: SourceState) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const captureSources = new WeakMap<HTMLElement, {
  source: SelectionAssistantSource;
  range?: Range;
  text?: string;
}>();

export function findSelectionCaptureSource(target: Element, x: number, y: number, range?: Range) {
  for (let owner: Element | null = target; owner; owner = owner.parentElement) {
    if (!(owner instanceof HTMLElement)) continue;
    const capture = captureSources.get(owner);
    if (!capture) continue;
    if (capture.source.containsPoint) {
      if (!range && capture.source.containsPoint(x, y)) return capture.source.resource;
    } else if (range && capture.range && owner.contains(range.startContainer) && owner.contains(range.endContainer) &&
      owner.contains(capture.range.startContainer) && owner.contains(capture.range.endContainer) &&
      range.compareBoundaryPoints(Range.START_TO_START, capture.range) === 0 &&
      range.compareBoundaryPoints(Range.END_TO_END, capture.range) === 0 &&
      range.toString() === capture.text) {
      return capture.source.resource;
    }
  }
}

export function useSelectionAssistantSource() {
  return useSyncExternalStore(subscribe, () => state);
}

export function publishSelectionAssistant(source: SelectionAssistantSource) {
  if (source.containsPoint) {
    captureSources.set(source.owner, { source });
  } else {
    const selection = window.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    if (range && source.owner.contains(range.startContainer) && source.owner.contains(range.endContainer)) {
      captureSources.set(source.owner, { source, range: range.cloneRange(), text: range.toString() });
    }
  }
  setState({ ...state, source });
}

export function clearSelectionAssistant(owner: HTMLElement) {
  if (state.source?.owner !== owner) return;
  setState({ ...state, source: null });
}

export function openSelectionAssistant(source: SelectionAssistantSource, intent: Intent = "ask") {
  setState({ source, request: { source, intent } });
}

export function takeSelectionAssistantRequest(request: NonNullable<SourceState["request"]>) {
  if (state.request === request) setState({ ...state, request: null });
}

export function openCurrentSelectionAssistant(intent: Intent) {
  const source = state.source;
  if (!source?.owner.isConnected || !source.owner.getClientRects().length) return false;
  if (intent === "rewrite" && !source.edit) return false;
  openSelectionAssistant(source, intent);
  return true;
}


import type { ContextLocation } from "./context-location";
import type { ContextResource } from "./context-model";

export const SELECTION_CAPTURE_MAX_CHARS = 12_000;

export type SelectionCaptureSource = {
  owner: HTMLElement;
  resource: ContextResource;
  containsPoint?: (x: number, y: number) => boolean;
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

const captureSources = new WeakMap<HTMLElement, {
  source: SelectionCaptureSource;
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

export function publishSelectionCapture(source: SelectionCaptureSource) {
  if (source.containsPoint) {
    captureSources.set(source.owner, { source });
  } else {
    const selection = window.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    if (range && source.owner.contains(range.startContainer) && source.owner.contains(range.endContainer)) {
      captureSources.set(source.owner, { source, range: range.cloneRange(), text: range.toString() });
    }
  }
}

export function clearSelectionCapture(owner: HTMLElement) {
  captureSources.delete(owner);
}

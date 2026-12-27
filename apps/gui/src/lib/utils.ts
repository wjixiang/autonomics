export { cn } from "cn"

/**
 * crypto.randomUUID 只在安全上下文(HTTPS / localhost)里存在:网关以
 * 纯 HTTP 跑在局域网 IP 上时它是 undefined,裸调会在渲染期抛错掀翻
 * 整棵 React 树。getRandomValues 无此限制,作为回退即可。
 */
export function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/**
 * True when keyboard focus is currently inside a text input, contenteditable
 * surface, or code/composer editor outside `container`. Async mounts and
 * background auto-reloads use this guard so they never steal focus from typing.
 */
export function isEditingElsewhere(container: Element | null): boolean {
  const doc = container?.ownerDocument ?? document;
  const active = doc.activeElement;
  if (!(active instanceof HTMLElement) || active === doc.body) return false;
  if (container?.contains(active)) return false;
  if (active.isContentEditable || active.tagName === "TEXTAREA") return true;
  if (active.tagName === "INPUT") {
    return !NON_TEXT_INPUT_TYPES.has((active as HTMLInputElement).type.toLowerCase());
  }
  return Boolean(
    active.closest("[contenteditable='true'], [data-composer-input], .cm-editor, .monaco-editor"),
  );
}

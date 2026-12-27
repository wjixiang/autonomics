// Isolated-world DOM page operations shared by read/locate/click/fill/scroll
// and the deprecated `/current-page` endpoint.

const { invalidArgument } = require("../http.cjs");

const REF_RE = /^e[0-9]{1,16}$/;

function normalizeRef(raw) {
  if (typeof raw !== "string" || !raw) {
    throw invalidArgument("ref must be an element reference such as e1 or @e1.");
  }
  const normalized = raw.startsWith("@") ? raw.slice(1) : raw;
  if (!REF_RE.test(normalized)) {
    throw invalidArgument(`Invalid element reference "${raw}".`);
  }
  return normalized;
}

// Executed inside the page's isolated world (worldId 1001 or Page.createIsolatedWorld).
// Keep self-contained: no outer closures.
function pageOperation(input, resolvedElement) {
  if (input.action === "read") {
    function selectorFor(element) {
      const parts = [];
      for (let node = element; node && node !== document.body; node = node.parentElement) {
        if (node.id) {
          const id = `#${CSS.escape(node.id)}`;
          if (document.querySelectorAll(id).length === 1) return [id, ...parts].join(" > ");
        }
        const siblings = Array.from(node.parentElement?.children ?? []).filter(child => child.localName === node.localName);
        parts.unshift(`${node.localName}:nth-of-type(${siblings.indexOf(node) + 1})`);
      }
      return ["body", ...parts].join(" > ");
    }
    const elements = input.includeElements === false
      ? []
      : Array.from(document.querySelectorAll("a[href], button, input, textarea, select, [role=button]"))
          .filter(element => element.getClientRects().length && getComputedStyle(element).visibility === "visible")
          .slice(0, 60)
          .map(element => ({
            tag: element.tagName.toLowerCase(),
            selector: selectorFor(element),
            name: element.getAttribute("name"),
            label: (element.getAttribute("aria-label") || element.innerText || element.getAttribute("placeholder") || "").slice(0, 140),
          }));
    return { url: location.href, title: document.title, text: document.body?.innerText.slice(0, 24000) ?? "", elements };
  }
  if (input.url && input.url !== location.href) {
    throw new Error("Page changed. Read the current page before acting.");
  }
  if (input.action === "scroll") {
    window.scrollBy(0, input.delta);
    return { scrolled: input.delta };
  }
  const element = resolvedElement ?? document.querySelector(input.selector);
  if (resolvedElement && (!element.isConnected || element.ownerDocument !== document)) return null;
  if (!(element instanceof HTMLElement) || !element.getClientRects().length ||
      getComputedStyle(element).visibility !== "visible" || element.matches(":disabled")) {
    throw new Error("NOT_INTERACTABLE: No visible enabled element matches the target.");
  }
  const target = input.ref ?? input.selector;
  if (input.action === "locate") {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { ref: target, tag: element.localName, bounds: { x, y, width, height } };
  }
  element.scrollIntoView({ block: "center", inline: "nearest" });
  if (input.action === "click") {
    element.click();
    return { clicked: target };
  }
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
    : element instanceof HTMLInputElement && ["text", "search", "url", "tel", "email", "number", "password"].includes(element.type)
      ? HTMLInputElement.prototype : null;
  if (!prototype || element.readOnly) {
    throw new Error("NOT_INTERACTABLE: Select an editable text field.");
  }
  element.focus();
  Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, input.text);
  element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: input.text }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return { typed: target };
}

module.exports = { REF_RE, normalizeRef, pageOperation };

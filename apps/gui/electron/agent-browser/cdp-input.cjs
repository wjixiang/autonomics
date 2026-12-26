// CDP trusted input helpers: mouse clicks with occlusion checks, keyboard
// typing/key presses, fill with insertText + fallback, select/check/hover/focus.

const { NOT_INTERACTABLE, STALE_REF } = require("./errors.cjs");
const { invalidArgument } = require("./http.cjs");

const NAMED_KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Insert: { key: "Insert", code: "Insert", keyCode: 45 },
};
for (let i = 1; i <= 12; i++) {
  NAMED_KEYS[`F${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };
}

const MODIFIER_BITS = {
  alt: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

function parseKeySpec(spec) {
  if (typeof spec !== "string" || !spec || spec.length > 64) {
    throw invalidArgument("press: key must be a non-empty key name such as Enter or Control+a.");
  }
  if (spec === " ") return { ...NAMED_KEYS.Space, modifiers: 0 };
  if (spec.length === 1) {
    const upper = spec.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}`
      : /^[0-9]$/.test(spec) ? `Digit${spec}` : "";
    return { key: spec, code, keyCode: upper.charCodeAt(0), text: spec, modifiers: 0 };
  }
  if (!spec.trim()) {
    throw invalidArgument("press: key must be a non-empty key name such as Enter or Control+a.");
  }
  const parts = spec.split("+").filter(Boolean);
  if (parts.length === 0) throw invalidArgument(`press: invalid key "${spec}".`);
  let modifiers = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    const bit = MODIFIER_BITS[parts[i].toLowerCase()];
    if (!bit) throw invalidArgument(`press: unknown modifier "${parts[i]}".`);
    modifiers |= bit;
  }
  const main = parts[parts.length - 1];
  if (NAMED_KEYS[main]) {
    return { ...NAMED_KEYS[main], modifiers };
  }
  if (main.length === 1) {
    const upper = main.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}`
      : /^[0-9]$/.test(main) ? `Digit${main}`
      : main === " " ? "Space" : "";
    const keyCode = upper.charCodeAt(0);
    // Only attach text when Control/Meta/Alt are not held.
    const text = (modifiers & (1 | 2 | 4)) === 0 ? main : undefined;
    return { key: main, code, keyCode, text, modifiers };
  }
  throw invalidArgument(`press: unknown key "${main}".`);
}

function raceWithDialog(sessions, session, workPromise) {
  const waiter = sessions.waitForDialogOpen(session);
  // Prevent unhandled rejection if a dialog opened and the underlying CDP
  // dispatch rejects later when the page navigates or closes.
  workPromise.catch(() => {});
  return Promise.race([
    workPromise.then(value => ({ kind: "done", value })),
    waiter.promise.then(dialog => ({ kind: "dialog", dialog })),
  ]).finally(() => waiter.cancel());
}

async function createIsolatedContext(send) {
  const { frameTree } = await send("Page.getFrameTree");
  const { executionContextId } = await send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "autonomics-agent-browser",
  });
  return executionContextId;
}

async function resolveTarget(send, { refEntry, ref, selector }) {
  const executionContextId = await createIsolatedContext(send);
  let backendNodeId;
  if (refEntry) {
    backendNodeId = refEntry.backendNodeId;
  } else {
    const { root } = await send("DOM.getDocument", { depth: 1 });
    const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector });
    if (!nodeId) {
      throw NOT_INTERACTABLE(`No element matches selector "${selector}".`);
    }
    const { node } = await send("DOM.describeNode", { nodeId });
    backendNodeId = node?.backendNodeId;
    if (!backendNodeId) {
      throw NOT_INTERACTABLE(`Could not resolve selector "${selector}".`);
    }
  }
  const resolved = await send("DOM.resolveNode", { backendNodeId, executionContextId }).catch(() => null);
  const objectId = resolved?.object?.objectId;
  if (!objectId) {
    if (refEntry) throw STALE_REF(ref);
    throw NOT_INTERACTABLE(`No element matches selector "${selector}".`);
  }
  return { backendNodeId, objectId, executionContextId };
}

async function callOnObject(send, objectId, functionDeclaration, args = []) {
  const response = await send("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration,
    arguments: args,
    returnByValue: true,
  });
  if (response.exceptionDetails) {
    const message = response.exceptionDetails.exception?.description?.split("\n")[0]
      || response.exceptionDetails.text
      || "Element operation failed.";
    throw new Error(message);
  }
  return response.result?.value;
}

async function checkElementState(send, objectId, isRef, ref) {
  const state = await callOnObject(send, objectId, `function() {
    if (!this.isConnected || this.ownerDocument !== document) return { status: "stale" };
    if (!(this instanceof HTMLElement)) return { status: "not_interactable", reason: "Target is not an HTML element." };
    const style = getComputedStyle(this);
    if (!this.getClientRects().length || style.visibility !== "visible" || style.display === "none") {
      return { status: "not_interactable", reason: "Target element is not visible." };
    }
    if (this.matches(":disabled") || this.getAttribute("aria-disabled") === "true") {
      return { status: "not_interactable", reason: "Target element is disabled." };
    }
    return {
      status: "ok",
      tag: this.localName,
      type: this instanceof HTMLInputElement ? this.type : null,
      readOnly: Boolean(this.readOnly),
      contentEditable: Boolean(this.isContentEditable),
      role: this.getAttribute("role"),
      checked: this instanceof HTMLInputElement ? Boolean(this.checked)
        : this.getAttribute("aria-checked") === "true",
    };
  }`);
  if (state?.status === "stale") {
    if (isRef) throw STALE_REF(ref);
    throw NOT_INTERACTABLE("Target element is no longer attached to the document.");
  }
  if (state?.status !== "ok") {
    throw NOT_INTERACTABLE(state?.reason || "Target element is not interactable.");
  }
  return state;
}

async function scrollTargetIntoView(send, backendNodeId, objectId) {
  try {
    await send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
  } catch {
    await callOnObject(send, objectId, `function() {
      this.scrollIntoView({ block: "center", inline: "nearest" });
    }`);
  }
}

async function targetCenterPoint(send, backendNodeId, objectId) {
  try {
    const { quads } = await send("DOM.getContentQuads", { backendNodeId });
    if (Array.isArray(quads) && quads.length > 0) {
      for (const q of quads) {
        if (!Array.isArray(q) || q.length < 8) continue;
        const xs = [q[0], q[2], q[4], q[6]];
        const ys = [q[1], q[3], q[5], q[7]];
        const width = Math.max(...xs) - Math.min(...xs);
        const height = Math.max(...ys) - Math.min(...ys);
        if (width > 0 && height > 0) {
          return {
            x: (q[0] + q[2] + q[4] + q[6]) / 4,
            y: (q[1] + q[3] + q[5] + q[7]) / 4,
          };
        }
      }
    }
  } catch {
    // Fall back to getBoundingClientRect below.
  }
  const rect = await callOnObject(send, objectId, `function() {
    const r = this.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  }`);
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) {
    throw NOT_INTERACTABLE("Target element has zero visible area.");
  }
  return { x: rect.x, y: rect.y };
}

async function checkNotOccluded(send, { backendNodeId, objectId, executionContextId }, { x, y }) {
  let hit;
  try {
    hit = await send("DOM.getNodeForLocation", {
      x: Math.round(x),
      y: Math.round(y),
      includeUserAgentShadowDOM: true,
    });
  } catch {
    return;
  }
  if (!hit?.backendNodeId || hit.backendNodeId === backendNodeId) return;
  const hitObj = await send("DOM.resolveNode", {
    backendNodeId: hit.backendNodeId,
    executionContextId,
  }).catch(() => null);
  if (!hitObj?.object?.objectId) return;
  const verdict = await callOnObject(send, objectId, `function(hit) {
    if (!hit) return { occluded: false };
    if (this === hit || this.contains(hit)) return { occluded: false };
    if (hit instanceof HTMLLabelElement && hit.control === this) return { occluded: false };
    const tag = hit.tagName ? hit.tagName.toLowerCase() : "node";
    const id = hit.id ? "#" + hit.id : "";
    const cls = typeof hit.className === "string" && hit.className.trim()
      ? "." + hit.className.trim().split(/\\s+/).slice(0, 2).join(".")
      : "";
    return { occluded: true, by: "<" + tag + id + cls + ">" };
  }`, [{ objectId: hitObj.object.objectId }]);
  if (verdict?.occluded) {
    throw NOT_INTERACTABLE(`Target element is occluded by ${verdict.by}.`);
  }
}

async function cdpClick(send, sessions, session, targetSpec, { doubleClick = false } = {}) {
  const target = await resolveTarget(send, targetSpec);
  await checkElementState(send, target.objectId, Boolean(targetSpec.refEntry), targetSpec.ref);
  await scrollTargetIntoView(send, target.backendNodeId, target.objectId);
  const point = await targetCenterPoint(send, target.backendNodeId, target.objectId);
  await checkNotOccluded(send, target, point);

  const dispatch = async () => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none" });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 });
    if (doubleClick) {
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 2 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 2 });
    }
  };
  await raceWithDialog(sessions, session, dispatch());
}

async function cdpHover(send, targetSpec) {
  const target = await resolveTarget(send, targetSpec);
  await checkElementState(send, target.objectId, Boolean(targetSpec.refEntry), targetSpec.ref);
  await scrollTargetIntoView(send, target.backendNodeId, target.objectId);
  const point = await targetCenterPoint(send, target.backendNodeId, target.objectId);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none" });
}

async function cdpFocus(send, targetSpec) {
  const target = await resolveTarget(send, targetSpec);
  await checkElementState(send, target.objectId, Boolean(targetSpec.refEntry), targetSpec.ref);
  await scrollTargetIntoView(send, target.backendNodeId, target.objectId);
  try {
    await send("DOM.focus", { backendNodeId: target.backendNodeId });
  } catch {
    await callOnObject(send, target.objectId, "function() { this.focus(); }");
  }
}

async function cdpScrollIntoView(send, targetSpec) {
  const target = await resolveTarget(send, targetSpec);
  await checkElementState(send, target.objectId, Boolean(targetSpec.refEntry), targetSpec.ref);
  await scrollTargetIntoView(send, target.backendNodeId, target.objectId);
}

const EDITABLE_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", "number", "password"]);

async function cdpFill(send, sessions, session, targetSpec, value) {
  const target = await resolveTarget(send, targetSpec);
  const state = await checkElementState(send, target.objectId, Boolean(targetSpec.refEntry), targetSpec.ref);
  const isTextInput = state.tag === "textarea"
    || (state.tag === "input" && EDITABLE_INPUT_TYPES.has(state.type || "text"));
  if ((!isTextInput && !state.contentEditable) || state.readOnly) {
    throw NOT_INTERACTABLE("Select an editable text field.");
  }

  await scrollTargetIntoView(send, target.backendNodeId, target.objectId);
  try {
    await send("DOM.focus", { backendNodeId: target.backendNodeId });
  } catch {
    // Focus in isolated world below.
  }
  await callOnObject(send, target.objectId, `function() {
    this.focus();
    if (typeof this.select === "function") {
      this.select();
    } else if (this.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(this);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }`);

  let cdpSucceeded = false;
  try {
    const clearAndInsert = async () => {
      await send("Input.dispatchKeyEvent", {
        type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8,
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8,
      });
      if (value.length > 0) {
        await send("Input.insertText", { text: value });
      }
    };
    const outcome = await raceWithDialog(sessions, session, clearAndInsert());
    if (outcome.kind === "dialog") return;
    const actual = await callOnObject(send, target.objectId, `function() {
      return this.isContentEditable ? (this.textContent ?? "") : (this.value ?? "");
    }`);
    cdpSucceeded = actual === value;
  } catch {
    cdpSucceeded = false;
  }

  // Fallback to native value setter when CDP insertText did not update the
  // value (e.g. specialized widgets or controlled inputs).
  if (!cdpSucceeded && isTextInput) {
    await callOnObject(send, target.objectId, `function(next) {
      const prototype = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(this, next);
      this.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: next }));
      this.dispatchEvent(new Event("change", { bubbles: true }));
    }`, [{ value }]);
  }
}

async function cdpType(send, sessions, session, text) {
  const work = async () => {
    if (text.length > 256) {
      await send("Input.insertText", { text });
      return;
    }
    for (const ch of text) {
      if (ch === "\n") {
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      } else if (ch === "\t") {
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      } else if (ch >= " " && ch <= "~") {
        const spec = parseKeySpec(ch);
        await send("Input.dispatchKeyEvent", {
          type: "keyDown", key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, text: ch,
        });
        await send("Input.dispatchKeyEvent", {
          type: "keyUp", key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode,
        });
      } else {
        await send("Input.insertText", { text: ch });
      }
    }
  };
  await raceWithDialog(sessions, session, work());
}

async function cdpPress(send, sessions, session, keySpec) {
  const parsed = parseKeySpec(keySpec);
  const work = async () => {
    await send("Input.dispatchKeyEvent", {
      type: "keyDown",
      modifiers: parsed.modifiers,
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.keyCode,
      ...(parsed.text !== undefined ? { text: parsed.text } : {}),
    });
    await send("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers: parsed.modifiers,
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.keyCode,
    });
  };
  await raceWithDialog(sessions, session, work());
}

async function cdpSelect(send, targetSpec, value) {
  const target = await resolveTarget(send, targetSpec);
  const state = await checkElementState(send, target.objectId, Boolean(targetSpec.refEntry), targetSpec.ref);
  if (state.tag !== "select") {
    throw NOT_INTERACTABLE("Target element is not a <select> dropdown.");
  }
  const result = await callOnObject(send, target.objectId, `function(val) {
    const option = Array.from(this.options).find(opt => opt.value === val && !opt.disabled);
    if (!option) return { ok: false };
    this.value = val;
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, value: this.value };
  }`, [{ value }]);
  if (!result?.ok) {
    throw NOT_INTERACTABLE(`No enabled option with value "${value}" in <select>.`);
  }
}

async function cdpSetChecked(send, sessions, session, targetSpec, desired) {
  const target = await resolveTarget(send, targetSpec);
  const state = await checkElementState(send, target.objectId, Boolean(targetSpec.refEntry), targetSpec.ref);
  const isCheckbox = state.tag === "input" && state.type === "checkbox";
  const isRadio = state.tag === "input" && state.type === "radio";
  const isAriaToggle = ["checkbox", "switch", "radio"].includes(state.role);
  if (!isCheckbox && !isRadio && !isAriaToggle) {
    throw NOT_INTERACTABLE("Target element is not a checkbox, switch, or radio button.");
  }
  if (isRadio && !desired) {
    throw NOT_INTERACTABLE("Radio buttons cannot be unchecked directly.");
  }
  if (state.checked === desired) {
    return { changed: false, checked: desired };
  }
  await scrollTargetIntoView(send, target.backendNodeId, target.objectId);
  const point = await targetCenterPoint(send, target.backendNodeId, target.objectId);
  await checkNotOccluded(send, target, point);
  const dispatch = async () => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none" });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 });
  };
  await raceWithDialog(sessions, session, dispatch());
  return { changed: true, checked: desired };
}

async function cdpScroll(send, page, delta) {
  const before = await page.executeJavaScriptInIsolatedWorld(1001, [{
    code: "({ y: window.scrollY, w: window.innerWidth, h: window.innerHeight, sh: document.documentElement.scrollHeight })",
  }], false).catch(() => ({ y: 0, w: 400, h: 400, sh: 0 }));

  let wheelTried = false;
  try {
    await send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: Math.max(1, Math.round((before.w || 400) / 2)),
      y: Math.max(1, Math.round((before.h || 400) / 2)),
      deltaX: 0,
      deltaY: delta,
    });
    wheelTried = true;
  } catch {
    wheelTried = false;
  }

  // Fallback to window.scrollBy when mouseWheel did not move a scrollable page
  // (for example on a hidden WebContentsView or minimal unit-test stub).
  if (!wheelTried) {
    await page.executeJavaScriptInIsolatedWorld(1001, [{
      code: `window.scrollBy(0, ${JSON.stringify(delta)})`,
    }], true);
    return;
  }
  const afterY = await page.executeJavaScriptInIsolatedWorld(1001, [{
    code: "window.scrollY",
  }], false).catch(() => before.y);
  const canScroll = delta > 0
    ? before.y + before.h < before.sh
    : before.y > 0;
  if (canScroll && afterY === before.y) {
    await page.executeJavaScriptInIsolatedWorld(1001, [{
      code: `window.scrollBy(0, ${JSON.stringify(delta)})`,
    }], true);
  }
}

module.exports = {
  cdpClick,
  cdpFill,
  cdpFocus,
  cdpHover,
  cdpPress,
  cdpScroll,
  cdpScrollIntoView,
  cdpSelect,
  cdpSetChecked,
  cdpType,
  parseKeySpec,
};

const PICKER_WORLD = 141;

function elementSelector(element) {
  const path = [];
  for (let current = element; current; current = current.parentElement) {
    if (current.id && document.getElementById(current.id) === current) {
      path.unshift("#" + CSS.escape(current.id));
      break;
    }
    let index = 1;
    for (let sibling = current.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.localName === current.localName) index++;
    }
    path.unshift(CSS.escape(current.localName) + ":nth-of-type(" + index + ")");
  }
  return path.join(" > ");
}

function pickElement(elementSelector, requestId) {
  const excluded = "input, textarea, select, [contenteditable], [hidden], [inert], script, style, template, noscript, iframe, frame, object, embed";
  const host = document.createElement("div");
  host.setAttribute("popover", "manual");
  host.style.cssText = "all:initial;position:fixed;inset:0;width:auto;height:auto;margin:0;border:0;padding:0;overflow:hidden;background:transparent;cursor:crosshair";
  const shadow = host.attachShadow({ mode: "closed" });
  const outline = document.createElement("div");
  outline.style.cssText = "position:absolute;box-sizing:border-box;border:2px solid #38bdf8;background:#38bdf833;pointer-events:none;display:none";
  shadow.append(outline);
  document.documentElement.append(host);
  host.showPopover();

  const listeners = new AbortController();
  const { signal } = listeners;
  let point;

  function targetAtPoint() {
    if (!point) return null;
    host.style.pointerEvents = "none";
    const element = document.elementFromPoint(point.x, point.y);
    host.style.pointerEvents = "";
    return element && document.body?.contains(element) && element !== document.body && !element.closest(excluded) ? element : null;
  }

  function highlight() {
    const target = targetAtPoint();
    outline.style.display = target ? "block" : "none";
    if (!target) return;
    const { x, y, width, height } = target.getBoundingClientRect();
    Object.assign(outline.style, {
      left: x + "px", top: y + "px", width: width + "px", height: height + "px",
    });
  }

  function readElement(target) {
    const escape = value => value.replace(/[&<>"]/g, character => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[character]
    ));
    const text = [];
    let remainingNodes = 48;
    let remainingText = 1600;
    function markup(node, depth) {
      if (remainingNodes-- <= 0 || depth > 6) return "";
      if (node.nodeType === Node.TEXT_NODE) {
        const value = node.data.slice(0, remainingText).replace(/\s+/g, " ");
        remainingText -= value.length;
        text.push(value);
        return escape(value);
      }
      if (!(node instanceof Element) || node.matches(excluded)) return "";
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility !== "visible") return "";
      const tag = node.localName;
      const attrs = ["id", "class", "role"].map(name => {
        const value = node.getAttribute(name);
        return value ? ' ' + name + '="' + escape(value.slice(0, 120)) + '"' : "";
      }).join("");
      if (/^(area|br|col|hr|img|source|wbr)$/.test(tag)) return "<" + tag + attrs + ">";
      let children = "";
      for (const child of node.childNodes) {
        if (remainingNodes <= 0) break;
        children += markup(child, depth + 1);
      }
      return "<" + tag + attrs + ">" + children + "</" + tag + ">";
    }
    const html = markup(target, 0).slice(0, 4500);
    const computed = getComputedStyle(target);
    const styles = Object.fromEntries([
      "display", "position", "color", "background-color", "font-family", "font-size", "font-weight",
      "line-height", "padding", "margin", "border-radius", "gap",
    ].map(key => [key, computed.getPropertyValue(key).slice(0, 120)]));
    const { x, y, width, height } = target.getBoundingClientRect();
    return {
      selector: elementSelector(target).slice(0, 1024),
      tag: target.localName,
      text: text.join(" ").replace(/\s+/g, " ").trim(),
      html,
      styles,
      bounds: { x, y, width, height },
      point,
    };
  }

  return new Promise((resolve) => {
    function finish(result = null) {
      listeners.abort();
      host.remove();
      delete globalThis.autonomicsElementPicker;
      resolve(result);
    }
    globalThis.autonomicsElementPicker?.finish();
    globalThis.autonomicsElementPicker = { requestId, finish };
    function intercept(event) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === "click" && event.button === 0) {
        point = { x: event.clientX, y: event.clientY };
        const target = targetAtPoint();
        if (target) finish(readElement(target));
      }
    }
    for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "auxclick", "contextmenu"]) {
      window.addEventListener(type, intercept, { capture: true, signal });
    }
    window.addEventListener("pointermove", (event) => {
      point = { x: event.clientX, y: event.clientY };
      highlight();
    }, { signal });
    document.addEventListener("scroll", highlight, { capture: true, signal });
    window.addEventListener("resize", highlight, { signal });
  });
}

function startElementPicker(page, requestId) {
  return page.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [{
    code: `(${pickElement})(${elementSelector}, ${requestId})`,
  }]);
}

function stopElementPicker(page, requestId) {
  return page.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [{
    code: `if (globalThis.autonomicsElementPicker?.requestId === ${requestId}) globalThis.autonomicsElementPicker.finish()`,
  }]);
}

module.exports = { startElementPicker, stopElementPicker };

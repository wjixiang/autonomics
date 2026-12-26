const { withBrowserDebugger: withPageDebugger } = require("../browser-viewport.cjs");
const { NOT_INTERACTABLE } = require("./errors.cjs");

const MAX_NODES = 300;
const REFERENCE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "switch",
  "combobox", "listbox", "option", "menuitem", "menuitemcheckbox", "menuitemradio",
  "tab", "treeitem", "slider", "spinbutton", "DisclosureTriangle",
]);
const AX_PROPERTIES = new Set(["disabled", "checked", "expanded", "selected", "level", "required"]);

function maskPasswordText(value) {
  return typeof value === "string"
    ? value.replace(/[\u2022\u25cf\u25e6\u25a0]{2,}/g, "[masked]").slice(0, 240)
    : "";
}

async function resolveLinkHref(send, backendNodeId) {
  try {
    const { node } = await send("DOM.describeNode", { backendNodeId });
    const attrs = node?.attributes;
    if (!Array.isArray(attrs)) return null;
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      if (attrs[i] === "href" && typeof attrs[i + 1] === "string") {
        const href = attrs[i + 1].trim();
        if (href && !/^javascript:/i.test(href)) return href.slice(0, 512);
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function accessibilitySnapshot(send, nextReference, options = {}) {
  const { selector = null, depth: maxDepth = null, urls = false } = options;
  let nodes;
  if (selector) {
    const { root } = await send("DOM.getDocument", { depth: 1 });
    const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector });
    if (!nodeId) {
      throw NOT_INTERACTABLE(`No element matches selector "${selector}".`);
    }
    const { node } = await send("DOM.describeNode", { nodeId });
    if (!node?.backendNodeId) {
      throw NOT_INTERACTABLE(`Could not resolve selector "${selector}".`);
    }
    ({ nodes } = await send("Accessibility.getPartialAXTree", {
      backendNodeId: node.backendNodeId,
      fetchRelatives: false,
    }));
  } else {
    ({ nodes } = await send("Accessibility.getFullAXTree"));
  }

  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  const references = new Map();
  const tree = [];
  const stack = nodes
    .filter(node => !byId.has(node.parentId))
    .reverse()
    .map(node => ({ node, parent: null, level: 0 }));

  while (stack.length && tree.length < MAX_NODES) {
    const { node, parent, level } = stack.pop();
    const role = node.role?.value;
    let childParent = parent;
    let childLevel = level;
    if (!node.ignored && typeof role === "string" && !["none", "generic", "InlineTextBox"].includes(role)) {
      if (maxDepth !== null && level > maxDepth) continue;
      childParent = tree.length;
      childLevel = level + 1;
      const name = maskPasswordText(node.name?.value);
      const entry = { parent, role, name };
      for (const property of node.properties ?? []) {
        const value = property.value?.value;
        if (AX_PROPERTIES.has(property.name) &&
            (typeof value === "boolean" || typeof value === "number" || ["true", "false", "mixed"].includes(value))) {
          entry[property.name] = value;
        }
      }
      if (REFERENCE_ROLES.has(role) && node.backendDOMNodeId && entry.disabled !== true) {
        entry.ref = nextReference();
        references.set(entry.ref, { backendNodeId: node.backendDOMNodeId, role });
      }
      if (urls && role === "link" && node.backendDOMNodeId) {
        const href = await resolveLinkHref(send, node.backendDOMNodeId);
        if (href) entry.url = href;
      }
      tree.push(entry);
      // Blink can expose the contents of an editable field as a StaticText child.
      if (role === "textbox" || role === "searchbox") continue;
    }
    if (maxDepth !== null && childLevel > maxDepth) continue;
    for (let index = (node.childIds?.length ?? 0) - 1; index >= 0; index--) {
      const child = byId.get(node.childIds[index]);
      if (child) stack.push({ node: child, parent: childParent, level: childLevel });
    }
  }
  return { tree, references, truncated: stack.length > 0 };
}

async function operateOnReference(send, backendNodeId, input, pageOperation, isCurrent) {
  const { frameTree } = await send("Page.getFrameTree");
  const { executionContextId } = await send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "autonomics-agent-browser",
  });
  const resolved = await send("DOM.resolveNode", { backendNodeId, executionContextId }).catch(() => null);
  if (!resolved?.object.objectId || !isCurrent()) return null;
  const response = await send("Runtime.callFunctionOn", {
    objectId: resolved.object.objectId,
    functionDeclaration: `function(input) { return (${pageOperation})(input, this); }`,
    arguments: [{ value: input }],
    returnByValue: true,
    userGesture: input.action !== "locate",
  });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description?.split("\n")[0] || "Element action failed.");
  }
  return response.result.value;
}

module.exports = { accessibilitySnapshot, operateOnReference, withPageDebugger };

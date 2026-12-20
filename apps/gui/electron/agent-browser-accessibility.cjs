const MAX_NODES = 300;
const REFERENCE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "switch",
  "combobox", "listbox", "option", "menuitem", "menuitemcheckbox", "menuitemradio",
  "tab", "treeitem", "slider", "spinbutton", "DisclosureTriangle",
]);
const AX_PROPERTIES = new Set(["disabled", "checked", "expanded", "selected", "level", "required"]);

async function withPageDebugger(page, operation) {
  const debuggerSession = page.debugger;
  if (debuggerSession.isAttached()) throw new Error("The shared page debugger is already in use.");
  debuggerSession.attach("1.3");
  try {
    return await operation((method, params) => debuggerSession.sendCommand(method, params));
  } finally {
    if (!page.isDestroyed() && debuggerSession.isAttached()) debuggerSession.detach();
  }
}

async function accessibilitySnapshot(send, nextReference) {
  const { nodes } = await send("Accessibility.getFullAXTree");
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  const references = new Map();
  const tree = [];
  const stack = nodes.filter(node => !byId.has(node.parentId)).reverse().map(node => ({ node, parent: null }));
  while (stack.length && tree.length < MAX_NODES) {
    const { node, parent } = stack.pop();
    const role = node.role?.value;
    let childParent = parent;
    if (!node.ignored && typeof role === "string" && !["none", "generic", "InlineTextBox"].includes(role)) {
      childParent = tree.length;
      const name = typeof node.name?.value === "string"
        ? node.name.value.replace(/[\u2022\u25cf\u25e6\u25a0]{2,}/g, "[masked]").slice(0, 240) : "";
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
        references.set(entry.ref, node.backendDOMNodeId);
      }
      tree.push(entry);
      // Blink can expose the contents of an editable field as a StaticText child.
      if (role === "textbox" || role === "searchbox") continue;
    }
    for (let index = (node.childIds?.length ?? 0) - 1; index >= 0; index--) {
      const child = byId.get(node.childIds[index]);
      if (child) stack.push({ node: child, parent: childParent });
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

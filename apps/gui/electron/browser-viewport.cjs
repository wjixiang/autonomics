const connections = new WeakMap();

function ensureConnection(page) {
  const client = page.debugger;
  let connection = connections.get(page);
  if (connection && !client.isAttached()) {
    connections.delete(page);
    connection = undefined;
  }
  if (!connection) {
    if (client.isAttached()) {
      throw new Error("The page debugger is already in use by another client (such as DevTools).");
    }
    client.attach("1.3");
    connection = { active: 0, viewport: false, agent: false };
    connections.set(page, connection);
  }
  return connection;
}

function maybeDetach(page, connection) {
  const client = page.debugger;
  if (!connection.active && !connection.viewport && !connection.agent && connections.get(page) === connection) {
    connections.delete(page);
    if (!page.isDestroyed() && client.isAttached()) client.detach();
  }
}

async function withBrowserDebugger(page, operation, holdViewport) {
  const connection = ensureConnection(page);
  const client = page.debugger;
  connection.active++;
  try {
    const result = await operation((method, params) => client.sendCommand(method, params));
    if (holdViewport !== undefined) connection.viewport = holdViewport;
    return result;
  } finally {
    connection.active--;
    maybeDetach(page, connection);
  }
}

function holdAgentDebugger(page) {
  const connection = ensureConnection(page);
  connection.agent = true;
  return (method, params) => page.debugger.sendCommand(method, params);
}

function releaseAgentDebugger(page) {
  const connection = connections.get(page);
  if (!connection) return;
  connection.agent = false;
  maybeDetach(page, connection);
}

function viewportDimensions(value) {
  if (value === null) return null;
  if (typeof value !== "string" || !/^\d{2,4}x\d{2,4}$/.test(value)) throw new Error("Invalid viewport dimensions.");
  const [width, height] = value.split("x").map(Number);
  if (width < 200 || height < 200 || width > 2560 || height > 2560) {
    throw new Error("Viewport dimensions must be between 200 and 2560 pixels.");
  }
  return { width, height };
}

async function applyBrowserViewport(page, dimensions, scale) {
  if (!dimensions && !connections.get(page)?.viewport) return;
  await withBrowserDebugger(page, send => dimensions
    ? send("Emulation.setDeviceMetricsOverride", {
        ...dimensions, deviceScaleFactor: 0, mobile: false, scale, dontSetVisibleSize: true,
      })
    : send("Emulation.clearDeviceMetricsOverride"), Boolean(dimensions));
}

module.exports = {
  applyBrowserViewport,
  holdAgentDebugger,
  releaseAgentDebugger,
  viewportDimensions,
  withBrowserDebugger,
};

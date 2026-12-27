// Read-only inspection commands: snapshot, read, locate, screenshot, console.

const { accessibilitySnapshot, operateOnReference } = require("../ax.cjs");
const { checkArgumentKeys, invalidArgument } = require("../http.cjs");
const { NOT_INTERACTABLE, STALE_REF, failure } = require("../errors.cjs");
const { normalizeRef, pageOperation } = require("./dom.cjs");
const { resolveTargetTab } = require("./tabs.cjs");

function requireLoadedWebPage(host, page, expectUrl) {
  if (page.isDestroyed()) {
    throw failure("browser_no_tab", "The shared browser tab is closed.", ["Run tab list."]);
  }
  const url = page.getURL();
  if (!host.allowedPage(url)) {
    throw failure("browser_no_tab", "The shared tab is not showing a web page.", ["Ask the user to open a web page in the shared tab."]);
  }
  if (page.isLoadingMainFrame()) {
    throw failure("browser_page_loading", "The page is still loading.", ["Retry once loading finishes."]);
  }
  if (expectUrl && !url.includes(expectUrl)) {
    throw failure(
      "browser_url_mismatch",
      `The page is ${url}, which does not contain "${expectUrl}".`,
      ["Read the page again; it is not the page you expected."],
    );
  }
  return url;
}

async function runSnapshot(host, grants, sessions, request) {
  checkArgumentKeys("snapshot", request.args, ["interactive", "selector", "depth", "urls"]);
  const { interactive, selector, depth, urls } = request.args;
  if (interactive !== undefined && typeof interactive !== "boolean") {
    throw invalidArgument("snapshot: interactive must be true or false.");
  }
  if (selector !== undefined && (typeof selector !== "string" || !selector || selector.length > 1024)) {
    throw invalidArgument("snapshot: selector must be a non-empty CSS selector.");
  }
  if (depth !== undefined && (!Number.isInteger(depth) || depth < 1 || depth > 32)) {
    throw invalidArgument("snapshot: depth must be an integer from 1 to 32.");
  }
  if (urls !== undefined && typeof urls !== "boolean") {
    throw invalidArgument("snapshot: urls must be true or false.");
  }
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runRead(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    sessions.assertNoDialog(session);
    const url = requireLoadedWebPage(host, page, request.expectUrl);
    const revision = session.revision;
    const send = await sessions.ensureDebugger(session, page);
    checkAccess();
    const snap = await accessibilitySnapshot(
      send,
      () => sessions.nextRef(session),
      { selector: selector ?? null, depth: depth ?? null, urls: Boolean(urls) },
    );
    checkAccess();
    const isCurrent = session.revision === revision && !page.isDestroyed() && page.getURL() === url;
    if (!isCurrent) {
      throw failure("browser_page_loading", "The page changed while it was being read.", ["Retry."]);
    }
    sessions.setAgentRefs(session, request.agent, revision, snap.references);
    const nodes = interactive
      ? snap.tree.filter(node => node.ref).map(({ parent, ...node }) => node)
      : snap.tree;
    return {
      result: {
        url,
        title: page.getTitle(),
        nodes,
        truncated: snap.truncated,
        page: tabId,
        revision,
        framesIncluded: false,
      },
      effects: {},
    };
  });
}

async function runRead(host, grants, sessions, request) {
  checkArgumentKeys("read", request.args, ["includeElements"]);
  const includeElements = request.args.includeElements ?? false;
  if (typeof includeElements !== "boolean") {
    throw invalidArgument("read: includeElements must be true or false.");
  }
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runRead(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    sessions.assertNoDialog(session);
    const url = requireLoadedWebPage(host, page, request.expectUrl);
    const revision = session.revision;
    const data = await page.executeJavaScriptInIsolatedWorld(1001, [{
      code: `(${pageOperation})(${JSON.stringify({ action: "read", includeElements })})`,
    }], false);
    checkAccess();
    const isCurrent = session.revision === revision && !page.isDestroyed() && page.getURL() === url;
    if (!isCurrent) {
      throw failure("browser_page_loading", "The page changed while it was being read.", ["Retry."]);
    }
    const result = {
      url,
      title: page.getTitle(),
      text: data.text,
      page: tabId,
      revision,
      framesIncluded: false,
    };
    if (includeElements) result.elements = data.elements;
    return { result, effects: {} };
  });
}

async function runLocate(host, grants, sessions, request) {
  checkArgumentKeys("locate", request.args, ["ref"]);
  const ref = normalizeRef(request.args.ref);
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runRead(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    sessions.assertNoDialog(session);
    const url = requireLoadedWebPage(host, page, request.expectUrl);
    const revision = session.revision;
    const entry = sessions.getAgentRef(session, request.agent, ref);
    if (!entry) throw STALE_REF(ref);
    const send = await sessions.ensureDebugger(session, page);
    checkAccess();
    const isCurrent = () => session.revision === revision && !page.isDestroyed() && !page.isLoadingMainFrame() && page.getURL() === url;
    let located;
    try {
      located = await operateOnReference(send, entry.backendNodeId, { action: "locate", ref }, pageOperation, isCurrent);
    } catch (error) {
      if (typeof error.message === "string" && error.message.includes("NOT_INTERACTABLE:")) {
        throw NOT_INTERACTABLE(error.message.replace(/^.*NOT_INTERACTABLE:\s*/, ""));
      }
      throw error;
    }
    checkAccess();
    if (located === null || !isCurrent()) throw STALE_REF(ref);
    return { result: located, effects: {} };
  });
}

async function runScreenshot(host, grants, sessions, request) {
  checkArgumentKeys("screenshot", request.args, []);
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runRead(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    sessions.assertNoDialog(session);
    const url = requireLoadedWebPage(host, page, request.expectUrl);

    let dataBase64 = "";
    try {
      const send = await sessions.ensureDebugger(session, page);
      checkAccess();
      const captured = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
      if (typeof captured?.data === "string" && captured.data.length > 0) {
        dataBase64 = captured.data;
      }
    } catch {
      // Fall back to Electron's capturePage below.
    }
    if (!dataBase64 && typeof page.capturePage === "function") {
      const image = await page.capturePage();
      if (image && !image.isEmpty()) {
        dataBase64 = Buffer.from(image.toPNG()).toString("base64");
      }
    }
    checkAccess();
    if (!dataBase64) {
      throw failure("browser_page_loading", "Could not capture a screenshot of this tab.", ["Ensure the page has finished rendering and retry."]);
    }
    const bytes = Buffer.from(dataBase64, "base64").length;
    return {
      result: {
        page: tabId,
        url,
        title: page.getTitle(),
        mimeType: "image/png",
        bytes,
        dataBase64,
      },
      effects: {},
    };
  });
}

async function runConsole(host, grants, sessions, request) {
  checkArgumentKeys("console", request.args, ["limit"]);
  const limit = request.args.limit === undefined ? 20 : request.args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw invalidArgument("console: limit must be an integer from 1 to 100.");
  }
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runRead(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    await sessions.ensureDebugger(session, page);
    checkAccess();
    const entries = session.consoleRing.slice(-limit).map(({ level, text, timestamp }) => ({
      level,
      text,
      timestamp,
    }));
    return { result: { page: tabId, entries }, effects: {} };
  });
}

module.exports = {
  requireLoadedWebPage,
  runConsole,
  runLocate,
  runRead,
  runScreenshot,
  runSnapshot,
};

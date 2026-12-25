// Read-only inspection commands: snapshot, read, locate.

const { accessibilitySnapshot, operateOnReference, withPageDebugger } = require("../ax.cjs");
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
  checkArgumentKeys("snapshot", request.args, ["interactive"]);
  const { interactive } = request.args;
  if (interactive !== undefined && typeof interactive !== "boolean") {
    throw invalidArgument("snapshot: interactive must be true or false.");
  }
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runRead(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    const url = requireLoadedWebPage(host, page, request.expectUrl);
    const revision = session.revision;
    const snap = await withPageDebugger(page, send => accessibilitySnapshot(send, () => sessions.nextRef(session)));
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
    const url = requireLoadedWebPage(host, page, request.expectUrl);
    const revision = session.revision;
    const entry = sessions.getAgentRef(session, request.agent, ref);
    if (!entry) throw STALE_REF(ref);
    const isCurrent = () => session.revision === revision && !page.isDestroyed() && !page.isLoadingMainFrame() && page.getURL() === url;
    let located;
    try {
      located = await withPageDebugger(page, send =>
        operateOnReference(send, entry.backendNodeId, { action: "locate", ref }, pageOperation, isCurrent));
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

module.exports = { requireLoadedWebPage, runLocate, runRead, runSnapshot };

// Navigation commands: goto, back, forward, reload.

const { checkArgumentKeys, invalidArgument } = require("../http.cjs");
const { failure } = require("../errors.cjs");
const { captureBefore, collectEffects } = require("../effects.cjs");
const { resolveTargetTab } = require("./tabs.cjs");

function checkExpectUrl(page, expectUrl) {
  if (!expectUrl) return;
  const current = page.getURL();
  if (!current.includes(expectUrl)) {
    throw failure(
      "browser_url_mismatch",
      `The page is ${current}, which does not contain "${expectUrl}".`,
      ["Read the page again; it is not the page you expected."],
    );
  }
}

function pageSummary(host, tabId, page, extra = {}) {
  const raw = page && !page.isDestroyed() ? page.getURL() : "";
  return {
    page: tabId,
    url: host.allowedPage(raw) ? raw : "",
    title: page && !page.isDestroyed() ? page.getTitle() : "",
    ...extra,
  };
}

async function runNavigation(host, grants, sessions, request) {
  const { command } = request;
  if (command === "goto") {
    checkArgumentKeys("goto", request.args, ["url"]);
    if (typeof request.args.url !== "string" || !host.allowedPage(request.args.url)) {
      throw invalidArgument("goto: url must be an allowed http or https URL.");
    }
  } else {
    checkArgumentKeys(command, request.args, []);
  }

  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runWrite(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    sessions.assertNoDialog(session);
    if (page.isDestroyed()) {
      throw failure("browser_no_tab", "The shared browser tab is closed.", ["Run tab list."]);
    }
    checkExpectUrl(page, request.expectUrl);
    const before = await captureBefore(page, session, host.allowedPage);
    checkAccess();

    if (command === "goto") {
      if (typeof host.navigate === "function") {
        await host.navigate(tabId, request.args.url);
      } else {
        await page.loadURL(request.args.url);
      }
      checkAccess();
      const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
      checkAccess();
      return { result: pageSummary(host, tabId, page, { navigated: true }), effects };
    }

    if (command === "back") {
      const canGoBack = Boolean(page.navigationHistory?.canGoBack?.());
      if (!canGoBack) {
        return {
          result: pageSummary(host, tabId, page, { navigated: false }),
          effects: { page: "unchanged" },
        };
      }
      page.navigationHistory.goBack();
      const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
      checkAccess();
      return { result: pageSummary(host, tabId, page, { navigated: true }), effects };
    }

    if (command === "forward") {
      const canGoForward = Boolean(page.navigationHistory?.canGoForward?.());
      if (!canGoForward) {
        return {
          result: pageSummary(host, tabId, page, { navigated: false }),
          effects: { page: "unchanged" },
        };
      }
      page.navigationHistory.goForward();
      const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
      checkAccess();
      return { result: pageSummary(host, tabId, page, { navigated: true }), effects };
    }

    // reload
    if (!host.allowedPage(page.getURL())) {
      throw failure("browser_no_tab", "The shared tab is not showing a web page.", ["Ask the user to open a web page in the shared tab."]);
    }
    page.reload();
    const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
    checkAccess();
    return { result: pageSummary(host, tabId, page, { navigated: true }), effects };
  });
}

module.exports = { runNavigation };

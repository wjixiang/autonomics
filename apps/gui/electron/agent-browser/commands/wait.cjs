// `wait` command: wait for text, URL fragment, CSS selector, or load state.

const { checkArgumentKeys, invalidArgument } = require("../http.cjs");
const { failure } = require("../errors.cjs");
const { resolveTargetTab } = require("./tabs.cjs");

const POLL_INTERVAL_MS = 100;
const IDLE_QUIET_MS = 300;

function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function runWait(host, grants, sessions, request) {
  checkArgumentKeys("wait", request.args, ["text", "url", "selector", "load"]);
  const { text, url, selector, load } = request.args;
  if (text !== undefined && (typeof text !== "string" || !text || text.length > 1024)) {
    throw invalidArgument("wait: text must be a non-empty string.");
  }
  if (url !== undefined && (typeof url !== "string" || !url || url.length > 2048)) {
    throw invalidArgument("wait: url must be a non-empty URL fragment.");
  }
  if (selector !== undefined && (typeof selector !== "string" || !selector || selector.length > 1024)) {
    throw invalidArgument("wait: selector must be a non-empty CSS selector.");
  }
  if (load !== undefined && load !== "load" && load !== "idle") {
    throw invalidArgument('wait: load must be "load" or "idle".');
  }
  if (text === undefined && url === undefined && selector === undefined && load === undefined) {
    throw invalidArgument("wait: pass at least one of text, url, selector, or load.");
  }

  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runRead(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    const deadline = Date.now() + request.timeoutMs;
    let idleSince = null;
    let lastNavSeq = session.navigationSequence;

    while (true) {
      checkAccess();
      sessions.assertNoDialog(session);
      if (page.isDestroyed()) {
        throw failure("browser_no_tab", "The shared browser tab was closed while waiting.", ["Run tab list."]);
      }

      const currentUrl = page.getURL();
      const allowedUrl = host.allowedPage(currentUrl) ? currentUrl : "";
      const loading = page.isLoadingMainFrame();

      let satisfied = true;
      if (load === "load") {
        if (loading) satisfied = false;
      } else if (load === "idle") {
        if (loading || session.navigationSequence !== lastNavSeq) {
          lastNavSeq = session.navigationSequence;
          idleSince = null;
          satisfied = false;
        } else {
          if (idleSince === null) idleSince = Date.now();
          if (Date.now() - idleSince < IDLE_QUIET_MS) satisfied = false;
        }
      }

      if (satisfied && url !== undefined) {
        if (!allowedUrl || !allowedUrl.includes(url)) satisfied = false;
      }

      if (satisfied && (text !== undefined || selector !== undefined)) {
        if (loading || !allowedUrl) {
          satisfied = false;
        } else {
          const check = await page.executeJavaScriptInIsolatedWorld(1001, [{
            code: `((wantedText, wantedSelector) => {
              const hasText = wantedText == null || Boolean(document.body?.innerText?.includes(wantedText));
              const hasSelector = wantedSelector == null || Boolean(document.querySelector(wantedSelector));
              return hasText && hasSelector;
            })(${JSON.stringify(text ?? null)}, ${JSON.stringify(selector ?? null)})`,
          }], false).catch(() => false);
          if (!check) satisfied = false;
        }
      }

      if (satisfied) {
        return {
          result: {
            page: tabId,
            url: allowedUrl,
            title: page.getTitle(),
            matched: true,
          },
          effects: {},
        };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw failure(
          "browser_page_loading",
          `Timed out after ${request.timeoutMs}ms waiting for condition.`,
          ["Increase --timeout or inspect the page with snapshot."],
        );
      }
      await sleep(Math.min(POLL_INTERVAL_MS, remaining));
    }
  });
}

module.exports = { runWait };

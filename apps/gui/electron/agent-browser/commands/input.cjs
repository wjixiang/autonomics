// Page interaction commands (M1 DOM path): click, fill, scroll.

const { operateOnReference, withPageDebugger } = require("../ax.cjs");
const { checkArgumentKeys, invalidArgument } = require("../http.cjs");
const { NOT_INTERACTABLE, STALE_REF } = require("../errors.cjs");
const { captureBefore, collectEffects } = require("../effects.cjs");
const { normalizeRef, pageOperation } = require("./dom.cjs");
const { resolveTargetTab } = require("./tabs.cjs");
const { requireLoadedWebPage } = require("./snapshot.cjs");

const MAX_FILL_LENGTH = 32768;
const MAX_SELECTOR_LENGTH = 1024;
const MAX_SCROLL_PIXELS = 4000;
const DEFAULT_SCROLL_PIXELS = 400;

function parseTarget(command, args) {
  const hasRef = args.ref !== undefined && args.ref !== null;
  const hasSelector = args.selector !== undefined && args.selector !== null;
  if (hasRef === hasSelector) {
    throw invalidArgument(`${command}: pass exactly one of ref or selector.`);
  }
  if (hasRef) return { ref: normalizeRef(args.ref), selector: null };
  if (typeof args.selector !== "string" || !args.selector || args.selector.length > MAX_SELECTOR_LENGTH) {
    throw invalidArgument(`${command}: selector must be a non-empty CSS selector.`);
  }
  return { ref: null, selector: args.selector };
}

function mapDomError(error) {
  const message = typeof error?.message === "string" ? error.message : "Element action failed.";
  if (message.includes("NOT_INTERACTABLE:")) {
    return NOT_INTERACTABLE(message.replace(/^.*NOT_INTERACTABLE:\s*/, ""));
  }
  return error;
}

async function runClick(host, grants, sessions, request) {
  checkArgumentKeys("click", request.args, ["ref", "selector"]);
  const target = parseTarget("click", request.args);
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);

  return sessions.runWrite(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    const url = requireLoadedWebPage(host, page, request.expectUrl);
    const revision = session.revision;
    const refEntry = target.ref ? sessions.getAgentRef(session, request.agent, target.ref) : null;
    if (target.ref && !refEntry) throw STALE_REF(target.ref);

    const before = await captureBefore(page, session, host.allowedPage);
    checkAccess();

    const isCurrent = () => session.revision === revision && !page.isDestroyed() && page.getURL() === url;
    const input = { action: "click", ref: target.ref, selector: target.selector };
    try {
      if (refEntry) {
        const result = await withPageDebugger(page, send =>
          operateOnReference(send, refEntry.backendNodeId, input, pageOperation, isCurrent));
        if (result === null) throw STALE_REF(target.ref);
      } else {
        await page.executeJavaScriptInIsolatedWorld(1001, [{
          code: `(${pageOperation})(${JSON.stringify(input)})`,
        }], true);
      }
    } catch (error) {
      if (error.code) throw error;
      throw mapDomError(error);
    }

    checkAccess();
    const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
    checkAccess();
    return {
      result: { page: tabId, clicked: target.ref ?? target.selector },
      effects,
    };
  });
}

async function runFill(host, grants, sessions, request) {
  checkArgumentKeys("fill", request.args, ["ref", "selector", "value"]);
  const target = parseTarget("fill", request.args);
  if (typeof request.args.value !== "string" || request.args.value.length > MAX_FILL_LENGTH) {
    throw invalidArgument(`fill: value must be a string up to ${MAX_FILL_LENGTH} characters.`);
  }
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);

  return sessions.runWrite(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    const url = requireLoadedWebPage(host, page, request.expectUrl);
    const revision = session.revision;
    const refEntry = target.ref ? sessions.getAgentRef(session, request.agent, target.ref) : null;
    if (target.ref && !refEntry) throw STALE_REF(target.ref);

    const before = await captureBefore(page, session, host.allowedPage);
    checkAccess();

    const isCurrent = () => session.revision === revision && !page.isDestroyed() && page.getURL() === url;
    const input = { action: "type", ref: target.ref, selector: target.selector, text: request.args.value };
    try {
      if (refEntry) {
        const result = await withPageDebugger(page, send =>
          operateOnReference(send, refEntry.backendNodeId, input, pageOperation, isCurrent));
        if (result === null) throw STALE_REF(target.ref);
      } else {
        await page.executeJavaScriptInIsolatedWorld(1001, [{
          code: `(${pageOperation})(${JSON.stringify(input)})`,
        }], true);
      }
    } catch (error) {
      if (error.code) throw error;
      throw mapDomError(error);
    }

    checkAccess();
    const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
    checkAccess();
    return {
      result: { page: tabId, filled: target.ref ?? target.selector },
      effects,
    };
  });
}

async function runScroll(host, grants, sessions, request) {
  checkArgumentKeys("scroll", request.args, ["direction", "amount", "delta"]);
  const { direction, amount, delta: rawDelta } = request.args;
  let delta;
  if (rawDelta !== undefined) {
    if (direction !== undefined || amount !== undefined) {
      throw invalidArgument("scroll: pass either delta or direction/amount, not both.");
    }
    if (!Number.isInteger(rawDelta) || Math.abs(rawDelta) > MAX_SCROLL_PIXELS) {
      throw invalidArgument(`scroll: delta must be an integer from -${MAX_SCROLL_PIXELS} to ${MAX_SCROLL_PIXELS}.`);
    }
    delta = rawDelta;
  } else {
    if (direction !== "up" && direction !== "down") {
      throw invalidArgument('scroll: direction must be "up" or "down".');
    }
    const pixels = amount === undefined ? DEFAULT_SCROLL_PIXELS : amount;
    if (!Number.isInteger(pixels) || pixels < 1 || pixels > MAX_SCROLL_PIXELS) {
      throw invalidArgument(`scroll: amount must be an integer from 1 to ${MAX_SCROLL_PIXELS}.`);
    }
    delta = direction === "up" ? -pixels : pixels;
  }

  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runWrite(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    requireLoadedWebPage(host, page, request.expectUrl);
    const before = await captureBefore(page, session, host.allowedPage);
    checkAccess();
    await page.executeJavaScriptInIsolatedWorld(1001, [{
      code: `(${pageOperation})(${JSON.stringify({ action: "scroll", delta })})`,
    }], true);
    checkAccess();
    const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
    checkAccess();
    return { result: { page: tabId, scrolled: delta }, effects };
  });
}

module.exports = { runClick, runFill, runScroll };

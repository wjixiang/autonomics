// Page interaction commands (M2 CDP trusted input):
// click, dblclick, fill, type, press, select, check, uncheck, hover, focus,
// scroll, scrollintoview.

const { checkArgumentKeys, invalidArgument } = require("../http.cjs");
const { STALE_REF, USER_BUSY } = require("../errors.cjs");
const { captureBefore, collectEffects } = require("../effects.cjs");
const {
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
} = require("../cdp-input.cjs");
const { normalizeRef } = require("./dom.cjs");
const { resolveTargetTab } = require("./tabs.cjs");
const { requireLoadedWebPage } = require("./snapshot.cjs");

const MAX_TEXT_LENGTH = 32768;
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

function checkUserNotTyping(host, tabId) {
  if (host.isUserTyping?.(tabId)) throw USER_BUSY();
}

async function withAgentKeyboard(host, tabId, fn) {
  host.markAgentInput?.(tabId, true);
  try {
    return await fn();
  } finally {
    host.markAgentInput?.(tabId, false);
  }
}

async function runTargetAction(host, grants, sessions, request, { keyboard = false, execute }) {
  const target = parseTarget(request.command, request.args);
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);

  return sessions.runWrite(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    sessions.assertNoDialog(session);
    if (keyboard) checkUserNotTyping(host, tabId);
    requireLoadedWebPage(host, page, request.expectUrl);

    const refEntry = target.ref ? sessions.getAgentRef(session, request.agent, target.ref) : null;
    if (target.ref && !refEntry) throw STALE_REF(target.ref);

    const send = await sessions.ensureDebugger(session, page);
    checkAccess();
    const before = await captureBefore(page, session, host.allowedPage);
    checkAccess();

    const targetSpec = { ref: target.ref, refEntry, selector: target.selector };
    const result = keyboard
      ? await withAgentKeyboard(host, tabId, () => execute({ send, session, tabId, page, target, targetSpec }))
      : await execute({ send, session, tabId, page, target, targetSpec });

    checkAccess();
    const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
    checkAccess();
    return { result: { page: tabId, ...result }, effects };
  });
}

async function runClick(host, grants, sessions, request, { doubleClick = false } = {}) {
  checkArgumentKeys(request.command, request.args, ["ref", "selector"]);
  return runTargetAction(host, grants, sessions, request, {
    execute: async ({ send, session, target, targetSpec }) => {
      await cdpClick(send, sessions, session, targetSpec, { doubleClick });
      return doubleClick
        ? { dblclicked: target.ref ?? target.selector }
        : { clicked: target.ref ?? target.selector };
    },
  });
}

async function runFill(host, grants, sessions, request) {
  checkArgumentKeys("fill", request.args, ["ref", "selector", "value"]);
  if (typeof request.args.value !== "string" || request.args.value.length > MAX_TEXT_LENGTH) {
    throw invalidArgument(`fill: value must be a string up to ${MAX_TEXT_LENGTH} characters.`);
  }
  return runTargetAction(host, grants, sessions, request, {
    keyboard: true,
    execute: async ({ send, session, target, targetSpec }) => {
      await cdpFill(send, sessions, session, targetSpec, request.args.value);
      return { filled: target.ref ?? target.selector };
    },
  });
}

async function runType(host, grants, sessions, request) {
  checkArgumentKeys("type", request.args, ["input"]);
  const text = request.args.input;
  if (typeof text !== "string" || !text || text.length > MAX_TEXT_LENGTH) {
    throw invalidArgument(`type: input must be a non-empty string up to ${MAX_TEXT_LENGTH} characters.`);
  }
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runWrite(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    sessions.assertNoDialog(session);
    checkUserNotTyping(host, tabId);
    requireLoadedWebPage(host, page, request.expectUrl);

    const send = await sessions.ensureDebugger(session, page);
    checkAccess();
    const before = await captureBefore(page, session, host.allowedPage);
    checkAccess();

    await withAgentKeyboard(host, tabId, () => cdpType(send, sessions, session, text));
    checkAccess();
    const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
    checkAccess();
    return { result: { page: tabId, typedLength: text.length }, effects };
  });
}

async function runPress(host, grants, sessions, request) {
  checkArgumentKeys("press", request.args, ["key"]);
  parseKeySpec(request.args.key);
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runWrite(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    sessions.assertNoDialog(session);
    checkUserNotTyping(host, tabId);
    requireLoadedWebPage(host, page, request.expectUrl);

    const send = await sessions.ensureDebugger(session, page);
    checkAccess();
    const before = await captureBefore(page, session, host.allowedPage);
    checkAccess();

    await withAgentKeyboard(host, tabId, () => cdpPress(send, sessions, session, request.args.key));
    checkAccess();
    const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
    checkAccess();
    return { result: { page: tabId, pressed: request.args.key }, effects };
  });
}

async function runSelect(host, grants, sessions, request) {
  checkArgumentKeys("select", request.args, ["ref", "selector", "value"]);
  if (typeof request.args.value !== "string" || request.args.value.length > MAX_TEXT_LENGTH) {
    throw invalidArgument("select: value must be a string.");
  }
  return runTargetAction(host, grants, sessions, request, {
    execute: async ({ send, target, targetSpec }) => {
      await cdpSelect(send, targetSpec, request.args.value);
      return { selected: target.ref ?? target.selector, value: request.args.value };
    },
  });
}

async function runCheck(host, grants, sessions, request, desired) {
  checkArgumentKeys(request.command, request.args, ["ref", "selector"]);
  return runTargetAction(host, grants, sessions, request, {
    execute: async ({ send, session, target, targetSpec }) => {
      const outcome = await cdpSetChecked(send, sessions, session, targetSpec, desired);
      return { target: target.ref ?? target.selector, ...outcome };
    },
  });
}

async function runHover(host, grants, sessions, request) {
  checkArgumentKeys("hover", request.args, ["ref", "selector"]);
  return runTargetAction(host, grants, sessions, request, {
    execute: async ({ send, target, targetSpec }) => {
      await cdpHover(send, targetSpec);
      return { hovered: target.ref ?? target.selector };
    },
  });
}

async function runFocus(host, grants, sessions, request) {
  checkArgumentKeys("focus", request.args, ["ref", "selector"]);
  return runTargetAction(host, grants, sessions, request, {
    keyboard: true,
    execute: async ({ send, target, targetSpec }) => {
      await cdpFocus(send, targetSpec);
      return { focused: target.ref ?? target.selector };
    },
  });
}

async function runScrollIntoView(host, grants, sessions, request) {
  checkArgumentKeys("scrollintoview", request.args, ["ref", "selector"]);
  return runTargetAction(host, grants, sessions, request, {
    execute: async ({ send, target, targetSpec }) => {
      await cdpScrollIntoView(send, targetSpec);
      return { scrolledIntoView: target.ref ?? target.selector };
    },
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
    sessions.assertNoDialog(session);
    requireLoadedWebPage(host, page, request.expectUrl);
    const send = await sessions.ensureDebugger(session, page);
    checkAccess();
    const before = await captureBefore(page, session, host.allowedPage);
    checkAccess();
    await cdpScroll(send, page, delta);
    checkAccess();
    const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
    checkAccess();
    return { result: { page: tabId, scrolled: delta }, effects };
  });
}

module.exports = {
  runCheck,
  runClick,
  runFill,
  runFocus,
  runHover,
  runPress,
  runScroll,
  runScrollIntoView,
  runSelect,
  runType,
};

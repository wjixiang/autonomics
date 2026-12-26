// Action effect capture: before/after state, brief settle wait, and summary.
//
// Collects url, title, newTabs, downloadsBlocked, consoleErrors (up to 5),
// dialog (when a JS alert/confirm/prompt blocked the page), and whether the
// page's interactive surface changed (`page: "changed" | "unchanged"`).

const MAX_SETTLE_MS = 1500;
const QUIET_AFTER_LOAD_MS = 150;
const INITIAL_OBSERVE_MS = 40;
const MAX_EFFECT_CONSOLE_ERRORS = 5;

function pageFingerprintScript() {
  const nodes = document.querySelectorAll("a[href], button, input, textarea, select, [role=button], [role=link], [role=tab]");
  const parts = [location.href, document.title, String(document.body?.innerText?.length ?? 0)];
  let count = 0;
  for (const el of nodes) {
    if (count >= 120) break;
    if (!el.getClientRects || !el.getClientRects().length) continue;
    const tag = el.tagName;
    const isPassword = tag === "INPUT" && el.type === "password";
    const label = (el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || "").slice(0, 60);
    const state = [
      tag,
      el.disabled ? "1" : "0",
      el.checked ? "1" : "0",
      isPassword ? String(el.value?.length ?? 0) : (typeof el.value === "string" ? el.value.slice(0, 60) : ""),
      label,
    ].join("\x1f");
    parts.push(state);
    count++;
  }
  const raw = parts.join("\x1e");
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${count}:${hash >>> 0}`;
}

async function computeFingerprint(page) {
  if (!page || page.isDestroyed()) return null;
  try {
    return await page.executeJavaScriptInIsolatedWorld(1001, [{
      code: `(${pageFingerprintScript})()`,
    }], false);
  } catch {
    return null;
  }
}

function safeUrl(page, allowedPage) {
  if (!page || page.isDestroyed()) return "";
  const url = page.getURL();
  return allowedPage(url) ? url : "";
}

function safeTitle(page) {
  if (!page || page.isDestroyed()) return "";
  return page.getTitle();
}

async function captureBefore(page, session, allowedPage) {
  return {
    url: safeUrl(page, allowedPage),
    title: safeTitle(page),
    fingerprint: session.dialog ? null : await computeFingerprint(page),
    navigationSequence: session.navigationSequence,
    newTabCursor: session.pendingNewTabs.length,
    downloadCursor: session.blockedDownloads.length,
    consoleSeq: session.consoleSeq,
  };
}

function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function waitForSettle(page, session, beforeNavSeq, maxWaitMs = MAX_SETTLE_MS) {
  if (!page || page.isDestroyed() || session.dialog) return;
  const deadline = Date.now() + Math.max(0, Math.min(MAX_SETTLE_MS, maxWaitMs));

  const navChanged = () => session.navigationSequence !== beforeNavSeq || page.isLoadingMainFrame();
  if (!navChanged()) {
    await sleep(Math.min(INITIAL_OBSERVE_MS, Math.max(0, deadline - Date.now())));
  }
  if (page.isDestroyed() || session.dialog || !navChanged()) return;

  await new Promise(resolve => {
    let settled = false;
    let quietTimer = null;
    let hardTimer = null;

    function finish() {
      if (settled) return;
      settled = true;
      if (quietTimer) clearTimeout(quietTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (!page.isDestroyed()) {
        page.off("did-stop-loading", onStop);
        page.off("did-start-navigation", onNav);
        page.off("destroyed", finish);
      }
      resolve();
    }

    function scheduleQuiet() {
      if (quietTimer) clearTimeout(quietTimer);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return finish();
      quietTimer = setTimeout(() => {
        if (page.isDestroyed() || session.dialog || !page.isLoadingMainFrame()) finish();
      }, Math.min(QUIET_AFTER_LOAD_MS, remaining));
      quietTimer.unref?.();
    }

    function onStop() {
      if (!page.isDestroyed() && !page.isLoadingMainFrame()) scheduleQuiet();
    }

    function onNav({ isMainFrame, isSameDocument }) {
      if (isMainFrame && !isSameDocument && quietTimer) {
        clearTimeout(quietTimer);
        quietTimer = null;
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) return finish();
    hardTimer = setTimeout(finish, remaining);
    hardTimer.unref?.();

    page.on("did-stop-loading", onStop);
    page.on("did-start-navigation", onNav);
    page.once("destroyed", finish);
    if (!page.isLoadingMainFrame()) scheduleQuiet();
  });
}

async function collectEffects(page, session, before, allowedPage, maxWaitMs = MAX_SETTLE_MS) {
  await waitForSettle(page, session, before.navigationSequence, maxWaitMs);
  const effects = {};

  const opened = session.pendingNewTabs.slice(before.newTabCursor);
  if (opened.length > 0) {
    effects.newTabs = opened;
    session.pendingNewTabs.splice(0, session.pendingNewTabs.length);
  }

  const blocked = session.blockedDownloads.slice(before.downloadCursor);
  if (blocked.length > 0) {
    effects.downloadsBlocked = blocked;
    session.blockedDownloads.splice(0, session.blockedDownloads.length);
  }

  const consoleErrors = session.consoleRing
    .filter(entry => entry.seq > before.consoleSeq && entry.level === "error")
    .slice(0, MAX_EFFECT_CONSOLE_ERRORS)
    .map(entry => entry.text.slice(0, 240));
  if (consoleErrors.length > 0) {
    effects.consoleErrors = consoleErrors;
  }

  // If a JS dialog is open, the renderer main thread is blocked on the modal;
  // skip isolated-world JS evaluation and report the dialog immediately.
  if (session.dialog) {
    effects.dialog = { ...session.dialog };
    effects.page = "changed";
    return effects;
  }

  const afterUrl = safeUrl(page, allowedPage);
  const afterTitle = safeTitle(page);
  if (afterUrl && afterUrl !== before.url) effects.url = afterUrl;
  if (afterTitle !== before.title && (afterTitle || before.title)) effects.title = afterTitle;

  const afterFingerprint = await computeFingerprint(page);
  const changed = Boolean(
    effects.url
    || effects.title
    || effects.newTabs
    || effects.downloadsBlocked
    || (before.fingerprint !== null && afterFingerprint !== null && afterFingerprint !== before.fingerprint),
  );
  effects.page = changed ? "changed" : "unchanged";
  return effects;
}

module.exports = {
  MAX_SETTLE_MS,
  captureBefore,
  collectEffects,
  computeFingerprint,
  waitForSettle,
};

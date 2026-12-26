// `dialog` command: accept or dismiss an open JavaScript alert/confirm/prompt.

const { checkArgumentKeys, invalidArgument } = require("../http.cjs");
const { captureBefore, collectEffects } = require("../effects.cjs");
const { resolveTargetTab } = require("./tabs.cjs");

async function runDialog(host, grants, sessions, request) {
  const accept = request.command === "dialog accept";
  checkArgumentKeys(request.command, request.args, accept ? ["text"] : []);
  if (accept && request.args.text !== undefined && typeof request.args.text !== "string") {
    throw invalidArgument("dialog accept: text must be a string.");
  }

  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return sessions.runWrite(tabId, page, request.agent, request.timeoutMs, async ({ session, checkAccess }) => {
    checkAccess();
    if (!session.dialog) {
      throw invalidArgument("No JavaScript dialog is currently open on this tab.");
    }
    const previous = { ...session.dialog };
    const send = await sessions.ensureDebugger(session, page);
    checkAccess();
    const before = await captureBefore(page, session, host.allowedPage);
    await send("Page.handleJavaScriptDialog", {
      accept,
      ...(accept && request.args.text !== undefined ? { promptText: request.args.text } : {}),
    });
    session.dialog = null;
    checkAccess();
    const effects = await collectEffects(page, session, before, host.allowedPage, request.timeoutMs);
    checkAccess();
    return {
      result: {
        page: tabId,
        action: accept ? "accept" : "dismiss",
        dialog: previous,
      },
      effects,
    };
  });
}

module.exports = { runDialog };

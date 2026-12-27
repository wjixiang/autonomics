// Typed command errors returned inside `/v1/command` failure envelopes.

function failure(code, message, nextSteps = []) {
  return Object.assign(new Error(message), { code, nextSteps });
}

const NOT_SHARED = () => failure(
  "browser_not_shared",
  "No browser tab is shared with this agent.",
  ["Ask the user to share a browser tab with this agent from the workbench."],
);

const SHARE_REVOKED = () => failure(
  "browser_share_revoked",
  "Browser tab access was revoked while the command was running.",
  ["Stop browser actions and inform the user."],
);

const STALE_REF = (ref) => failure(
  "browser_stale_ref",
  ref
    ? `Element reference "${ref}" has expired or no longer matches the page.`
    : "Element reference has expired or no longer matches the page.",
  ["Run snapshot to get fresh element references."],
);

const NOT_INTERACTABLE = (reason) => failure(
  "browser_element_not_interactable",
  reason || "Target element is not visible or cannot be interacted with.",
  ["Run snapshot to choose a visible, enabled element."],
);

const DIALOG_OPEN = (dialog) => failure(
  "browser_dialog_open",
  dialog?.message
    ? `A JavaScript ${dialog.type || "dialog"} is open: ${dialog.message}`
    : "A JavaScript dialog is blocking this page.",
  ["Run dialog accept or dialog dismiss before continuing."],
);

const USER_BUSY = () => failure(
  "browser_user_busy",
  "The user is currently typing in this browser tab.",
  ["Wait briefly and retry, or work in another shared tab."],
);

module.exports = {
  DIALOG_OPEN,
  NOT_INTERACTABLE,
  NOT_SHARED,
  SHARE_REVOKED,
  STALE_REF,
  USER_BUSY,
  failure,
};

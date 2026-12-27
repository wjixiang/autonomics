// Tab listing, resolution, creation, switching and closing commands.

const { checkArgumentKeys, invalidArgument } = require("../http.cjs");
const { NOT_SHARED, failure } = require("../errors.cjs");

function tabInfo(host, grants, agent, tabId, page) {
  const url = page.getURL();
  return {
    page: tabId,
    url: host.allowedPage(url) ? url : "",
    title: page.getTitle(),
    loading: page.isLoadingMainFrame(),
    active: host.isActive ? Boolean(host.isActive(tabId)) : false,
    owned: grants.ownerOf(tabId) === agent,
  };
}

function liveGrantedTabs(host, grants, agent) {
  const result = [];
  for (const tabId of grants.tabsFor(agent)) {
    const page = host.getPage(tabId);
    if (page && !page.isDestroyed()) result.push({ tabId, page });
  }
  return result;
}

// Resolve the single target tab for a command.
// Priority: explicit `page` > the agent's sole live granted tab > error.
function resolveTargetTab(host, grants, agent, requestedPage) {
  if (!grants.hasAnyGrant(agent)) throw NOT_SHARED();
  if (requestedPage) {
    if (!grants.hasTab(agent, requestedPage)) {
      throw failure(
        "browser_tab_not_found",
        `Tab "${requestedPage}" is not shared with this agent.`,
        ["Run tab list."],
      );
    }
    const page = host.getPage(requestedPage);
    if (!page || page.isDestroyed()) {
      throw failure(
        "browser_no_tab",
        "The shared browser tab is closed.",
        ["Run tab list or ask the user to share a tab."],
      );
    }
    return { tabId: requestedPage, page };
  }
  const live = liveGrantedTabs(host, grants, agent);
  if (live.length === 0) {
    const nextSteps = grants.mayCreate(agent)
      ? ["Run tab create --url <url> or ask the user to share a tab."]
      : ["Ask the user to open a page and share it."];
    throw failure("browser_no_tab", "No live browser tab is shared with this agent.", nextSteps);
  }
  if (live.length > 1) {
    throw failure(
      "browser_target_ambiguous",
      `Multiple tabs (${live.length}) are shared with this agent. Pass --page <id>.`,
      ["Run tab list, then pass --page <id>."],
    );
  }
  return live[0];
}

function tabList(host, grants, request) {
  checkArgumentKeys("tab list", request.args, []);
  if (!grants.hasAnyGrant(request.agent)) throw NOT_SHARED();
  if (request.page) {
    const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
    return { result: { tabs: [tabInfo(host, grants, request.agent, tabId, page)] }, effects: {} };
  }
  const tabs = liveGrantedTabs(host, grants, request.agent)
    .map(({ tabId, page }) => tabInfo(host, grants, request.agent, tabId, page));
  return { result: { tabs }, effects: {} };
}

function tabCurrent(host, grants, request) {
  checkArgumentKeys("tab current", request.args, []);
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, request.page);
  return { result: { tabs: [tabInfo(host, grants, request.agent, tabId, page)] }, effects: {} };
}

async function tabCreate(host, grants, sessions, request) {
  checkArgumentKeys("tab create", request.args, ["url"]);
  if (!grants.mayCreate(request.agent)) {
    throw failure(
      "browser_not_shared",
      "This agent is not allowed to open new browser tabs.",
      ["Ask the user to allow this agent to open browser tabs."],
    );
  }
  const { url } = request.args;
  if (typeof url !== "string" || !host.allowedPage(url)) {
    throw invalidArgument("tab create: url must be an allowed http or https URL.");
  }
  if (typeof host.createTab !== "function") {
    throw failure("bridge_unavailable", "This desktop build cannot create browser tabs from the bridge.");
  }
  const tabId = await host.createTab({ url, ownerAgent: request.agent });
  grants.grantTab(request.agent, tabId, { owned: true });
  const page = host.getPage(tabId);
  if (page && !page.isDestroyed()) sessions.ensure(tabId, page);
  host.publish?.(tabId);
  const info = page && !page.isDestroyed()
    ? tabInfo(host, grants, request.agent, tabId, page)
    : { page: tabId, url, title: "", loading: false, active: true, owned: true };
  return {
    result: info,
    effects: { newTabs: [{ page: tabId, url: info.url || url }] },
  };
}

function tabSwitch(host, grants, request) {
  checkArgumentKeys("tab switch", request.args, ["page"]);
  const target = request.page ?? request.args.page ?? null;
  if (request.args.page !== undefined && (typeof request.args.page !== "string" || !request.args.page)) {
    throw invalidArgument("tab switch: page must be a tab id.");
  }
  const { tabId, page } = resolveTargetTab(host, grants, request.agent, target);
  host.activateTab?.(tabId);
  return { result: tabInfo(host, grants, request.agent, tabId, page), effects: {} };
}

async function tabClose(host, grants, sessions, request) {
  checkArgumentKeys("tab close", request.args, ["page"]);
  const target = request.page ?? request.args.page ?? null;
  if (request.args.page !== undefined && (typeof request.args.page !== "string" || !request.args.page)) {
    throw invalidArgument("tab close: page must be a tab id.");
  }
  const { tabId } = resolveTargetTab(host, grants, request.agent, target);
  if (grants.ownerOf(tabId) !== request.agent) {
    throw failure(
      "browser_not_shared",
      "This agent can only close browser tabs that it created.",
      ["Ask the user to close this tab if it is no longer needed."],
    );
  }
  grants.revokeTab(tabId);
  sessions.removeTab(tabId);
  if (typeof host.closeTab === "function") {
    await host.closeTab(tabId);
  }
  return { result: { closed: tabId }, effects: {} };
}

module.exports = {
  liveGrantedTabs,
  resolveTargetTab,
  tabClose,
  tabCreate,
  tabCurrent,
  tabInfo,
  tabList,
  tabSwitch,
};

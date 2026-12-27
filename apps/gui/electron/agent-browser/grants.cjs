// In-memory authorization table for the desktop browser bridge.
//
// Grants live only for the lifetime of the Electron process and are never
// persisted to disk. An agent can hold grants to multiple tabs, and a tab can
// be granted to multiple agents simultaneously.

const ACP_AGENT_RE = /^acp:[0-9a-f-]{36}$/;

function isValidAgent(agent) {
  return typeof agent === "string"
    && agent.length > 0
    && agent.length <= 512
    && (agent.startsWith("/") || ACP_AGENT_RE.test(agent));
}

function createGrantStore() {
  // Map<agentId, { tabs: Set<tabId>, mayCreate: boolean }>
  const grants = new Map();
  // Map<tabId, agentId> for tabs created by an agent (eligible for `tab close`).
  const ownedTabs = new Map();
  const revokeListeners = new Set();

  function entryFor(agent) {
    let entry = grants.get(agent);
    if (!entry) {
      entry = { tabs: new Set(), mayCreate: false };
      grants.set(agent, entry);
    }
    return entry;
  }

  function pruneIfEmpty(agent) {
    const entry = grants.get(agent);
    if (entry && entry.tabs.size === 0 && !entry.mayCreate) {
      grants.delete(agent);
    }
  }

  function emitRevoke(event) {
    for (const listener of revokeListeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("agent-browser revoke listener failed:", error);
      }
    }
  }

  function grantTab(agent, tabId, { owned = false } = {}) {
    if (!isValidAgent(agent)) throw new Error("Select an agent first.");
    if (typeof tabId !== "string" || !tabId) throw new Error("Select a browser tab first.");
    const entry = entryFor(agent);
    entry.tabs.add(tabId);
    if (owned) ownedTabs.set(tabId, agent);
  }

  function revokeTab(tabId, agent = null) {
    if (typeof tabId !== "string" || !tabId) return;
    if (agent !== null) {
      const entry = grants.get(agent);
      if (entry && entry.tabs.delete(tabId)) {
        if (ownedTabs.get(tabId) === agent) ownedTabs.delete(tabId);
        pruneIfEmpty(agent);
        emitRevoke({ agent, tabId });
      }
      return;
    }
    const revokedAgents = [];
    for (const [candidate, entry] of grants.entries()) {
      if (entry.tabs.delete(tabId)) {
        revokedAgents.push(candidate);
        pruneIfEmpty(candidate);
      }
    }
    ownedTabs.delete(tabId);
    if (revokedAgents.length > 0) {
      emitRevoke({ agent: null, tabId, agents: revokedAgents });
    }
  }

  function revokeAgent(agent) {
    const entry = grants.get(agent);
    if (!entry) return;
    const revokedTabs = [...entry.tabs];
    grants.delete(agent);
    for (const tabId of revokedTabs) {
      if (ownedTabs.get(tabId) === agent) ownedTabs.delete(tabId);
      emitRevoke({ agent, tabId });
    }
  }

  function revokeAll() {
    if (grants.size === 0 && ownedTabs.size === 0) return;
    grants.clear();
    ownedTabs.clear();
    emitRevoke({ agent: null, tabId: null, all: true });
  }

  function setMayCreate(agent, allowed) {
    if (!isValidAgent(agent)) throw new Error("Select an agent first.");
    if (typeof allowed !== "boolean") throw new Error("mayCreate must be a boolean.");
    if (allowed) {
      entryFor(agent).mayCreate = true;
    } else {
      const entry = grants.get(agent);
      if (entry) {
        entry.mayCreate = false;
        pruneIfEmpty(agent);
      }
    }
  }

  function hasTab(agent, tabId) {
    return grants.get(agent)?.tabs.has(tabId) ?? false;
  }

  function tabsFor(agent) {
    const entry = grants.get(agent);
    return entry ? [...entry.tabs] : [];
  }

  function agentsForTab(tabId) {
    const result = [];
    for (const [agent, entry] of grants.entries()) {
      if (entry.tabs.has(tabId)) result.push(agent);
    }
    return result;
  }

  function isTabShared(tabId) {
    for (const entry of grants.values()) {
      if (entry.tabs.has(tabId)) return true;
    }
    return false;
  }

  function sharedAgentFor(tabId) {
    for (const [agent, entry] of grants.entries()) {
      if (entry.tabs.has(tabId)) return agent;
    }
    return null;
  }

  function mayCreate(agent) {
    return grants.get(agent)?.mayCreate ?? false;
  }

  function hasAnyGrant(agent) {
    const entry = grants.get(agent);
    return Boolean(entry && (entry.tabs.size > 0 || entry.mayCreate));
  }

  function ownerOf(tabId) {
    return ownedTabs.get(tabId) ?? null;
  }

  function onRevoke(listener) {
    revokeListeners.add(listener);
    return () => revokeListeners.delete(listener);
  }

  return {
    agentsForTab,
    grantTab,
    hasAnyGrant,
    hasTab,
    isTabShared,
    isValidAgent,
    mayCreate,
    onRevoke,
    ownerOf,
    revokeAgent,
    revokeAll,
    revokeTab,
    setMayCreate,
    sharedAgentFor,
    tabsFor,
  };
}

module.exports = { createGrantStore, isValidAgent };

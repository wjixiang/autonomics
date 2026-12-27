/**
 * API client, data models, formatters, and owner-split math for the
 * Orca-ported Resource Monitor (`ResourceUsageStatusSegment`).
 */

import {
  gatewayRequest,
  type DesktopBrowserTabMetric,
  type DesktopProcessMetrics,
} from "@/gateway";

export type HostResourceSummary = {
  total_memory: number;
  free_memory: number;
  available_memory: number;
  available_memory_source: string;
  used_memory: number;
  memory_usage_percent: number;
  cpu_core_count: number;
  load_average_1m: number;
};

export type ProcessUsage = {
  pid: number | null;
  cpu: number;
  memory: number;
  process_count: number;
};

export type AgentSessionResource = {
  session_id: string;
  title: string;
  harness_id: string;
  harness_name: string;
  harness_preset?: string | null;
  cwd: string;
  status: string;
  active_turn: boolean;
  pid?: number | null;
  process_count: number;
  cpu: number;
  memory: number;
  last_activity_at?: number | null;
};

export type LspServerResource = {
  workspace_id: string;
  server_id: string;
  language: string;
  root: string;
  view?: string | null;
  pid?: number | null;
  busy: boolean;
  process_count: number;
  cpu: number;
  memory: number;
};

export type SharedMcpResource = {
  server_id: string;
  name: string;
  pid?: number | null;
  session_count: number;
  process_count: number;
  cpu: number;
  memory: number;
};

export type WorkspaceResourceGroup = {
  workspace_id: string;
  workspace_name: string;
  workspace_root?: string | null;
  parent_workspace_id?: string | null;
  cpu: number;
  memory: number;
  sessions: AgentSessionResource[];
  lsp_servers: LspServerResource[];
};

export type ResourceTotals = {
  gateway_cpu: number;
  gateway_memory: number;
  agents_cpu: number;
  agents_memory: number;
  lsp_cpu: number;
  lsp_memory: number;
  mcp_cpu: number;
  mcp_memory: number;
  total_cpu: number;
  total_memory: number;
  live_session_count: number;
  live_lsp_count: number;
  live_mcp_count: number;
  unmeasured_count: number;
};

export type GatewayResourceSnapshot = {
  collected_at: number;
  process_memory_metric: string;
  host: HostResourceSummary;
  gateway: ProcessUsage;
  workspaces: WorkspaceResourceGroup[];
  mcp_servers: SharedMcpResource[];
  totals: ResourceTotals;
};

export type ManagedProcessKind = "acp_session" | "lsp" | "mcp";

export type StopResourceProcessRequest = {
  kind: ManagedProcessKind;
  id: string;
  workspace_id?: string | null;
  view?: string | null;
};

export type MergedResourceSnapshot = {
  gateway: GatewayResourceSnapshot;
  desktop: DesktopProcessMetrics | null;
  app: {
    cpu: number;
    memory: number;
    gateway: { cpu: number; memory: number; pid: number | null };
    main: { cpu: number; memory: number } | null;
    renderer: { cpu: number; memory: number } | null;
    other: { cpu: number; memory: number } | null;
  };
  browser: {
    cpu: number;
    memory: number;
    tabs: DesktopBrowserTabMetric[];
  } | null;
  totalCpu: number;
  totalMemory: number;
  managedProcessCount: number;
};

export type OwnerKey = "autonomics" | "browsers" | "agents" | "services";

export type OwnerMemorySplit = {
  owners: OwnerKey[];
  bytes: Record<OwnerKey, number>;
  widths: Record<OwnerKey, number>;
  trackedBytes: number;
  hostBytes: number;
};

export type ManagedProcessRow = {
  key: string;
  kind: "acp_session" | "lsp" | "mcp" | "browser";
  id: string;
  title: string;
  subtitle: string;
  workspaceId: string | null;
  workspaceName: string | null;
  harnessPreset?: string | null;
  harnessId?: string;
  cwdOrRoot?: string | null;
  pid: number | null;
  processCount: number;
  cpu: number | null;
  memory: number | null;
  busy: boolean;
  statusLabel?: string;
  view?: string | null;
  sessionCount?: number;
};

export type ManagedProcessGroup = {
  key: string;
  workspaceId: string | null;
  name: string;
  rows: ManagedProcessRow[];
};

export type ResourceSortOption = "name" | "cpu" | "memory";

export const UNASSIGNED_WORKSPACE_ID = "__unassigned__";

/** Format bytes identically to Orca's resource monitor (`xn`). */
export function formatMemoryBytes(
  bytes: number,
  mode: "usage" | "capacity" = "usage",
): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const mb = Math.round(bytes / 1_048_576);
  if (mb < 1024) return `${mb} MB`;
  const gb = bytes / 1_073_741_824;
  if (mode === "capacity") return `${Number(gb.toFixed(1))} GB`;
  return gb < 99.95 ? `${gb.toFixed(1)} GB` : `${Math.round(gb)} GB`;
}

/** Format CPU percentage identically to Orca's resource monitor (`Sn`). */
export function formatCpuPercent(cpu: number | null): string {
  if (cpu === null || !Number.isFinite(cpu)) return "—";
  if (cpu <= 0) return "0%";
  if (cpu < 0.5) return "<1%";
  return `${Math.round(cpu)}%`;
}

/** Pressure tone class matching Orca's 60% / 80% thresholds. */
export function getMemoryPressureTone(percent: number): "critical" | "warning" | "normal" {
  if (!Number.isFinite(percent)) return "normal";
  if (percent >= 80) return "critical";
  if (percent >= 60) return "warning";
  return "normal";
}

export function memoryMetricColumnLabel(metric: string): string {
  if (metric === "footprint") return "Mem";
  if (metric === "working-set") return "WS";
  return "RSS";
}

function safeBytes(v: number | undefined | null): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

export function computeOwnerSplit(snapshot: MergedResourceSnapshot): OwnerMemorySplit {
  const autonomics = safeBytes(snapshot.app.memory);
  const browsers = safeBytes(snapshot.browser?.memory);
  const agents = safeBytes(snapshot.gateway.totals.agents_memory);
  const services =
    safeBytes(snapshot.gateway.totals.lsp_memory) +
    safeBytes(snapshot.gateway.totals.mcp_memory);

  const owners: OwnerKey[] = ["autonomics"];
  if (browsers > 0 || (snapshot.browser && snapshot.browser.tabs.length > 0)) {
    owners.push("browsers");
  }
  owners.push("agents", "services");

  const trackedBytes = autonomics + browsers + agents + services;
  const hostBytes = safeBytes(snapshot.gateway.host.total_memory);
  const denom = Math.max(hostBytes, trackedBytes) || 1;

  const wAuto = (autonomics / denom) * 100;
  const wBrowsers = Math.min(100 - wAuto, (browsers / denom) * 100);
  const wAgents = Math.min(100 - (wAuto + wBrowsers), (agents / denom) * 100);
  const wServices = Math.min(100 - (wAuto + wBrowsers + wAgents), (services / denom) * 100);

  return {
    owners,
    bytes: { autonomics, browsers, agents, services },
    widths: {
      autonomics: wAuto,
      browsers: wBrowsers,
      agents: wAgents,
      services: wServices,
    },
    trackedBytes,
    hostBytes,
  };
}

export function mergeResourceSnapshots(
  gateway: GatewayResourceSnapshot,
  desktop: DesktopProcessMetrics | null,
): MergedResourceSnapshot {
  const desktopAppCpu = desktop?.app.cpu ?? 0;
  const desktopAppMem = desktop?.app.memory ?? 0;
  const browserCpu = desktop?.browser.cpu ?? 0;
  const browserMem = desktop?.browser.memory ?? 0;
  const browserTabs = desktop?.browserTabs ?? [];
  const hasBrowser = browserMem > 0 || browserCpu > 0 || browserTabs.length > 0;

  const appCpu = gateway.gateway.cpu + desktopAppCpu;
  const appMem = gateway.gateway.memory + desktopAppMem;

  const totalCpu = gateway.totals.total_cpu + desktopAppCpu + browserCpu;
  const totalMemory = gateway.totals.total_memory + desktopAppMem + browserMem;
  const managedProcessCount =
    gateway.totals.live_session_count +
    gateway.totals.live_lsp_count +
    gateway.totals.live_mcp_count +
    browserTabs.length;

  return {
    gateway,
    desktop,
    app: {
      cpu: appCpu,
      memory: appMem,
      gateway: {
        cpu: gateway.gateway.cpu,
        memory: gateway.gateway.memory,
        pid: gateway.gateway.pid,
      },
      main: desktop ? { cpu: desktop.app.main.cpu, memory: desktop.app.main.memory } : null,
      renderer: desktop
        ? { cpu: desktop.app.renderer.cpu, memory: desktop.app.renderer.memory }
        : null,
      other:
        desktop && (desktop.app.other.cpu > 0 || desktop.app.other.memory > 0)
          ? { cpu: desktop.app.other.cpu, memory: desktop.app.other.memory }
          : null,
    },
    browser: hasBrowser
      ? { cpu: browserCpu, memory: browserMem, tabs: browserTabs }
      : null,
    totalCpu,
    totalMemory,
    managedProcessCount,
  };
}

export function buildManagedProcessGroups(
  snapshot: MergedResourceSnapshot,
  sharedGroupLabel: string,
): ManagedProcessGroup[] {
  const byKey = new Map<string, ManagedProcessGroup>();

  const ensureGroup = (key: string, workspaceId: string | null, name: string) => {
    let group = byKey.get(key);
    if (!group) {
      group = { key, workspaceId, name, rows: [] };
      byKey.set(key, group);
    }
    return group;
  };

  for (const ws of snapshot.gateway.workspaces) {
    const isUnassigned = ws.workspace_id === UNASSIGNED_WORKSPACE_ID;
    const key = isUnassigned ? "__shared__" : `workspace:${ws.workspace_id}`;
    const group = ensureGroup(
      key,
      isUnassigned ? null : ws.workspace_id,
      isUnassigned ? sharedGroupLabel : ws.workspace_name,
    );

    for (const sess of ws.sessions) {
      group.rows.push({
        key: `acp:${sess.session_id}`,
        kind: "acp_session",
        id: sess.session_id,
        title: sess.title.trim() || sess.harness_name,
        subtitle: sess.harness_name,
        workspaceId: isUnassigned ? null : ws.workspace_id,
        workspaceName: isUnassigned ? null : ws.workspace_name,
        harnessPreset: sess.harness_preset,
        harnessId: sess.harness_id,
        cwdOrRoot: sess.cwd,
        pid: sess.pid ?? null,
        processCount: sess.process_count,
        cpu: sess.cpu,
        memory: sess.memory,
        busy: sess.active_turn,
        statusLabel: sess.status,
      });
    }

    for (const lsp of ws.lsp_servers) {
      group.rows.push({
        key: `lsp:${lsp.workspace_id}:${lsp.server_id}:${lsp.view ?? ""}`,
        kind: "lsp",
        id: lsp.server_id,
        title: `${lsp.language} (${lsp.server_id})`,
        subtitle: lsp.view ? `LSP · ${lsp.view}` : "LSP",
        workspaceId: lsp.workspace_id,
        workspaceName: isUnassigned ? null : ws.workspace_name,
        cwdOrRoot: lsp.root,
        pid: lsp.pid ?? null,
        processCount: lsp.process_count,
        cpu: lsp.cpu,
        memory: lsp.memory,
        busy: lsp.busy,
        view: lsp.view ?? null,
      });
    }
  }

  if (snapshot.gateway.mcp_servers.length > 0 || (snapshot.browser?.tabs.length ?? 0) > 0) {
    const shared = ensureGroup("__shared__", null, sharedGroupLabel);
    for (const mcp of snapshot.gateway.mcp_servers) {
      shared.rows.push({
        key: `mcp:${mcp.server_id}`,
        kind: "mcp",
        id: mcp.server_id,
        title: mcp.name || mcp.server_id,
        subtitle: "MCP",
        workspaceId: null,
        workspaceName: null,
        pid: mcp.pid ?? null,
        processCount: mcp.process_count,
        cpu: mcp.cpu,
        memory: mcp.memory,
        busy: mcp.session_count > 0,
        sessionCount: mcp.session_count,
      });
    }
    for (const tab of snapshot.browser?.tabs ?? []) {
      shared.rows.push({
        key: `browser:${tab.tabId}`,
        kind: "browser",
        id: tab.tabId,
        title: tab.title.trim() || tab.url || tab.tabId,
        subtitle: tab.url,
        workspaceId: null,
        workspaceName: null,
        cwdOrRoot: tab.url,
        pid: tab.pid,
        processCount: tab.pid ? 1 : 0,
        cpu: tab.cpu,
        memory: tab.memory,
        busy: tab.active,
      });
    }
  }

  const groups = [...byKey.values()].filter((g) => g.rows.length > 0);
  groups.sort((a, b) => {
    if (a.key === "__shared__") return 1;
    if (b.key === "__shared__") return -1;
    return a.name.localeCompare(b.name);
  });
  for (const g of groups) {
    g.rows.sort((a, b) => (b.memory ?? -1) - (a.memory ?? -1) || a.title.localeCompare(b.title));
  }
  return groups;
}

export async function fetchResourceSnapshot(
  signal?: AbortSignal,
): Promise<MergedResourceSnapshot> {
  const [gateway, desktop] = await Promise.all([
    gatewayRequest("GET", "/system/resources", undefined, { signal }) as Promise<GatewayResourceSnapshot>,
    window.autonomicsDesktop?.getProcessMetrics
      ? window.autonomicsDesktop.getProcessMetrics().catch(() => null)
      : Promise.resolve(null),
  ]);
  return mergeResourceSnapshots(gateway, desktop);
}

export async function stopManagedProcess(
  request: StopResourceProcessRequest,
): Promise<{ stopped: boolean }> {
  return gatewayRequest("POST", "/system/resources/processes/stop", request);
}

export async function stopAllAgentSessions(): Promise<{ stopped_count: number }> {
  return gatewayRequest("POST", "/system/resources/sessions/stop-all");
}

export async function stopAllLspServers(): Promise<{ stopped_count: number }> {
  return gatewayRequest("POST", "/system/resources/lsp/stop-all");
}

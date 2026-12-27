/**
 * Resource Monitor in the workbench StatusBar (ported from Orca's
 * `ResourceUsageStatusSegment`): live host memory pressure & owner breakdown,
 * sortable per-workspace resource tree (ACP agent sessions, LSP servers, shared
 * MCP servers, browser tabs, and Autonomics app/gateway processes), and a
 * Processes tab with inline detail inspection, multi-select, and safe stop
 * controls.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Globe,
  Loader2,
  MemoryStick,
  MoreHorizontal,
  Plug,
  RefreshCw,
  Square,
  Terminal,
  X,
} from "lucide-react";
import {
  activateEditor,
  closeEditor,
  findBrowserEditorByTabId,
} from "@/app/workbench/workbench-store";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AcpAgentIcon,
  openAcpSessionTab,
  openAcpWorkspaceTab,
} from "@/features/acp";
import { cn } from "@/lib/utils";
import {
  UNASSIGNED_WORKSPACE_ID,
  buildManagedProcessGroups,
  computeOwnerSplit,
  fetchResourceSnapshot,
  formatCpuPercent,
  formatMemoryBytes,
  getMemoryPressureTone,
  memoryMetricColumnLabel,
  stopAllAgentSessions,
  stopAllLspServers,
  stopManagedProcess,
  type AgentSessionResource,
  type LspServerResource,
  type ManagedProcessGroup,
  type ManagedProcessRow,
  type MergedResourceSnapshot,
  type OwnerKey,
  type ResourceSortOption,
  type SharedMcpResource,
  type WorkspaceResourceGroup,
} from "./resource-monitor-api";

const POLL_INTERVAL_MS = 2_000;
const INDENT_STEP_PX = 18;

const ROW_BASE_CLASS =
  "group/row relative flex h-7 min-w-0 shrink-0 items-center gap-2 rounded-md px-2 text-xs transition-colors hover:bg-accent";
const METRICS_GROUP_CLASS = "flex shrink-0 items-center gap-2 tabular-nums";
const CPU_COL_CLASS = "w-10 text-right";
const MEM_COL_CLASS = "w-16 text-right";
const ICON_ACTION_CLASS =
  "inline-flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40";

const OWNER_BAR_CLASSES: Record<OwnerKey, string> = {
  autonomics: "bg-blue-500 dark:bg-blue-400",
  browsers: "bg-violet-500 dark:bg-violet-400",
  agents: "bg-teal-500 dark:bg-teal-400",
  services: "bg-foreground/45",
};

type MonitorTab = "resources" | "processes";

type ConfirmAction =
  | {
      kind: "single";
      title: string;
      description: string;
      confirmLabel: string;
      run: () => Promise<void>;
    }
  | {
      kind: "bulk";
      title: string;
      description: string;
      confirmLabel: string;
      run: () => Promise<void>;
    };

let lastSelectedTab: MonitorTab = "resources";

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return visible;
}

function compareNullableDesc(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function sortItems<T>(
  items: readonly T[],
  sort: ResourceSortOption,
  getFields: (item: T) => { name: string; cpu: number | null; memory: number | null; id: string },
): T[] {
  return [...items].sort((left, right) => {
    const a = getFields(left);
    const b = getFields(right);
    const primary =
      sort === "memory"
        ? compareNullableDesc(a.memory, b.memory)
        : sort === "cpu"
          ? compareNullableDesc(a.cpu, b.cpu)
          : a.name.localeCompare(b.name);
    if (primary !== 0) return primary;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function TreeLabel({
  level,
  icon,
  children,
}: {
  level: number;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className="flex min-w-0 flex-1 items-center gap-1.5"
      style={level > 0 ? { paddingInlineStart: level * INDENT_STEP_PX } : undefined}
    >
      <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
        {icon}
      </span>
      {children}
    </div>
  );
}

function MetricCells({
  cpu,
  memory,
  action,
  secondary = false,
}: {
  cpu: number | null;
  memory: number | null;
  action?: ReactNode;
  secondary?: boolean;
}) {
  const cpuMuted = cpu === null || !(cpu > 0);
  const memMuted = memory === null || secondary;
  return (
    <div className={METRICS_GROUP_CLASS}>
      <span className={cn("relative", CPU_COL_CLASS, cpuMuted ? "text-muted-foreground" : "text-foreground")}>
        <span className={cn(action && "group-hover/row:invisible group-focus-within/row:invisible")}>
          {formatCpuPercent(cpu)}
        </span>
        {action && (
          <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center justify-end opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100">
            {action}
          </span>
        )}
      </span>
      <span className={cn(MEM_COL_CLASS, memMuted ? "text-muted-foreground" : "text-foreground")}>
        {memory === null ? "—" : formatMemoryBytes(memory)}
      </span>
    </div>
  );
}

function SortColumnButton({
  active,
  label,
  arrowFirst = true,
  className,
  onClick,
}: {
  active: boolean;
  label: string;
  arrowFirst?: boolean;
  className?: string;
  onClick: () => void;
}) {
  const arrow = active ? <ArrowDown className="size-3 shrink-0" aria-hidden /> : null;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "inline-flex items-center gap-0.5 transition-colors hover:text-foreground",
        arrowFirst && "justify-end",
        active && "text-foreground",
        className,
      )}
    >
      {arrowFirst && arrow}
      {label}
      {!arrowFirst && arrow}
    </button>
  );
}

function MemorySummaryCard({ snapshot }: { snapshot: MergedResourceSnapshot }) {
  const { t } = useTranslation("system");
  const split = useMemo(() => computeOwnerSplit(snapshot), [snapshot]);
  const trackedLabel = formatMemoryBytes(split.trackedBytes);
  const hostCapacityLabel =
    split.hostBytes > 0 ? formatMemoryBytes(split.hostBytes, "capacity") : null;
  const host = snapshot.gateway.host;
  const tone = getMemoryPressureTone(host.memory_usage_percent);

  const ownerLabels: Record<OwnerKey, string> = {
    autonomics: t("resourceMonitor.owner.autonomics"),
    browsers: t("resourceMonitor.owner.browser"),
    agents: t("resourceMonitor.owner.agents"),
    services: t("resourceMonitor.owner.services"),
  };

  return (
    <div className="shrink-0 border-b border-border px-3 py-2.5 text-xs tabular-nums">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <span className="min-w-0 font-medium text-foreground">
          {t("resourceMonitor.memory")}
        </span>
        <span className="ml-auto shrink-0 whitespace-nowrap text-muted-foreground">
          <span className="text-foreground">{trackedLabel}</span>
          {hostCapacityLabel ? ` / ${hostCapacityLabel}` : null}
        </span>
      </div>

      <div
        className="mt-2 grid justify-between gap-x-3"
        style={{ gridTemplateColumns: `repeat(${split.owners.length}, minmax(0, auto))` }}
      >
        {split.owners.map((owner, idx) => (
          <div
            key={owner}
            className={cn(
              "flex min-w-0 flex-col gap-0.5",
              idx > 0 && idx < split.owners.length - 1 && "items-center",
              idx === split.owners.length - 1 && "items-end",
            )}
          >
            <span className="flex min-w-0 max-w-full items-center gap-1 text-[11px] text-muted-foreground">
              <span
                className={cn("inline-block size-2 shrink-0 rounded-sm", OWNER_BAR_CLASSES[owner])}
                aria-hidden
              />
              <span className="truncate" title={ownerLabels[owner]}>
                {ownerLabels[owner]}
              </span>
            </span>
            <span className="whitespace-nowrap text-foreground">
              {formatMemoryBytes(split.bytes[owner])}
            </span>
          </div>
        ))}
      </div>

      <div
        className="mt-2 flex h-1.5 overflow-hidden rounded-sm bg-foreground/[0.08]"
        aria-hidden
      >
        {split.owners.map((owner) => (
          <span
            key={owner}
            className={cn("h-full transition-[width] duration-300", OWNER_BAR_CLASSES[owner])}
            style={{ width: `${split.widths[owner]}%` }}
          />
        ))}
      </div>

      {host.total_memory > 0 && (
        <div
          className={cn(
            "mt-1.5 flex items-center justify-between gap-2 text-[11px]",
            tone === "critical"
              ? "text-destructive"
              : tone === "warning"
                ? "text-amber-600 dark:text-amber-400"
                : "text-muted-foreground",
          )}
        >
          <span className="truncate">
            {t("resourceMonitor.hostLine", {
              used: formatMemoryBytes(host.used_memory),
              total: formatMemoryBytes(host.total_memory, "capacity"),
              percent: Math.round(host.memory_usage_percent),
            })}
          </span>
          <span className="shrink-0 whitespace-nowrap">
            {t("resourceMonitor.cpuCoresLoad", {
              cores: host.cpu_core_count,
              load: host.load_average_1m.toFixed(2),
            })}
          </span>
        </div>
      )}
    </div>
  );
}

function AutonomicsAppRows({
  snapshot,
  collapsed,
  onToggle,
}: {
  snapshot: MergedResourceSnapshot;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation("system");
  const { app } = snapshot;

  return (
    <>
      <div className={cn(ROW_BASE_CLASS, "cursor-pointer")} onClick={onToggle}>
        <TreeLabel
          level={0}
          icon={
            <button
              type="button"
              className="-m-1 flex p-1"
              aria-expanded={!collapsed}
              aria-label={
                collapsed
                  ? t("resourceMonitor.expandApp")
                  : t("resourceMonitor.collapseApp")
              }
            >
              {collapsed ? (
                <ChevronRight className="size-3" />
              ) : (
                <ChevronDown className="size-3" />
              )}
            </button>
          }
        >
          <span className="min-w-0 flex-1 truncate font-medium">
            {t("resourceMonitor.owner.autonomics")}
          </span>
        </TreeLabel>
        <MetricCells cpu={app.cpu} memory={app.memory} />
      </div>

      {!collapsed && (
        <>
          <div className={ROW_BASE_CLASS}>
            <TreeLabel level={1}>
              <span
                className="min-w-0 flex-1 truncate text-muted-foreground"
                title={
                  app.gateway.pid
                    ? `${t("resourceMonitor.appBuckets.gateway")} (PID ${app.gateway.pid})`
                    : t("resourceMonitor.appBuckets.gateway")
                }
              >
                {t("resourceMonitor.appBuckets.gateway")}
              </span>
            </TreeLabel>
            <MetricCells cpu={app.gateway.cpu} memory={app.gateway.memory} secondary />
          </div>
          {app.main && (
            <div className={ROW_BASE_CLASS}>
              <TreeLabel level={1}>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {t("resourceMonitor.appBuckets.main")}
                </span>
              </TreeLabel>
              <MetricCells cpu={app.main.cpu} memory={app.main.memory} secondary />
            </div>
          )}
          {app.renderer && (
            <div className={ROW_BASE_CLASS}>
              <TreeLabel level={1}>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {t("resourceMonitor.appBuckets.renderer")}
                </span>
              </TreeLabel>
              <MetricCells cpu={app.renderer.cpu} memory={app.renderer.memory} secondary />
            </div>
          )}
          {app.other && (
            <div className={ROW_BASE_CLASS}>
              <TreeLabel level={1}>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {t("resourceMonitor.appBuckets.other")}
                </span>
              </TreeLabel>
              <MetricCells cpu={app.other.cpu} memory={app.other.memory} secondary />
            </div>
          )}
        </>
      )}
    </>
  );
}

function AgentSessionTreeRow({
  session,
  level,
  stopping,
  onOpen,
  onStop,
}: {
  session: AgentSessionResource;
  level: number;
  stopping: boolean;
  onOpen: (sessionId: string) => void;
  onStop: (session: AgentSessionResource) => void;
}) {
  const { t } = useTranslation("system");
  const label = session.title.trim() || session.harness_name;

  return (
    <div
      className={cn(ROW_BASE_CLASS, "cursor-pointer")}
      role="button"
      tabIndex={0}
      onClick={() => onOpen(session.session_id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen(session.session_id);
        }
      }}
      title={`${label} · ${session.harness_name}${session.pid ? ` · PID ${session.pid}` : ""}`}
    >
      <TreeLabel
        level={level}
        icon={
          <AcpAgentIcon
            preset={session.harness_preset}
            name={session.harness_name}
            variant="inline"
            size={14}
          />
        }
      >
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {session.active_turn && (
          <span
            className="size-1.5 shrink-0 rounded-full bg-emerald-500"
            title={t("resourceMonitor.activeTurn")}
          />
        )}
      </TreeLabel>
      <MetricCells
        cpu={session.cpu}
        memory={session.memory}
        secondary
        action={
          <button
            type="button"
            disabled={stopping}
            onClick={(e) => {
              e.stopPropagation();
              onStop(session);
            }}
            onKeyDown={(e) => e.stopPropagation()}
            className={ICON_ACTION_CLASS}
            aria-label={t("resourceMonitor.stopNamed", { name: label })}
            title={t("resourceMonitor.stopSessionHint")}
          >
            {stopping ? <Loader2 className="size-3 animate-spin" /> : <X className="size-3" />}
          </button>
        }
      />
    </div>
  );
}

function LspTreeRow({
  server,
  level,
  stopping,
  onStop,
}: {
  server: LspServerResource;
  level: number;
  stopping: boolean;
  onStop: (server: LspServerResource) => void;
}) {
  const { t } = useTranslation("system");
  const label = `${server.language} (${server.server_id})`;

  return (
    <div
      className={ROW_BASE_CLASS}
      title={`${label}${server.pid ? ` · PID ${server.pid}` : ""}\n${server.root}`}
    >
      <TreeLabel level={level} icon={<Code2 className="size-3 shrink-0" />}>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{label}</span>
        {server.busy && (
          <span
            className="size-1.5 shrink-0 rounded-full bg-primary"
            title={t("resourceMonitor.busy")}
          />
        )}
      </TreeLabel>
      <MetricCells
        cpu={server.cpu}
        memory={server.memory}
        secondary
        action={
          <button
            type="button"
            disabled={stopping}
            onClick={(e) => {
              e.stopPropagation();
              onStop(server);
            }}
            className={ICON_ACTION_CLASS}
            aria-label={t("resourceMonitor.stopNamed", { name: label })}
            title={t("resourceMonitor.stopLspHint")}
          >
            {stopping ? <Loader2 className="size-3 animate-spin" /> : <X className="size-3" />}
          </button>
        }
      />
    </div>
  );
}

function WorkspaceTreeSection({
  workspace,
  sortOption,
  collapsed,
  stoppingKeys,
  onToggle,
  onOpenWorkspace,
  onOpenSession,
  onStopSession,
  onStopLsp,
}: {
  workspace: WorkspaceResourceGroup;
  sortOption: ResourceSortOption;
  collapsed: boolean;
  stoppingKeys: ReadonlySet<string>;
  onToggle: (workspaceId: string) => void;
  onOpenWorkspace: (workspaceId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onStopSession: (session: AgentSessionResource) => void;
  onStopLsp: (server: LspServerResource) => void;
}) {
  const { t } = useTranslation("system");
  const isUnassigned = workspace.workspace_id === UNASSIGNED_WORKSPACE_ID;
  const displayName = isUnassigned
    ? t("resourceMonitor.unassignedWorkspace")
    : workspace.workspace_name;
  const hasChildren = workspace.sessions.length > 0 || workspace.lsp_servers.length > 0;

  const sortedSessions = useMemo(
    () =>
      sortItems(workspace.sessions, sortOption, (s) => ({
        name: s.title.trim() || s.harness_name,
        cpu: s.cpu,
        memory: s.memory,
        id: s.session_id,
      })),
    [workspace.sessions, sortOption],
  );

  const sortedLsp = useMemo(
    () =>
      sortItems(workspace.lsp_servers, sortOption, (s) => ({
        name: `${s.language} (${s.server_id})`,
        cpu: s.cpu,
        memory: s.memory,
        id: `${s.server_id}:${s.view ?? ""}`,
      })),
    [workspace.lsp_servers, sortOption],
  );

  return (
    <div>
      <div className={ROW_BASE_CLASS}>
        <TreeLabel
          level={0}
          icon={
            hasChildren ? (
              <button
                type="button"
                onClick={() => onToggle(workspace.workspace_id)}
                className="-m-1 flex p-1"
                aria-expanded={!collapsed}
                aria-label={
                  collapsed
                    ? t("resourceMonitor.expandWorkspace")
                    : t("resourceMonitor.collapseWorkspace")
                }
              >
                {collapsed ? (
                  <ChevronRight className="size-3" />
                ) : (
                  <ChevronDown className="size-3" />
                )}
              </button>
            ) : null
          }
        >
          <button
            type="button"
            disabled={isUnassigned}
            onClick={() => {
              if (!isUnassigned) onOpenWorkspace(workspace.workspace_id);
            }}
            title={workspace.workspace_root || displayName}
            className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:underline focus-visible:outline-none disabled:cursor-default"
          >
            <span className="truncate font-medium">{displayName}</span>
          </button>
        </TreeLabel>
        <MetricCells cpu={workspace.cpu} memory={workspace.memory} />
      </div>

      {!collapsed && (
        <>
          {sortedSessions.map((sess) => (
            <AgentSessionTreeRow
              key={sess.session_id}
              session={sess}
              level={1}
              stopping={stoppingKeys.has(`acp:${sess.session_id}`)}
              onOpen={onOpenSession}
              onStop={onStopSession}
            />
          ))}
          {sortedLsp.map((srv) => {
            const key = `lsp:${srv.workspace_id}:${srv.server_id}:${srv.view ?? ""}`;
            return (
              <LspTreeRow
                key={key}
                server={srv}
                level={1}
                stopping={stoppingKeys.has(key)}
                onStop={onStopLsp}
              />
            );
          })}
        </>
      )}
    </div>
  );
}

function ProcessDetailsBlock({
  row,
  observedAt,
}: {
  row: ManagedProcessRow;
  observedAt: number | null;
}) {
  const { t, i18n } = useTranslation("system");
  const unavailable = t("resourceMonitor.unavailable");

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(row.id);
      toast.success(t("resourceMonitor.idCopied"));
    } catch {
      toast.error(t("resourceMonitor.copyFailed"));
    }
  };

  const kindLabel =
    row.kind === "acp_session"
      ? t("resourceMonitor.kinds.acpSession")
      : row.kind === "lsp"
        ? t("resourceMonitor.kinds.lsp")
        : row.kind === "mcp"
          ? t("resourceMonitor.kinds.mcp")
          : t("resourceMonitor.kinds.browser");

  const entries: Array<[string, string, boolean]> = [
    [t("resourceMonitor.details.kind"), kindLabel, false],
    [t("resourceMonitor.details.workspace"), row.workspaceName || unavailable, false],
    [t("resourceMonitor.details.pid"), row.pid ? String(row.pid) : unavailable, true],
    [
      t("resourceMonitor.details.processCount"),
      row.processCount > 0 ? String(row.processCount) : unavailable,
      true,
    ],
    [t("resourceMonitor.details.location"), row.cwdOrRoot || unavailable, true],
    [
      t("resourceMonitor.details.observedAt"),
      observedAt ? new Date(observedAt).toLocaleTimeString(i18n.language) : unavailable,
      false,
    ],
  ];

  return (
    <div className="pt-1 pr-3 pb-2 pl-7">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[11px]">
        {entries.map(([label, value, mono]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className={cn("break-all select-text", mono && "font-mono")}>{value}</dd>
          </div>
        ))}
        <dt className="text-muted-foreground">{t("resourceMonitor.details.id")}</dt>
        <dd className="flex min-w-0 items-center gap-1">
          <span className="min-w-0 font-mono break-all select-text">{row.id}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="size-4 shrink-0"
            aria-label={t("resourceMonitor.copyId")}
            title={t("resourceMonitor.copyId")}
            onClick={() => void copyId()}
          >
            <Copy className="size-3" />
          </Button>
        </dd>
      </dl>
    </div>
  );
}

function ProcessesTabBody({
  snapshot,
  observedAt,
  stoppingKeys,
  onOpenRow,
  onStopRow,
  onStopRows,
}: {
  snapshot: MergedResourceSnapshot | null;
  observedAt: number | null;
  stoppingKeys: ReadonlySet<string>;
  onOpenRow: (row: ManagedProcessRow) => void;
  onStopRow: (row: ManagedProcessRow) => void;
  onStopRows: (rows: ManagedProcessRow[], groupLabel?: string) => void;
}) {
  const { t } = useTranslation("system");
  const containerRef = useRef<HTMLDivElement>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [expandedDetails, setExpandedDetails] = useState<Set<string>>(() => new Set());
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const anchorKeyRef = useRef<string | null>(null);

  const groups: ManagedProcessGroup[] = useMemo(() => {
    if (!snapshot) return [];
    return buildManagedProcessGroups(snapshot, t("resourceMonitor.sharedGroup"));
  }, [snapshot, t]);

  const flatRows = useMemo(() => {
    const out: ManagedProcessRow[] = [];
    for (const g of groups) {
      if (!collapsedGroups.has(g.key)) {
        out.push(...g.rows);
      }
    }
    return out;
  }, [groups, collapsedGroups]);

  const rowByKey = useMemo(() => {
    const map = new Map<string, ManagedProcessRow>();
    for (const g of groups) {
      for (const r of g.rows) map.set(r.key, r);
    }
    return map;
  }, [groups]);

  // Prune selection when processes exit.
  const activeSelectedRows = useMemo(() => {
    const out: ManagedProcessRow[] = [];
    for (const key of selectedKeys) {
      const row = rowByKey.get(key);
      if (row) out.push(row);
    }
    return out;
  }, [selectedKeys, rowByKey]);

  useEffect(() => {
    if (activeSelectedRows.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && containerRef.current?.contains(event.target as Node)) {
        event.preventDefault();
        event.stopPropagation();
        setSelectedKeys(new Set());
      }
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [activeSelectedRows.length]);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleRowActivate = (row: ManagedProcessRow, event: MouseEvent) => {
    const isMeta = event.metaKey || event.ctrlKey;
    if (event.shiftKey && anchorKeyRef.current) {
      const startIdx = flatRows.findIndex((r) => r.key === anchorKeyRef.current);
      const endIdx = flatRows.findIndex((r) => r.key === row.key);
      if (startIdx >= 0 && endIdx >= 0) {
        const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
        setSelectedKeys((prev) => {
          const next = new Set(isMeta ? prev : []);
          for (let i = lo; i <= hi; i++) next.add(flatRows[i].key);
          return next;
        });
        return;
      }
    }
    if (isMeta) {
      anchorKeyRef.current = row.key;
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        if (next.has(row.key)) next.delete(row.key);
        else next.add(row.key);
        return next;
      });
      return;
    }
    anchorKeyRef.current = row.key;
    setSelectedKeys(new Set());
    setExpandedDetails((prev) => {
      const next = new Set(prev);
      if (next.has(row.key)) next.delete(row.key);
      else next.add(row.key);
      return next;
    });
  };

  const renderRowIcon = (row: ManagedProcessRow) => {
    if (row.kind === "acp_session") {
      return (
        <AcpAgentIcon
          preset={row.harnessPreset}
          name={row.subtitle}
          variant="inline"
          size={14}
        />
      );
    }
    if (row.kind === "lsp") {
      return <Code2 className="size-3.5 shrink-0 text-muted-foreground" />;
    }
    if (row.kind === "mcp") {
      return <Plug className="size-3.5 shrink-0 text-muted-foreground" />;
    }
    return <Globe className="size-3.5 shrink-0 text-muted-foreground" />;
  };

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-1 py-1">
        {!snapshot ? (
          <p role="status" className="p-3 text-xs text-muted-foreground">
            {t("resourceMonitor.loading")}
          </p>
        ) : groups.length === 0 ? (
          <p className="p-3 text-xs text-muted-foreground">
            {t("resourceMonitor.noProcesses")}
          </p>
        ) : (
          groups.map((group) => {
            const isOpen = !collapsedGroups.has(group.key);
            return (
              <div key={group.key}>
                <div className="group/line flex h-7 items-center gap-1.5 rounded-md px-2 hover:bg-accent">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggleGroup(group.key)}
                    className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <span className="truncate font-medium">{group.name}</span>
                    <ChevronRight
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground transition-transform",
                        isOpen && "rotate-90",
                      )}
                      aria-hidden
                    />
                    <span className="text-[11px] tabular-nums text-muted-foreground">
                      {group.rows.length}
                    </span>
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="hidden h-5 px-1.5 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive group-focus-within/line:inline-flex group-hover/line:inline-flex"
                    onClick={() => onStopRows(group.rows, group.name)}
                  >
                    {t("resourceMonitor.endAll")}
                  </Button>
                </div>

                {isOpen &&
                  group.rows.map((row) => {
                    const selected = selectedKeys.has(row.key);
                    const detailsOpen = expandedDetails.has(row.key);
                    const isStopping = stoppingKeys.has(row.key);
                    const canNavigate = row.kind === "acp_session" || row.kind === "browser";
                    return (
                      <div key={row.key} data-selected={selected || undefined}>
                        <div
                          className={cn(
                            "group/row flex h-7 items-center gap-1.5 rounded-md px-2",
                            selected
                              ? "bg-[color-mix(in_srgb,var(--foreground)_13%,var(--background))] text-accent-foreground ring-1 ring-foreground/20 ring-inset dark:bg-accent"
                              : "hover:bg-accent/50",
                            isStopping && "text-muted-foreground",
                          )}
                        >
                          <button
                            type="button"
                            aria-expanded={detailsOpen}
                            onClick={(e) => handleRowActivate(row, e)}
                            className="flex h-full min-w-0 flex-1 items-center gap-1.5 pl-4 text-left text-xs outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            {renderRowIcon(row)}
                            <span className="min-w-0 truncate">{row.title}</span>
                            {row.pid && (
                              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                                #{row.pid}
                              </span>
                            )}
                          </button>

                          <div className="flex shrink-0 items-center justify-end gap-1">
                            {isStopping ? (
                              <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                                <Loader2 className="size-3 animate-spin" />
                                {t("resourceMonitor.stopping")}
                              </span>
                            ) : (
                              <>
                                <span className="text-[11px] tabular-nums text-muted-foreground group-focus-within/row:hidden group-hover/row:hidden">
                                  {row.memory !== null ? formatMemoryBytes(row.memory) : "—"}
                                </span>
                                <div className="hidden shrink-0 items-center gap-0.5 group-focus-within/row:flex group-hover/row:flex">
                                  {canNavigate && (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-xs"
                                      className="size-5"
                                      aria-label={t("resourceMonitor.openNamed", {
                                        name: row.title,
                                      })}
                                      title={t("resourceMonitor.goToItem")}
                                      onClick={() => onOpenRow(row)}
                                    >
                                      <ArrowUpRight className="size-3" />
                                    </Button>
                                  )}
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    className="h-5 px-1.5 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                                    onClick={() => onStopRow(row)}
                                  >
                                    {t("resourceMonitor.endShort")}
                                  </Button>
                                </div>
                              </>
                            )}
                          </div>
                        </div>

                        {detailsOpen && (
                          <ProcessDetailsBlock row={row} observedAt={observedAt} />
                        )}
                      </div>
                    );
                  })}
              </div>
            );
          })
        )}
      </div>

      {activeSelectedRows.length > 0 && (
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-t border-border px-3">
          <span className="text-xs tabular-nums">
            {t("resourceMonitor.selectedCount", { count: activeSelectedRows.length })}
          </span>
          <span className="flex-1" />
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setSelectedKeys(new Set())}
          >
            {t("resourceMonitor.clearSelection")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="xs"
            onClick={() => {
              const items = activeSelectedRows;
              setSelectedKeys(new Set());
              onStopRows(items);
            }}
          >
            {t("resourceMonitor.endCount", { count: activeSelectedRows.length })}
          </Button>
        </div>
      )}
    </div>
  );
}

export function ResourceUsageStatusSegment({ connected }: { connected: boolean }) {
  const { t, i18n } = useTranslation("system");
  const visible = useDocumentVisible();
  const [open, setOpen] = useState(false);
  const [selectedTab, setSelectedTab] = useState<MonitorTab>(lastSelectedTab);
  const [sortOption, setSortOption] = useState<ResourceSortOption>("memory");
  const [snapshot, setSnapshot] = useState<MergedResourceSnapshot | null>(null);
  const [observedAt, setObservedAt] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Set<string>>(() => new Set());
  const [appCollapsed, setAppCollapsed] = useState(true);
  const [mcpCollapsed, setMcpCollapsed] = useState(false);
  const [browserCollapsed, setBrowserCollapsed] = useState(false);

  const [stoppingKeys, setStoppingKeys] = useState<Set<string>>(() => new Set());
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const inFlightRef = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const next = await fetchResourceSnapshot();
      setSnapshot(next);
      setObservedAt(Date.now());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, []);

  // Poll every 2s while popover is open and window is visible (matching Orca's `Li`).
  // Also do a single lightweight initial fetch when connected so the trigger badge
  // reflects live RAM pressure and process count right away.
  useEffect(() => {
    if (!connected) return;
    void refresh();
  }, [connected, refresh]);

  useEffect(() => {
    if (!open || !visible) return;
    void refresh();
    const timer = window.setInterval(() => {
      void refresh();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [open, visible, refresh]);

  const handleTabChange = (next: string) => {
    if (next === "resources" || next === "processes") {
      lastSelectedTab = next;
      setSelectedTab(next);
    }
  };

  const toggleWorkspace = useCallback((workspaceId: string) => {
    setCollapsedWorkspaces((prev) => {
      const next = new Set(prev);
      if (next.has(workspaceId)) next.delete(workspaceId);
      else next.add(workspaceId);
      return next;
    });
  }, []);

  const markStopping = useCallback((keys: string[], active: boolean) => {
    setStoppingKeys((prev) => {
      const next = new Set(prev);
      for (const k of keys) {
        if (active) next.add(k);
        else next.delete(k);
      }
      return next;
    });
  }, []);

  const executeStopRow = useCallback(
    async (row: ManagedProcessRow) => {
      markStopping([row.key], true);
      try {
        if (row.kind === "browser") {
          const found = findBrowserEditorByTabId(row.id);
          if (found) {
            closeEditor(found[1].id);
          } else {
            await window.autonomicsBrowser?.command(row.id, "close");
          }
        } else {
          await stopManagedProcess({
            kind: row.kind,
            id: row.id,
            workspace_id: row.workspaceId,
            view: row.view,
          });
        }
        await refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("resourceMonitor.stopFailed"));
      } finally {
        markStopping([row.key], false);
      }
    },
    [markStopping, refresh, t],
  );

  const requestStopSession = useCallback(
    (session: AgentSessionResource) => {
      const label = session.title.trim() || session.harness_name;
      const row: ManagedProcessRow = {
        key: `acp:${session.session_id}`,
        kind: "acp_session",
        id: session.session_id,
        title: label,
        subtitle: session.harness_name,
        workspaceId: null,
        workspaceName: null,
        pid: session.pid ?? null,
        processCount: session.process_count,
        cpu: session.cpu,
        memory: session.memory,
        busy: session.active_turn,
      };
      setConfirmAction({
        kind: "single",
        title: t("resourceMonitor.confirmStopTitle", { name: label }),
        description: session.active_turn
          ? t("resourceMonitor.confirmStopActiveSession")
          : t("resourceMonitor.confirmStopSession"),
        confirmLabel: t("resourceMonitor.stopProcess"),
        run: () => executeStopRow(row),
      });
    },
    [executeStopRow, t],
  );

  const requestStopLsp = useCallback(
    (server: LspServerResource) => {
      const label = `${server.language} (${server.server_id})`;
      const row: ManagedProcessRow = {
        key: `lsp:${server.workspace_id}:${server.server_id}:${server.view ?? ""}`,
        kind: "lsp",
        id: server.server_id,
        title: label,
        subtitle: "LSP",
        workspaceId: server.workspace_id,
        workspaceName: null,
        pid: server.pid ?? null,
        processCount: server.process_count,
        cpu: server.cpu,
        memory: server.memory,
        busy: server.busy,
        view: server.view ?? null,
      };
      void executeStopRow(row);
    },
    [executeStopRow],
  );

  const requestStopMcp = useCallback(
    (server: SharedMcpResource) => {
      const label = server.name || server.server_id;
      const row: ManagedProcessRow = {
        key: `mcp:${server.server_id}`,
        kind: "mcp",
        id: server.server_id,
        title: label,
        subtitle: "MCP",
        workspaceId: null,
        workspaceName: null,
        pid: server.pid ?? null,
        processCount: server.process_count,
        cpu: server.cpu,
        memory: server.memory,
        busy: server.session_count > 0,
      };
      if (server.session_count > 0) {
        setConfirmAction({
          kind: "single",
          title: t("resourceMonitor.confirmStopTitle", { name: label }),
          description: t("resourceMonitor.confirmStopMcpInUse", {
            count: server.session_count,
          }),
          confirmLabel: t("resourceMonitor.stopProcess"),
          run: () => executeStopRow(row),
        });
      } else {
        void executeStopRow(row);
      }
    },
    [executeStopRow, t],
  );

  const requestStopRow = useCallback(
    (row: ManagedProcessRow) => {
      if (row.kind === "acp_session" || (row.kind === "mcp" && (row.sessionCount ?? 0) > 0)) {
        setConfirmAction({
          kind: "single",
          title: t("resourceMonitor.confirmStopTitle", { name: row.title }),
          description: row.busy
            ? t("resourceMonitor.confirmStopActiveSession")
            : t("resourceMonitor.confirmStopSession"),
          confirmLabel: t("resourceMonitor.stopProcess"),
          run: () => executeStopRow(row),
        });
      } else {
        void executeStopRow(row);
      }
    },
    [executeStopRow, t],
  );

  const requestStopRows = useCallback(
    (rows: ManagedProcessRow[], groupLabel?: string) => {
      if (rows.length === 0) return;
      const busyCount = rows.filter((r) => r.busy).length;
      setConfirmAction({
        kind: "bulk",
        title: groupLabel
          ? t("resourceMonitor.confirmEndGroupTitle", {
              count: rows.length,
              group: groupLabel,
            })
          : t("resourceMonitor.confirmEndSelectedTitle", { count: rows.length }),
        description:
          busyCount > 0
            ? t("resourceMonitor.confirmEndBulkBusyWarning", { count: busyCount })
            : t("resourceMonitor.confirmEndBulkWarning"),
        confirmLabel: t("resourceMonitor.endCount", { count: rows.length }),
        run: async () => {
          const keys = rows.map((r) => r.key);
          markStopping(keys, true);
          try {
            await Promise.allSettled(
              rows.map(async (row) => {
                if (row.kind === "browser") {
                  const found = findBrowserEditorByTabId(row.id);
                  if (found) closeEditor(found[1].id);
                  else await window.autonomicsBrowser?.command(row.id, "close");
                } else {
                  await stopManagedProcess({
                    kind: row.kind,
                    id: row.id,
                    workspace_id: row.workspaceId,
                    view: row.view,
                  });
                }
              }),
            );
            await refresh();
          } finally {
            markStopping(keys, false);
          }
        },
      });
    },
    [markStopping, refresh, t],
  );

  const handleOpenSession = useCallback((sessionId: string) => {
    setOpen(false);
    openAcpSessionTab(sessionId);
  }, []);

  const handleOpenWorkspace = useCallback((workspaceId: string) => {
    setOpen(false);
    openAcpWorkspaceTab(workspaceId);
  }, []);

  const handleOpenBrowserTab = useCallback((tabId: string) => {
    const found = findBrowserEditorByTabId(tabId);
    if (found) {
      setOpen(false);
      activateEditor(found[0], found[1].id);
    }
  }, []);

  const handleOpenRow = useCallback(
    (row: ManagedProcessRow) => {
      if (row.kind === "acp_session") {
        handleOpenSession(row.id);
      } else if (row.kind === "browser") {
        handleOpenBrowserTab(row.id);
      }
    },
    [handleOpenBrowserTab, handleOpenSession],
  );

  const handleRunConfirm = async () => {
    if (!confirmAction) return;
    setConfirmBusy(true);
    try {
      await confirmAction.run();
      setConfirmAction(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  const sortedWorkspaces = useMemo(() => {
    if (!snapshot) return [];
    return sortItems(snapshot.gateway.workspaces, sortOption, (ws) => ({
      name:
        ws.workspace_id === UNASSIGNED_WORKSPACE_ID
          ? t("resourceMonitor.unassignedWorkspace")
          : ws.workspace_name,
      cpu: ws.cpu,
      memory: ws.memory,
      id: ws.workspace_id,
    }));
  }, [snapshot, sortOption, t]);

  const sortedMcpServers = useMemo(() => {
    if (!snapshot) return [];
    return sortItems(snapshot.gateway.mcp_servers, sortOption, (srv) => ({
      name: srv.name || srv.server_id,
      cpu: srv.cpu,
      memory: srv.memory,
      id: srv.server_id,
    }));
  }, [snapshot, sortOption]);

  const sortedBrowserTabs = useMemo(() => {
    if (!snapshot?.browser) return [];
    return sortItems(snapshot.browser.tabs, sortOption, (tab) => ({
      name: tab.title.trim() || tab.url || tab.tabId,
      cpu: tab.cpu,
      memory: tab.memory,
      id: tab.tabId,
    }));
  }, [snapshot, sortOption]);

  const hostPressureTone = snapshot
    ? getMemoryPressureTone(snapshot.gateway.host.memory_usage_percent)
    : "normal";
  const memoryIconToneClass =
    hostPressureTone === "critical"
      ? "text-destructive"
      : hostPressureTone === "warning"
        ? "text-amber-500"
        : "text-muted-foreground";

  const daemonUnreachable = (!connected || Boolean(error)) && !snapshot;
  const isStale = Boolean(error) && Boolean(snapshot);
  const managedCount = snapshot?.managedProcessCount ?? 0;
  const memColumnLabel = memoryMetricColumnLabel(
    snapshot?.gateway.process_memory_metric ?? "rss",
  );
  const noWorkloadsRunning =
    snapshot !== null &&
    sortedWorkspaces.length === 0 &&
    sortedMcpServers.length === 0 &&
    sortedBrowserTabs.length === 0;

  const triggerTooltip = snapshot
    ? t("resourceMonitor.triggerTooltipLoaded", {
        tracked: formatMemoryBytes(snapshot.totalMemory),
        count: managedCount,
        hostPercent: Math.round(snapshot.gateway.host.memory_usage_percent),
      })
    : t("resourceMonitor.triggerTooltip");

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (!next && confirmAction !== null) return;
          setOpen(next);
        }}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              data-testid="resource-monitor-trigger"
              title={triggerTooltip}
              aria-label={t("resourceMonitor.ariaLabel", { count: managedCount })}
              className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1.5 rounded px-1 text-[11px] tabular-nums text-sidebar-foreground/80 outline-hidden hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-ring"
            />
          }
        >
          <MemoryStick className={cn("size-3 shrink-0", memoryIconToneClass)} aria-hidden />
          {snapshot && (
            <span className="text-muted-foreground">
              {formatMemoryBytes(snapshot.totalMemory)}
            </span>
          )}
          <Terminal className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          <span className="text-muted-foreground">{managedCount}</span>
          {daemonUnreachable && (
            <AlertTriangle
              className="size-3 shrink-0 text-amber-500"
              aria-label={t("resourceMonitor.daemonUnreachable")}
            />
          )}
        </PopoverTrigger>

        <PopoverContent
          side="top"
          align="end"
          sideOffset={8}
          className="flex h-[min(38rem,calc(100vh-4rem))] w-[26rem] max-w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0"
          data-testid="resource-monitor-popover"
        >
          <Tabs
            value={selectedTab}
            onValueChange={handleTabChange}
            className="flex min-h-0 flex-1 flex-col gap-0"
          >
            {/* Header bar */}
            <div className="flex h-10 shrink-0 items-stretch gap-3 border-b border-border px-3">
              <TabsList variant="line" className="h-full gap-2 p-0">
                <TabsTrigger value="resources" className="px-1.5 text-xs">
                  <Activity className="size-3" aria-hidden />
                  {t("resourceMonitor.tabs.resources")}
                </TabsTrigger>
                <TabsTrigger value="processes" className="px-1.5 text-xs">
                  <Terminal className="size-3" aria-hidden />
                  {t("resourceMonitor.tabs.processes")}
                  {snapshot && (
                    <span className="font-normal tabular-nums text-muted-foreground">
                      {managedCount}
                    </span>
                  )}
                </TabsTrigger>
              </TabsList>

              <div className="min-w-0 flex-1" />

              <div className="flex shrink-0 items-center gap-0.5">
                {isStale && (
                  <span
                    role="status"
                    title={
                      observedAt
                        ? t("resourceMonitor.staleTooltipWithTime", {
                            time: new Date(observedAt).toLocaleTimeString(i18n.language),
                          })
                        : t("resourceMonitor.staleTooltip")
                    }
                    className="mr-1.5 inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"
                  >
                    <span className="size-1.5 shrink-0 rounded-full bg-amber-500" aria-hidden />
                    {t("resourceMonitor.stale")}
                  </span>
                )}

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => void refresh()}
                  disabled={loading}
                  aria-label={t("resourceMonitor.refresh")}
                  title={t("resourceMonitor.refresh")}
                >
                  <RefreshCw className={cn("size-3", loading && "animate-spin")} />
                </Button>

                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className="-mr-1"
                        aria-label={t("resourceMonitor.moreActions")}
                        title={t("resourceMonitor.moreActions")}
                      />
                    }
                  >
                    <MoreHorizontal className="size-3.5" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    sideOffset={4}
                    positionerClassName="z-[75]"
                    className="w-max min-w-48"
                  >
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={!snapshot || snapshot.gateway.totals.live_session_count === 0}
                      onClick={() => {
                        const count = snapshot?.gateway.totals.live_session_count ?? 0;
                        setConfirmAction({
                          kind: "bulk",
                          title: t("resourceMonitor.confirmStopAllSessionsTitle", { count }),
                          description: t("resourceMonitor.confirmStopAllSessionsDesc"),
                          confirmLabel: t("resourceMonitor.stopAllSessions"),
                          run: async () => {
                            await stopAllAgentSessions();
                            await refresh();
                          },
                        });
                      }}
                    >
                      <Square className="size-3.5" />
                      {t("resourceMonitor.stopAllSessionsMenu")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={!snapshot || snapshot.gateway.totals.live_lsp_count === 0}
                      onClick={() => {
                        const count = snapshot?.gateway.totals.live_lsp_count ?? 0;
                        setConfirmAction({
                          kind: "bulk",
                          title: t("resourceMonitor.confirmStopAllLspTitle", { count }),
                          description: t("resourceMonitor.confirmStopAllLspDesc"),
                          confirmLabel: t("resourceMonitor.stopAllLsp"),
                          run: async () => {
                            await stopAllLspServers();
                            await refresh();
                          },
                        });
                      }}
                    >
                      <Code2 className="size-3.5" />
                      {t("resourceMonitor.stopAllLspMenu")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            {/* Unreachable banner */}
            {daemonUnreachable && (
              <div className="flex items-start gap-2 border-b border-border bg-amber-500/10 px-3 py-2 text-[11px] text-foreground">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{t("resourceMonitor.daemonUnreachable")}</div>
                  <div className="text-muted-foreground">
                    {error || t("resourceMonitor.daemonUnreachableHint")}
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => void refresh()}
                  disabled={loading}
                >
                  {t("resourceMonitor.retry")}
                </Button>
              </div>
            )}

            {/* Tab 1: Resources */}
            <TabsContent
              value="resources"
              className="flex min-h-0 flex-1 flex-col data-hidden:hidden"
            >
              {snapshot && <MemorySummaryCard snapshot={snapshot} />}

              {snapshot && (
                <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-3 text-[11px] text-muted-foreground">
                  <div className="flex min-w-0 flex-1">
                    <SortColumnButton
                      active={sortOption === "name"}
                      label={t("resourceMonitor.columns.name")}
                      arrowFirst={false}
                      onClick={() => setSortOption("name")}
                    />
                  </div>
                  <div className={METRICS_GROUP_CLASS}>
                    <SortColumnButton
                      className={CPU_COL_CLASS}
                      active={sortOption === "cpu"}
                      label={t("resourceMonitor.columns.cpu")}
                      onClick={() => setSortOption("cpu")}
                    />
                    <SortColumnButton
                      className={MEM_COL_CLASS}
                      active={sortOption === "memory"}
                      label={memColumnLabel}
                      onClick={() => setSortOption("memory")}
                    />
                  </div>
                </div>
              )}

              <div className="min-h-0 flex-1 overflow-y-auto px-1 py-1">
                {snapshot ? (
                  <>
                    {sortedWorkspaces.map((ws) => (
                      <WorkspaceTreeSection
                        key={ws.workspace_id}
                        workspace={ws}
                        sortOption={sortOption}
                        collapsed={collapsedWorkspaces.has(ws.workspace_id)}
                        stoppingKeys={stoppingKeys}
                        onToggle={toggleWorkspace}
                        onOpenWorkspace={handleOpenWorkspace}
                        onOpenSession={handleOpenSession}
                        onStopSession={requestStopSession}
                        onStopLsp={requestStopLsp}
                      />
                    ))}

                    {sortedMcpServers.length > 0 && (
                      <div>
                        <div
                          className={cn(ROW_BASE_CLASS, "cursor-pointer")}
                          onClick={() => setMcpCollapsed((v) => !v)}
                        >
                          <TreeLabel
                            level={0}
                            icon={
                              mcpCollapsed ? (
                                <ChevronRight className="size-3" />
                              ) : (
                                <ChevronDown className="size-3" />
                              )
                            }
                          >
                            <span className="min-w-0 flex-1 truncate font-medium text-muted-foreground">
                              {t("resourceMonitor.sharedMcpServers")}
                            </span>
                          </TreeLabel>
                          <MetricCells
                            cpu={snapshot.gateway.totals.mcp_cpu}
                            memory={snapshot.gateway.totals.mcp_memory}
                          />
                        </div>
                        {!mcpCollapsed &&
                          sortedMcpServers.map((srv) => {
                            const key = `mcp:${srv.server_id}`;
                            const isStopping = stoppingKeys.has(key);
                            return (
                              <div
                                key={srv.server_id}
                                className={ROW_BASE_CLASS}
                                title={`${srv.name || srv.server_id}${srv.pid ? ` · PID ${srv.pid}` : ""}`}
                              >
                                <TreeLabel level={1} icon={<Plug className="size-3 shrink-0" />}>
                                  <span className="min-w-0 flex-1 truncate">
                                    {srv.name || srv.server_id}
                                  </span>
                                  {srv.session_count > 0 && (
                                    <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                                      {t("resourceMonitor.mcpSessionsBadge", {
                                        count: srv.session_count,
                                      })}
                                    </span>
                                  )}
                                </TreeLabel>
                                <MetricCells
                                  cpu={srv.cpu}
                                  memory={srv.memory}
                                  secondary
                                  action={
                                    <button
                                      type="button"
                                      disabled={isStopping}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        requestStopMcp(srv);
                                      }}
                                      className={ICON_ACTION_CLASS}
                                      aria-label={t("resourceMonitor.stopNamed", {
                                        name: srv.name || srv.server_id,
                                      })}
                                      title={t("resourceMonitor.stopMcpHint")}
                                    >
                                      {isStopping ? (
                                        <Loader2 className="size-3 animate-spin" />
                                      ) : (
                                        <X className="size-3" />
                                      )}
                                    </button>
                                  }
                                />
                              </div>
                            );
                          })}
                      </div>
                    )}

                    {snapshot.browser && (
                      <div>
                        <div
                          className={cn(ROW_BASE_CLASS, "cursor-pointer")}
                          onClick={() => setBrowserCollapsed((v) => !v)}
                        >
                          <TreeLabel
                            level={0}
                            icon={
                              sortedBrowserTabs.length > 0 ? (
                                browserCollapsed ? (
                                  <ChevronRight className="size-3" />
                                ) : (
                                  <ChevronDown className="size-3" />
                                )
                              ) : (
                                <Globe className="size-3" />
                              )
                            }
                          >
                            <span className="min-w-0 flex-1 truncate font-medium text-muted-foreground">
                              {t("resourceMonitor.browserTabs")}
                            </span>
                          </TreeLabel>
                          <MetricCells
                            cpu={snapshot.browser.cpu}
                            memory={snapshot.browser.memory}
                          />
                        </div>
                        {!browserCollapsed &&
                          sortedBrowserTabs.map((tab) => {
                            const label = tab.title.trim() || tab.url || tab.tabId;
                            const key = `browser:${tab.tabId}`;
                            const isStopping = stoppingKeys.has(key);
                            return (
                              <div
                                key={tab.tabId}
                                className={cn(ROW_BASE_CLASS, "cursor-pointer")}
                                onClick={() => handleOpenBrowserTab(tab.tabId)}
                                title={tab.url || label}
                              >
                                <TreeLabel level={1} icon={<Globe className="size-3 shrink-0" />}>
                                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                                    {label}
                                  </span>
                                </TreeLabel>
                                <MetricCells
                                  cpu={tab.cpu}
                                  memory={tab.memory}
                                  secondary
                                  action={
                                    <button
                                      type="button"
                                      disabled={isStopping}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void executeStopRow({
                                          key,
                                          kind: "browser",
                                          id: tab.tabId,
                                          title: label,
                                          subtitle: tab.url,
                                          workspaceId: null,
                                          workspaceName: null,
                                          pid: tab.pid,
                                          processCount: tab.pid ? 1 : 0,
                                          cpu: tab.cpu,
                                          memory: tab.memory,
                                          busy: tab.active,
                                        });
                                      }}
                                      className={ICON_ACTION_CLASS}
                                      aria-label={t("resourceMonitor.closeBrowserTab", {
                                        name: label,
                                      })}
                                      title={t("resourceMonitor.closeBrowserTabHint")}
                                    >
                                      {isStopping ? (
                                        <Loader2 className="size-3 animate-spin" />
                                      ) : (
                                        <X className="size-3" />
                                      )}
                                    </button>
                                  }
                                />
                              </div>
                            );
                          })}
                      </div>
                    )}

                    <AutonomicsAppRows
                      snapshot={snapshot}
                      collapsed={appCollapsed}
                      onToggle={() => setAppCollapsed((v) => !v)}
                    />

                    {noWorkloadsRunning && (
                      <p className="px-2 py-1.5 text-[11px] text-muted-foreground">
                        {t("resourceMonitor.noWorkspacesRunning")}
                      </p>
                    )}
                  </>
                ) : (
                  !daemonUnreachable && (
                    <div
                      role="status"
                      className="flex h-7 items-center px-2 text-xs text-muted-foreground"
                    >
                      {t("resourceMonitor.loading")}
                    </div>
                  )
                )}
              </div>

              {snapshot && snapshot.gateway.totals.unmeasured_count > 0 && (
                <div className="shrink-0 border-t border-border px-3 py-1.5 text-[11px] tabular-nums text-muted-foreground">
                  {t("resourceMonitor.unmeasuredProcesses", {
                    count: snapshot.gateway.totals.unmeasured_count,
                  })}
                </div>
              )}
            </TabsContent>

            {/* Tab 2: Processes */}
            <TabsContent
              value="processes"
              className="flex min-h-0 flex-1 flex-col data-hidden:hidden"
            >
              <ProcessesTabBody
                snapshot={snapshot}
                observedAt={observedAt}
                stoppingKeys={stoppingKeys}
                onOpenRow={handleOpenRow}
                onStopRow={requestStopRow}
                onStopRows={requestStopRows}
              />
            </TabsContent>
          </Tabs>
        </PopoverContent>
      </Popover>

      <Dialog
        open={confirmAction !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !confirmBusy) setConfirmAction(null);
        }}
      >
        <DialogContent
          className="z-[80] sm:max-w-md"
          overlayClassName="z-[80]"
          showCloseButton={!confirmBusy}
        >
          <DialogHeader>
            <DialogTitle className="text-sm">{confirmAction?.title}</DialogTitle>
            <DialogDescription className="text-xs">
              {confirmAction?.description}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={confirmBusy}
              onClick={() => setConfirmAction(null)}
            >
              {t("resourceMonitor.cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={confirmBusy}
              onClick={() => void handleRunConfirm()}
            >
              {confirmBusy && <Loader2 className="mr-1 size-3.5 animate-spin" />}
              {confirmBusy ? t("resourceMonitor.stopping") : confirmAction?.confirmLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

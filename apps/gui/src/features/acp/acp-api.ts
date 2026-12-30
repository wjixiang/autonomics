import type { PromptFileMention } from "@/types";
import { GatewayHttpError, gatewayRequest, gatewayRequestOptional, webApiPath } from "@/gateway";
import { readSseJson } from "@/gateway-stream";
import type {
  AcpPromptAttachment,
  AcpPromptReceipt,
  AcpSystemSkill,
  AcpSystemSkillPreview,
  AcpSystemSkillRequest,
  AcpSystemSkillState,
  AdapterReleaseCheck,
  AdapterVersionState,
  AvailableCommand,
  ConfigOption,
  CreateSessionRequest,
  DiscoveredMcpServer,
  DiscoverHarnessesResult,
  HarnessConfig,
  HarnessInput,
  HarnessPreset,
  ManagedSkillInstall,
  McpAccessMode,
  McpHostList,
  McpInstallRequest,
  McpInstallStarted,
  McpInstallStatus,
  McpProbeReport,
  McpServerDetails,
  McpServerInput,
  McpServerView,
  McpSignInProgress,
  McpWorkspaces,
  PermissionDecision,
  PermissionMode,
  ProbeResult,
  PromptTaskOptions,
  QueuedPrompt,
  NativeCliOffer,
  PackageRunner,
  RunnerOffer,
  RunnerStatus,
  RegistryAgentEntry,
  RuntimeAcpConfig,
  RuntimeMcpConfig,
  SessionDetail,
  SessionMcpView,
  SessionModelsState,
  SessionModesState,
  SessionSummary,
  StoredSessionEvent,
  SkillCandidate,
  SkillChange,
  SkillChangeResult,
  SkillDiscoveryResult,
  SkillInventoryItem,
  SkillInstallOutcome,
  SkillInstallSource,
  SkillManagementPreview,
  SkillManagementRequest,
  SkillPlan,
  SkillUpdate,
  BulkSkillAdoptionItem,
  BulkSkillAdoptionPreview,
  BulkSkillAdoptionResult,
  SkillProviderView,
  ForkSessionRequest,
  RewindCheckpointStatus,
  RewindSessionRequest,
  RewindSessionResponse,
  UpdateSessionRequest,
  AccountUsageState,
  SaveUsageCredentialFields,
  UpdateUsagePreferencesRequest,
  UsageProviderId,
  WikiDistillationConfig,
  WikiDistillationRecord,
} from "./acp-types";

export function fetchAcpRunners(): Promise<RunnerStatus[]> {
  return gatewayRequest("GET", "/acp/runners");
}

export function checkAcpRunner(runner: PackageRunner): Promise<RunnerOffer> {
  return gatewayRequest("POST", `/acp/runners/${runner}/check`);
}

export function installAcpRunner(runner: PackageRunner, revision: number, version: string): Promise<RunnerStatus> {
  return gatewayRequest("POST", `/acp/runners/${runner}/install`, { revision, version });
}

export function restoreAcpRunner(runner: PackageRunner, revision: number): Promise<RunnerStatus> {
  return gatewayRequest("POST", `/acp/runners/${runner}/restore`, { revision });
}

export function checkAcpNativeCli(id: string, harnessId?: string): Promise<NativeCliOffer> {
  return gatewayRequest("POST", `/acp/native/${encodeURIComponent(id)}/check`, {
    harness_id: harnessId,
  });
}

export function deployAcpNativeCli(
  id: string,
  offer: NativeCliOffer,
  harness?: HarnessConfig,
): Promise<HarnessConfig> {
  return gatewayRequest("POST", `/acp/native/${encodeURIComponent(id)}/deploy`, {
    version: offer.version,
    digest: offer.digest,
    harness_id: harness?.id,
    revision: harness?.launch_revision,
  });
}

export function fetchAcpPresets(): Promise<HarnessPreset[]> {
  return gatewayRequest("GET", "/acp/presets");
}

export function fetchAcpRegistry(refresh = false): Promise<RegistryAgentEntry[]> {
  return gatewayRequest("GET", refresh ? "/acp/registry?refresh=true" : "/acp/registry");
}

export function deployAcpRegistryHarness(
  entry: RegistryAgentEntry,
  existing?: HarnessConfig,
): Promise<HarnessConfig> {
  return gatewayRequest("POST", `/acp/registry/${encodeURIComponent(entry.id)}/deploy`, {
    version: entry.version,
    harness_id: existing?.id,
    revision: existing?.launch_revision,
  });
}

export function fetchAcpHarnesses(): Promise<HarnessConfig[]> {
  return gatewayRequest("GET", "/acp/harnesses");
}

export function discoverAcpHarnesses(): Promise<DiscoverHarnessesResult> {
  return gatewayRequest("POST", "/acp/harnesses/discover");
}

export function createAcpHarness(input: HarnessInput): Promise<HarnessConfig> {
  return gatewayRequest("POST", "/acp/harnesses", input);
}

export function updateAcpHarness(
  id: string,
  input: HarnessInput,
  revision?: number,
): Promise<HarnessConfig> {
  const query = revision === undefined ? "" : `?revision=${revision}`;
  return gatewayRequest("PUT", `/acp/harnesses/${encodeURIComponent(id)}${query}`, input);
}

function adapterVersionPath(id: string): string {
  return `/acp/harnesses/${encodeURIComponent(id)}/version`;
}

export function fetchAcpAdapterVersion(id: string): Promise<AdapterVersionState> {
  return gatewayRequest("GET", adapterVersionPath(id));
}

export function checkAcpAdapterVersion(id: string): Promise<AdapterReleaseCheck> {
  return gatewayRequest("POST", `${adapterVersionPath(id)}/check`);
}

export function applyAcpAdapterVersion(
  id: string,
  revision: number,
  version: string,
  deploy = false,
): Promise<AdapterVersionState> {
  return gatewayRequest("PUT", adapterVersionPath(id), { revision, version, deploy });
}

export function restoreAcpAdapterVersion(
  id: string,
  revision: number,
): Promise<AdapterVersionState> {
  return gatewayRequest("POST", `${adapterVersionPath(id)}/restore`, { revision });
}

export function restoreAcpBinaryDeployment(id: string, revision: number): Promise<HarnessConfig> {
  return gatewayRequest("POST", `/acp/harnesses/${encodeURIComponent(id)}/deployment/restore`, { revision });
}

export function deleteAcpHarness(id: string): Promise<void> {
  return gatewayRequest("DELETE", `/acp/harnesses/${encodeURIComponent(id)}`);
}

export function probeAcpHarness(id: string): Promise<ProbeResult> {
  return gatewayRequest("POST", `/acp/harnesses/${encodeURIComponent(id)}/probe`);
}

export function probeAcpDraft(input: HarnessInput): Promise<ProbeResult> {
  return gatewayRequest("POST", "/acp/probe", input);
}

export function fetchAcpSessions(includeArchived = false): Promise<SessionSummary[]> {
  return gatewayRequest(
    "GET",
    includeArchived ? "/acp/sessions?include_archived=true" : "/acp/sessions",
  );
}

export function createAcpSession(req: CreateSessionRequest): Promise<SessionDetail> {
  return gatewayRequest("POST", "/acp/sessions", req);
}

export function fetchAcpSession(id: string): Promise<SessionDetail> {
  return gatewayRequest("GET", `/acp/sessions/${encodeURIComponent(id)}`);
}

/** Fetch only the requested kinds from one turn, including updates split across pages. */
async function fetchTurnEvents(
  workspaceId: string, sessionId: string, turnId: string, signal: AbortSignal, kinds: string[],
): Promise<StoredSessionEvent[] | null> {
  const query = new URLSearchParams({ turn_id: turnId, kinds: kinds.join(","), limit: "200" });
  const pages: StoredSessionEvent[][] = [];
  let before = Infinity;
  for (;;) {
    const page = await gatewayRequestOptional<{
      session_id: string; workspace_id?: string; events: StoredSessionEvent[]; skipped_older_events: number;
    }>(`/acp/sessions/${encodeURIComponent(sessionId)}/events?${query}`, signal);
    if (!page || page.session_id !== sessionId || page.workspace_id !== workspaceId) return null;
    pages.push(page.events.filter(event =>
      event.session_id === sessionId && event.turn_id === turnId && kinds.includes(event.kind)));
    if (!page.skipped_older_events) return pages.reverse().flat();
    const first = page.events[0]?.seq;
    if (!(first < before)) throw new Error("ACP event pagination did not advance");
    before = first;
    query.set("before_seq", String(first));
  }
}

export function fetchAcpTurnToolEvents(workspaceId: string, sessionId: string, turnId: string, signal: AbortSignal) {
  return fetchTurnEvents(workspaceId, sessionId, turnId, signal, ["tool_call"]);
}

export async function fetchAcpTurnMessages(workspaceId: string, sessionId: string, turnId: string, signal: AbortSignal) {
  const events = await fetchTurnEvents(workspaceId, sessionId, turnId, signal, ["user_prompt", "assistant_message"]);
  const prompt = events?.find(event => event.kind === "user_prompt")?.payload?.text;
  if (!events || typeof prompt !== "string") return null;
  const reply = events.filter(event => event.kind === "assistant_message" && typeof event.payload?.text === "string")
    .map(event => event.payload.text).join("\n\n");
  return { prompt, reply };
}

export function updateAcpSession(id: string, req: UpdateSessionRequest): Promise<SessionSummary> {
  return gatewayRequest("PATCH", `/acp/sessions/${encodeURIComponent(id)}`, req);
}

export function renameAcpSession(id: string, title: string): Promise<SessionSummary> {
  return updateAcpSession(id, { title });
}

export function archiveAcpSession(id: string, archived: boolean): Promise<SessionSummary> {
  return updateAcpSession(id, { archived });
}

export function deleteAcpSession(id: string): Promise<void> {
  return gatewayRequest("DELETE", `/acp/sessions/${encodeURIComponent(id)}`);
}

export function startAcpSession(id: string): Promise<SessionDetail> {
  return gatewayRequest("POST", `/acp/sessions/${encodeURIComponent(id)}/start`);
}

export function forkAcpSession(
  id: string,
  req: ForkSessionRequest = {},
): Promise<SessionDetail> {
  return gatewayRequest("POST", `/acp/sessions/${encodeURIComponent(id)}/fork`, req);
}

export function distillAcpSession(
  id: string,
  force = false,
): Promise<WikiDistillationRecord> {
  return gatewayRequest("POST", `/acp/sessions/${encodeURIComponent(id)}/distill`, { force });
}

export function fetchAcpSessionDistillations(id: string): Promise<WikiDistillationRecord[]> {
  return gatewayRequest("GET", `/acp/sessions/${encodeURIComponent(id)}/distillations`);
}

export async function fetchWikiDistillationConfig(): Promise<WikiDistillationConfig> {
  const section = (await gatewayRequest("GET", "/config/wiki.distillation")) as {
    values: Record<string, unknown>;
  };
  return {
    enabled: Boolean(section.values.enabled ?? true),
    idle_threshold_secs: Number(section.values.idle_threshold_secs ?? 600),
    min_turns_since_last: Number(section.values.min_turns_since_last ?? 1),
    cooldown_secs: Number(section.values.cooldown_secs ?? 300),
    max_concurrent: Number(section.values.max_concurrent ?? 1),
    default_tags: String(section.values.default_tags ?? "experience,distilled"),
    prompt_template: String(section.values.prompt_template ?? ""),
  };
}

export async function updateWikiDistillationConfig(
  patch: Partial<WikiDistillationConfig>,
): Promise<WikiDistillationConfig> {
  await gatewayRequest("PUT", "/config/wiki.distillation", patch);
  return fetchWikiDistillationConfig();
}

/** Switch a chat to another harness. The transcript stays; the incoming
 *  harness gets the earlier conversation as context on the next prompt. */
export function handoffAcpSession(
  id: string,
  harnessId: string,
  /** Hand off through a finished response into a new chat, instead of
   *  moving the whole chat. */
  through?: { through_seq?: number; through_turn_id?: string },
): Promise<SessionDetail> {
  return gatewayRequest("POST", `/acp/sessions/${encodeURIComponent(id)}/handoff`, {
    harness_id: harnessId,
    ...through,
  });
}

/** Check whether a saved workspace file snapshot is available to restore when
 *  rewinding the session to `seq`. */
export function checkAcpRewindCheckpoint(
  id: string,
  seq: number,
  signal?: AbortSignal,
): Promise<RewindCheckpointStatus> {
  return gatewayRequest(
    "GET",
    `/acp/sessions/${encodeURIComponent(id)}/rewind-checkpoint?seq=${encodeURIComponent(String(seq))}`,
    undefined,
    { signal },
  );
}

/** Rewind a chat to before `req.seq`, discarding that message and everything
 *  after it and optionally restoring workspace files from the turn snapshot. */
export function rewindAcpSession(
  id: string,
  req: RewindSessionRequest,
): Promise<RewindSessionResponse> {
  return gatewayRequest("POST", `/acp/sessions/${encodeURIComponent(id)}/rewind`, req);
}

export type AcpCompletion = {
  harness_id: string;
  text: string;
  stop_reason: "end_turn" | "max_tokens";
};

/** One text-only turn without chat history. Check stop_reason before using a draft. */
export function completeAcp(
  prompt: string,
  options: { harnessId?: string; signal?: AbortSignal } = {},
): Promise<AcpCompletion> {
  return gatewayRequest("POST", "/acp/complete", { prompt, harness_id: options.harnessId }, { signal: options.signal });
}

export async function* askAcpSideQuestion(
  sessionId: string, question: string, signal: AbortSignal,
): AsyncGenerator<string> {
  const response = await fetch(webApiPath(`/acp/sessions/${encodeURIComponent(sessionId)}/btw`), {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ question, stream: true }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new GatewayHttpError(response.status, payload?.error ?? response.statusText);
  }
  // Older gateways ignore the stream flag and return the complete answer.
  if (response.headers.get("content-type")?.includes("application/json")) {
    const { answer } = await response.json();
    if (typeof answer !== "string" || !answer.trim()) throw new Error("Invalid side question answer");
    yield answer;
    return;
  }
  if (!response.body) throw new Error("Missing side question stream");
  for await (const frame of readSseJson(response.body)) {
    if (frame && typeof frame === "object") {
      if ("error" in frame && typeof frame.error === "string") throw new Error(frame.error);
      if ("done" in frame && frame.done === true) return;
      if ("delta" in frame && typeof frame.delta === "string") {
        yield frame.delta;
        continue;
      }
    }
    throw new Error("Invalid side question event");
  }
  throw new Error("Side question stream ended unexpectedly");
}

export function sendAcpPrompt(
  id: string,
  text: string,
  attachments: AcpPromptAttachment[] = [],
  scheduledAt?: number,
  fileMentions?: PromptFileMention[],
  taskOptions?: PromptTaskOptions,
): Promise<AcpPromptReceipt> {
  return gatewayRequest("POST", `/acp/sessions/${encodeURIComponent(id)}/prompt`, {
    text, attachments, scheduled_at: scheduledAt, ...taskOptions,
    file_mentions: fileMentions?.length ? fileMentions : undefined,
  });
}

export function updateAcpQueuedPromptApi(
  id: string,
  turnId: string,
  text: string,
): Promise<QueuedPrompt[]> {
  return gatewayRequest(
    "PATCH",
    `/acp/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(turnId)}`,
    { text },
  );
}

export function deleteAcpQueuedPromptApi(
  id: string,
  turnId: string,
): Promise<QueuedPrompt[]> {
  return gatewayRequest(
    "DELETE",
    `/acp/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(turnId)}`,
  );
}

export function reorderAcpQueuedPromptsApi(
  id: string,
  ids: string[],
): Promise<QueuedPrompt[]> {
  return gatewayRequest(
    "PUT",
    `/acp/sessions/${encodeURIComponent(id)}/queue/reorder`,
    { ids },
  );
}

export function steerAcpQueuedPromptApi(
  id: string,
  turnId: string,
): Promise<QueuedPrompt[]> {
  return gatewayRequest(
    "POST",
    `/acp/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(turnId)}/steer`,
  );
}

export function cancelAcpTurn(id: string): Promise<void> {
  return gatewayRequest("POST", `/acp/sessions/${encodeURIComponent(id)}/cancel`);
}

export function stopAcpSession(id: string): Promise<SessionSummary> {
  return gatewayRequest("POST", `/acp/sessions/${encodeURIComponent(id)}/stop`);
}

export function respondAcpPermission(
  sessionId: string,
  requestId: string,
  decision: PermissionDecision,
): Promise<void> {
  return gatewayRequest(
    "POST",
    `/acp/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
    decision,
  );
}

export function setAcpConfigOption(
  sessionId: string,
  configId: string,
  value: string,
): Promise<ConfigOption[]> {
  return gatewayRequest("PUT", `/acp/sessions/${encodeURIComponent(sessionId)}/config`, {
    config_id: configId,
    value,
  });
}

export function setAcpMode(sessionId: string, modeId: string): Promise<SessionModesState> {
  return gatewayRequest("PUT", `/acp/sessions/${encodeURIComponent(sessionId)}/mode`, {
    mode_id: modeId,
  });
}

export function setAcpModel(sessionId: string, modelId: string): Promise<SessionModelsState> {
  return gatewayRequest("PUT", `/acp/sessions/${encodeURIComponent(sessionId)}/model`, {
    model_id: modelId,
  });
}

// ---------------------------------------------------------------------------
// Session MCP, Restart & Commands
// ---------------------------------------------------------------------------

export function fetchAcpSessionMcp(sessionId: string): Promise<SessionMcpView> {
  return gatewayRequest("GET", `/acp/sessions/${encodeURIComponent(sessionId)}/mcp`);
}

export function restartAcpSession(sessionId: string): Promise<SessionDetail> {
  return gatewayRequest("POST", `/acp/sessions/${encodeURIComponent(sessionId)}/restart`);
}

export function fetchAcpSessionCommands(
  sessionId: string,
  probe = false,
): Promise<AvailableCommand[]> {
  const qs = probe ? "?probe=true" : "";
  return gatewayRequest("GET", `/acp/sessions/${encodeURIComponent(sessionId)}/commands${qs}`);
}

// ---------------------------------------------------------------------------
// Host MCP Registry
// ---------------------------------------------------------------------------

export function fetchAcpMcpServers(): Promise<McpHostList> {
  return gatewayRequest("GET", "/acp/mcp/servers");
}

export async function fetchRuntimeAcpConfig(): Promise<RuntimeAcpConfig> {
  const section = (await gatewayRequest("GET", "/config/runtime.acp")) as {
    values?: Record<string, unknown>;
  };
  const raw = String(section?.values?.default_permission_mode ?? "ask");
  const mode: PermissionMode =
    raw === "auto_allow_workspace" || raw === "auto_allow_all" ? raw : "ask";
  const access = section?.values?.lsp_access ?? "editor";
  return {
    default_harness_id: String(section?.values?.default_harness_id ?? ""),
    default_permission_mode: mode,
    lsp_access: access === "editor" || access === "editor_and_agent" ? access : "disabled",
  };
}

export async function updateRuntimeAcpConfig(
  patch: Partial<RuntimeAcpConfig>,
): Promise<RuntimeAcpConfig> {
  await gatewayRequest("PUT", "/config/runtime.acp", patch);
  return fetchRuntimeAcpConfig();
}

export async function fetchRuntimeMcpConfig(): Promise<RuntimeMcpConfig> {
  const section = (await gatewayRequest("GET", "/config/runtime.mcp")) as {
    values: Record<string, unknown>;
  };
  const rawMode = section.values.access_mode ?? "curate";
  const access_mode: McpAccessMode =
    rawMode === "curate" || rawMode === "full" ? rawMode : "read_only";
  return {
    access_mode,
    enable_wiki_write: Boolean(section.values.enable_wiki_write ?? true),
    enable_bib_write: Boolean(section.values.enable_bib_write ?? true),
    enable_host_mcp_write: Boolean(section.values.enable_host_mcp_write ?? false),
    max_body_mb: Number(section.values.max_body_mb ?? 64),
    recommend_skills: Boolean(section.values.recommend_skills ?? true),
    recommend_wiki: Boolean(section.values.recommend_wiki ?? true),
    show_recommendation_status: Boolean(section.values.show_recommendation_status ?? true),
  };
}

export async function updateRuntimeMcpConfig(
  patch: Partial<RuntimeMcpConfig>,
): Promise<RuntimeMcpConfig> {
  await gatewayRequest("PUT", "/config/runtime.mcp", patch);
  return fetchRuntimeMcpConfig();
}

export function addAcpMcpServers(req: {
  servers: McpServerInput[];
  name_given?: boolean;
  workspaces?: McpWorkspaces;
  agents_off?: string[];
}): Promise<McpServerView[]> {
  return gatewayRequest("POST", "/acp/mcp/servers", req);
}

export function importAcpMcpPaste(text: string, name?: string): Promise<McpServerView[]> {
  return gatewayRequest("POST", "/acp/mcp/servers/import-paste", {
    text,
    ...(name ? { name } : {}),
  });
}

export function startAcpMcpInstall(req: McpInstallRequest): Promise<McpInstallStarted> {
  return gatewayRequest("POST", "/acp/mcp/install-via-acp", req);
}

export function fetchAcpMcpInstallStatus(sessionId: string): Promise<McpInstallStatus> {
  return gatewayRequest("GET", `/acp/mcp/install-sessions/${encodeURIComponent(sessionId)}`);
}

export function fetchDiscoveredAcpMcpServers(): Promise<DiscoveredMcpServer[]> {
  return gatewayRequest("GET", "/acp/mcp/servers/discovered");
}

export function importDiscoveredAcpMcpServer(key: string): Promise<McpServerView> {
  return gatewayRequest("POST", "/acp/mcp/servers/import-discovered", { key });
}

export function fetchAcpMcpServerDetails(id: string): Promise<McpServerDetails> {
  return gatewayRequest("GET", `/acp/mcp/servers/${encodeURIComponent(id)}`);
}

export function updateAcpMcpServer(
  id: string,
  version: string,
  input: McpServerInput,
): Promise<McpServerView> {
  return gatewayRequest("PUT", `/acp/mcp/servers/${encodeURIComponent(id)}`, {
    version,
    input,
  });
}

export function deleteAcpMcpServer(id: string): Promise<void> {
  return gatewayRequest("DELETE", `/acp/mcp/servers/${encodeURIComponent(id)}`);
}

export function setAcpMcpEnabled(id: string, enabled: boolean): Promise<McpServerView> {
  return gatewayRequest("PUT", `/acp/mcp/servers/${encodeURIComponent(id)}/enabled`, { enabled });
}

export function setAcpMcpSharedProcess(id: string, enabled: boolean): Promise<McpServerView> {
  return gatewayRequest("PUT", `/acp/mcp/servers/${encodeURIComponent(id)}/shared-process`, {
    enabled,
  });
}

export function setAcpMcpAgentEnabled(
  id: string,
  agent: string,
  enabled: boolean,
): Promise<McpServerView> {
  return gatewayRequest(
    "PUT",
    `/acp/mcp/servers/${encodeURIComponent(id)}/agents/${encodeURIComponent(agent)}`,
    { enabled },
  );
}

export function setAcpMcpWorkspaces(
  id: string,
  workspaces: McpWorkspaces,
  base?: McpWorkspaces,
): Promise<McpServerView> {
  return gatewayRequest("PUT", `/acp/mcp/servers/${encodeURIComponent(id)}/workspaces`, {
    workspaces,
    ...(base ? { base } : {}),
  });
}

export function probeAcpMcpServer(id: string): Promise<McpProbeReport> {
  return gatewayRequest("POST", `/acp/mcp/servers/${encodeURIComponent(id)}/probe`);
}

export function startAcpMcpSignIn(id: string): Promise<McpSignInProgress> {
  return gatewayRequest("POST", `/acp/mcp/servers/${encodeURIComponent(id)}/sign-in`, {});
}

export function fetchAcpMcpSignInProgress(id: string): Promise<McpSignInProgress> {
  return gatewayRequest("GET", `/acp/mcp/servers/${encodeURIComponent(id)}/sign-in`);
}

export function completeAcpMcpSignInCallback(
  id: string,
  pasted: string,
): Promise<McpServerView> {
  return gatewayRequest("POST", `/acp/mcp/servers/${encodeURIComponent(id)}/sign-in/callback`, {
    pasted,
  });
}

export function signOutAcpMcpServer(id: string): Promise<McpServerView> {
  return gatewayRequest("POST", `/acp/mcp/servers/${encodeURIComponent(id)}/sign-out`);
}

export function setAcpMcpFileSyncConsent(
  agent: string,
  enabled: boolean,
): Promise<Record<string, boolean>> {
  return gatewayRequest("PUT", `/acp/mcp/file-sync/${encodeURIComponent(agent)}`, { enabled });
}

// ---------------------------------------------------------------------------
// Skills Discovery & Transactional Install
// ---------------------------------------------------------------------------

export function fetchAcpSkills(opts?: {
  cwd?: string;
  preset?: string;
  refresh?: boolean;
}): Promise<SkillDiscoveryResult> {
  const params = new URLSearchParams();
  if (opts?.cwd) params.set("cwd", opts.cwd);
  if (opts?.preset) params.set("preset", opts.preset);
  if (opts?.refresh) params.set("refresh", "true");
  const qs = params.toString();
  return gatewayRequest("GET", qs ? `/acp/skills?${qs}` : "/acp/skills");
}

export function fetchAcpSkillProviders(): Promise<SkillProviderView[]> {
  return gatewayRequest("GET", "/acp/skills/providers");
}

export function fetchInstalledAcpSkills(): Promise<ManagedSkillInstall[]> {
  return gatewayRequest("GET", "/acp/skills/installed");
}

export function fetchAcpSkillInventory(name?: string, signal?: AbortSignal): Promise<SkillInventoryItem[]> {
  const query = name ? "?name=" + encodeURIComponent(name) : "";
  return gatewayRequest("GET", "/acp/skills/inventory" + query, undefined, { signal });
}

export function fetchAcpSkillFile(name: string, revision: string | undefined, file: string, signal: AbortSignal): Promise<{ content: string | null }> {
  const query = new URLSearchParams({ name, file });
  if (revision) query.set("revision", revision);
  return gatewayRequest("GET", "/acp/skills/inventory/file?" + query, undefined, { signal });
}

export function fetchAcpDiscoveredSkillManifest(id: string, context: { cwd?: string; preset?: string }, signal: AbortSignal): Promise<{ content: string | null }> {
  const query = new URLSearchParams({ id });
  if (context.cwd) query.set("cwd", context.cwd);
  if (context.preset) query.set("preset", context.preset);
  return gatewayRequest("GET", "/acp/skills/discovered/manifest?" + query, undefined, { signal });
}

export function resolveAcpSkills(source: SkillInstallSource, signal: AbortSignal): Promise<SkillCandidate[]> {
  return gatewayRequest("POST", "/acp/skills/resolve", { source }, { signal });
}

export function checkAcpSkillUpdates(names: string[], signal: AbortSignal): Promise<SkillUpdate[]> {
  return gatewayRequest("POST", "/acp/skills/resolve", { names }, { signal });
}

export function previewAcpSkills(items: SkillChange[], signal: AbortSignal): Promise<SkillPlan> {
  return gatewayRequest("POST", "/acp/skills/preview", { items }, { signal });
}

export function applyAcpSkills(plan_id: string, names: string[]): Promise<SkillChangeResult> {
  return gatewayRequest("POST", "/acp/skills/apply", { plan_id, names });
}

export function previewAcpSkillManagement(request: SkillManagementRequest): Promise<SkillManagementPreview> {
  return gatewayRequest("POST", "/acp/skills/managed/preview", request);
}

export function applyAcpSkillManagement(
  request: SkillManagementRequest,
  preview: SkillManagementPreview,
): Promise<ManagedSkillInstall> {
  return gatewayRequest("POST", "/acp/skills/managed/apply", { ...request, preview });
}

export function previewAcpBulkSkillAdoption(signal?: AbortSignal): Promise<BulkSkillAdoptionPreview> {
  return gatewayRequest("POST", "/acp/skills/managed/bulk/preview", undefined, { signal });
}

export function applyAcpBulkSkillAdoption(items: BulkSkillAdoptionItem[]): Promise<BulkSkillAdoptionResult> {
  return gatewayRequest("POST", "/acp/skills/managed/bulk/apply", { items });
}

export function fetchAcpSystemSkills(signal?: AbortSignal): Promise<AcpSystemSkill[]> {
  return gatewayRequest("GET", "/acp/skills/system", undefined, { signal });
}

export function fetchAcpGlobalSystemSkillInstallations(
  signal?: AbortSignal,
): Promise<AcpSystemSkillState[]> {
  return gatewayRequest(
    "GET",
    "/acp/skills/system/global",
    undefined,
    { signal },
  );
}

export function previewAcpSystemSkill(
  request: AcpSystemSkillRequest,
): Promise<AcpSystemSkillPreview> {
  return gatewayRequest("POST", "/acp/skills/system/preview", request);
}

export function applyAcpSystemSkill(
  request: AcpSystemSkillRequest & { revision: string | null },
): Promise<AcpSystemSkillState> {
  return gatewayRequest(
    "PUT",
    "/acp/skills/system/global",
    request,
  );
}

export function installAcpSkill(req: {
  source: SkillInstallSource;
  providers: string[];
  copies?: boolean;
  conflict_resolution?: "replace_unmodified" | "replace_and_discard_local" | "cancel";
}): Promise<SkillInstallOutcome> {
  return gatewayRequest("POST", "/acp/skills/install", req);
}

export function uninstallAcpSkill(req: {
  name: string;
  conflict_resolution?: "replace_unmodified" | "replace_and_discard_local" | "cancel";
}): Promise<{ removed_paths: string[] }> {
  return gatewayRequest("POST", "/acp/skills/uninstall", req);
}

// ---------------------------------------------------------------------------
// External Harness Account Usage
// ---------------------------------------------------------------------------

export function fetchAcpAccountUsage(): Promise<AccountUsageState> {
  return gatewayRequest("GET", "/acp/usage");
}

/** Re-read one provider's quota (every enabled one when `provider` is unset). */
export function refreshAcpAccountUsage(provider?: UsageProviderId): Promise<AccountUsageState> {
  return gatewayRequest("POST", "/acp/usage/refresh", provider ? { provider, force: true } : {});
}

export function updateAcpUsagePreferences(
  patch: UpdateUsagePreferencesRequest,
): Promise<AccountUsageState> {
  return gatewayRequest("PUT", "/acp/usage/preferences", patch);
}

/** Save optional credential fields; they are sealed in the vault on the host. */
export function saveAcpUsageCredential(
  provider: UsageProviderId,
  fields: SaveUsageCredentialFields,
): Promise<AccountUsageState> {
  return gatewayRequest("PUT", `/acp/usage/credentials/${encodeURIComponent(provider)}`, {
    fields,
  });
}

export function clearAcpUsageCredential(provider: UsageProviderId): Promise<AccountUsageState> {
  return gatewayRequest("DELETE", `/acp/usage/credentials/${encodeURIComponent(provider)}`);
}

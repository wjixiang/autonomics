export type PermissionMode = "ask" | "auto_allow_workspace" | "auto_allow_all";

export type PermissionModeChoice = "inherit" | PermissionMode;

export type RuntimeAcpConfig = {
  lsp_access: LspAccess;
  default_permission_mode: PermissionMode;
  default_harness_id: string;
};

export function resolveDefaultHarness(
  enabled: HarnessConfig[],
  workspaceHarnessId: string | null | undefined,
  globalId: string,
) {
  return enabled.find(h => h.id === workspaceHarnessId) ?? enabled.find(h => h.id === globalId)
    ?? (enabled.length === 1 ? enabled[0] : undefined);
}

/** Resolve effective launch permission: workspace override > harness override > global default. */
export function resolveEffectivePermissionMode(
  workspaceMode: PermissionMode | null | undefined,
  harnessMode: PermissionMode | null | undefined,
  globalDefault: PermissionMode,
): PermissionMode {
  return workspaceMode ?? harnessMode ?? globalDefault;
}

export type McpAccessMode = "read_only" | "curate" | "full";

export type RuntimeMcpConfig = {
  access_mode: McpAccessMode;
  enable_wiki_write: boolean;
  enable_bib_write: boolean;
  enable_host_mcp_write: boolean;
  max_body_mb: number;
  recommend_skills: boolean;
  recommend_wiki: boolean;
  show_recommendation_status: boolean;
};

export type PresetCategory = "flagship" | "coding" | "ecosystem";

export type PresetAvailability = "native" | "fallback" | "unavailable";

export type SessionStatus =
  | "stopped"
  | "starting"
  | "idle"
  | "running"
  | "waiting_permission"
  | "error";

export type HarnessConfig = {
  id: string;
  name: string;
  preset?: string | null;
  command: string;
  args: string[];
  env: Record<string, string>;
  env_remove: string[];
  default_cwd?: string | null;
  auth_method?: string | null;
  permission_mode: PermissionMode | null;
  attach_mcp: boolean;
  mcp_access: McpAccessMode;
  enabled: boolean;
  created_at: number;
  updated_at: number;
  launch_revision?: number;
  previous_deployed_command?: string;
};

export type PackageRunner = "npx" | "uvx";

export type RunnerVersion = {
  release: string;
  runner_version: string;
};

export type RunnerStatus = {
  runner: PackageRunner;
  supported: boolean;
  system_available: boolean;
  installed: RunnerVersion | null;
  previous: RunnerVersion | null;
  revision: number;
};

export type RunnerOffer = {
  current: RunnerStatus;
  release: string;
  update_available: boolean;
};

export type NativeCliOffer = {
  id: string;
  version: string;
  digest: string;
  source: string;
  configured_version: string | null;
  update_available: boolean;
};

export type AdapterVerification =
  | { Verified: { reported_version: string | null } }
  | { Failed: { error: string } };

export type AdapterVersionState = {
  package: string;
  runner: PackageRunner;
  configured_version: string | null;
  revision: number;
  previous_version: string | null;
  verification: AdapterVerification | null;
};

export type AdapterReleaseCheck = {
  current: AdapterVersionState;
  candidate_version: string;
  status: "available" | "current" | "older" | "prerelease" | "invalid";
  registry: string;
};

export type HarnessInput = {
  name: string;
  preset?: string | null;
  command: string;
  args: string[];
  env: Record<string, string>;
  env_remove: string[];
  default_cwd?: string | null;
  auth_method?: string | null;
  permission_mode: PermissionMode | null;
  attach_mcp: boolean;
  mcp_access?: McpAccessMode;
  enabled: boolean;
};

export type HarnessPreset = {
  id: string;
  name: string;
  description: string;
  category: PresetCategory;
  command: string;
  args: string[];
  fallback_command?: string | null;
  fallback_args: string[];
  fallback_deployable?: boolean;
  native_deployable?: boolean;
  env: Record<string, string>;
  env_remove: string[];
  detected: boolean;
  availability: PresetAvailability;
  host_cli_detected: boolean;
  resolved_path?: string | null;
  install_hint?: string | null;
  supports_wire_permission_modes: boolean;
};

export type RegistryAgentEntry = {
  id: string;
  preset?: string;
  name: string;
  version: string;
  description: string;
  repository?: string | null;
  distribution: string;
  command?: string | null;
  args: string[];
  env: Record<string, string>;
  installable?: boolean;
  has_native_release?: boolean;
  runnable: boolean;
  archive_url?: string | null;
};

export type DiscoverHarnessesResult = {
  added: HarnessConfig[];
  skipped_existing: string[];
  scanned: number;
};

export type AgentInfo = {
  name: string;
  title?: string | null;
  version?: string | null;
};

export type AgentCapabilitiesView = {
  load_session: boolean;
  resume_session: boolean;
  close_session: boolean;
  fork_session: boolean;
  additional_directories: boolean;
  prompt_image: boolean;
  prompt_embedded_context: boolean;
  mcp_http: boolean;
  mcp_sse: boolean;
  raw?: unknown;
};

export type AuthMethodView = {
  id: string;
  name: string;
  description?: string | null;
};

export type ProbeResult = {
  ok: boolean;
  latency_ms: number;
  protocol_version?: number | null;
  agent_info?: AgentInfo | null;
  capabilities?: AgentCapabilitiesView | null;
  auth_methods: AuthMethodView[];
  stderr: string[];
  error?: string | null;
};

export type ConfigOptionChoice = {
  value: string;
  name: string;
  description?: string | null;
  group?: string | null;
};

export type ConfigOption = {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  current_value: string;
  options: ConfigOptionChoice[];
};

export type SessionModeInfo = {
  id: string;
  name: string;
  description?: string | null;
};

export type SessionModesState = {
  current_mode_id: string;
  available_modes: SessionModeInfo[];
};

export type SessionModelInfo = {
  model_id: string;
  name: string;
  description?: string | null;
};

export type SessionModelsState = {
  current_model_id: string;
  available_models: SessionModelInfo[];
};

export type CommandKind = "command" | "skill";
export type CommandSource = "reported" | "scanned";

export type AvailableCommand = {
  name: string;
  kind?: CommandKind;
  source?: CommandSource;
  invoke_prefix?: string;
  invoke_name?: string;
  description?: string | null;
  input_hint?: string | null;
  builtin?: boolean;
};

export type PlanEntry = {
  content: string;
  priority?: string | null;
  status: string;
};

export type ToolCallLocation = {
  path: string;
  line?: number | null;
};

export type PermissionOption = {
  option_id: string;
  name: string;
  kind: string;
};

export type QuestionValue = string | string[] | boolean | number;

export type QuestionField = {
  key: string;
  label: string;
  description?: string | null;
  kind: "string" | "array" | "boolean" | "number" | "integer";
  choices: { value: string; label: string; description?: string | null }[];
  secret?: boolean;
  default?: QuestionValue | null;
  required: boolean;
  min_length?: number | null;
  max_length?: number | null;
  minimum?: number | null;
  maximum?: number | null;
  min_items?: number | null;
  max_items?: number | null;
};

export type PendingPermission = {
  request_id: string;
  session_id: string;
  turn_id?: string;
  tool_call_id?: string | null;
  title: string;
  kind?: string | null;
  locations: ToolCallLocation[];
  raw_input?: unknown;
  options: PermissionOption[];
  question?: { fields: QuestionField[] };
  question_source?: string;
  created_at: number;
};

export type PermissionDecision =
  | { outcome: "selected"; option_id: string }
  | { outcome: "answered"; content: Record<string, QuestionValue> }
  | { outcome: "cancelled" };

export type UsageInfo = {
  used?: number | null;
  size?: number | null;
  cost_amount?: number | null;
  cost_currency?: string | null;
  raw?: unknown;
};

export type SessionForkKind = "native" | "portable";

export type SessionForkedFrom = {
  session_id: string;
  through_seq: number;
  kind: SessionForkKind;
  source_name?: string | null;
  source_forked?: boolean;
  source_missing?: boolean;
};

/** State of an in-chat harness switch: what the chat still owes it. */
export type HarnessHandoff = {
  from_harness_id: string;
  from_harness_name: string;
  /** Native session the previous harness owned, resumed if the user switches
   *  back before sending. */
  external_session_id?: string | null;
  switched_at: number;
  /** Seq of the `harness_switched` divider; the handed context covers what precedes it. */
  switch_seq: number;
  /** The next ordinary prompt carries the earlier conversation as context. */
  context_pending: boolean;
};

export type HandoffRequest = {
  harness_id: string;
};

export type ForkSessionRequest = {
  through_seq?: number | null;
  through_turn_id?: string | null;
  title?: string | null;
};

export type RewindCheckpointReason =
  | "non_git"
  | "workspace_busy"
  | "capture_failed"
  | "no_checkpoint"
  | "checkpoint_unavailable"
  | "git_index_locked";

export type RewindCheckpointStatus = {
  can_restore_files: boolean;
  reason?: RewindCheckpointReason | null;
};

export type RewindSessionRequest = {
  seq: number;
  expected_last_seq?: number;
  restore_files?: boolean;
};

export type RewindSessionResponse = {
  detail: SessionDetail;
  rewound_text: string;
  files_restored?: boolean | null;
  files_rollback_incomplete?: boolean;
};

export type ResearchTask = "verify_citations" | "experience_distillation";

export type DistillationTriggerKind = "idle" | "manual";
export type DistillationStatus = "running" | "completed" | "skipped" | "failed";

export type DistilledWikiEntry = {
  id: string;
  title: string;
  action: "created" | "updated" | string;
};

export type WikiDistillationRecord = {
  id: string;
  source_session_id: string;
  source_through_seq: number;
  fork_session_id?: string | null;
  trigger_kind: DistillationTriggerKind;
  status: DistillationStatus;
  wiki_entries: DistilledWikiEntry[];
  summary?: string | null;
  error?: string | null;
  created_at: number;
  finished_at?: number | null;
};

export type WikiDistillationConfig = {
  enabled: boolean;
  idle_threshold_secs: number;
  min_turns_since_last: number;
  cooldown_secs: number;
  max_concurrent: number;
  default_tags: string;
  prompt_template: string;
};

export type SessionActivitySummary = {
  turn_started_at?: number | null;
  last_activity_at?: number | null;
  plan_total: number;
  plan_completed: number;
  current_step?: string | null;
  last_tool_title?: string | null;
  last_tool_kind?: string | null;
  last_tool_status?: string | null;
  last_message_preview?: string | null;
  pending_question_count: number;
  pending_attention_title?: string | null;
};

export type SessionGoal = {
  id: string;
  persistent?: boolean;
  objective?: string | null;
  turns: number;
  max_turns: number;
  deadline: number;
  reason: string | null;
  last_check?: {
    audit_session_id?: string;
    verdict: "met" | "continue" | "blocked" | "needs_input";
    reason: string;
    next_step: string;
    unmet: string[];
  } | null;
};

export type SessionSummary = {
  session_goal?: SessionGoal | null;
  work_context?: { project_id: string; task_id: string; run_id?: string | null } | null;
  research_task?: ResearchTask;
  id: string;
  harness_id: string;
  harness_name: string;
  title: string;
  cwd: string;
  additional_dirs: string[];
  /** The workspace the session was opened in, if any. */
  workspace_id?: string | null;
  /** Roots the session may read but never change without asking. */
  read_only_dirs?: string[];
  external_session_id?: string | null;
  permission_mode: PermissionMode;
  attach_mcp: boolean;
  mcp_access: McpAccessMode;
  mcp_attached: boolean;
  status: SessionStatus;
  live: boolean;
  pending_permissions_count: number;
  last_error?: string | null;
  activity?: SessionActivitySummary | null;
  linked_skill_roots?: string[];
  standing_instructions?: string | null;
  tools_off?: string | null;
  forked_from?: SessionForkedFrom | null;
  /** Set once the chat has been switched from another harness. */
  handoff?: HarnessHandoff | null;
  archived?: boolean;
  distillation_opt_out?: boolean;
  created_at: number;
  updated_at: number;
};

export type StoredSessionEvent = {
  seq: number;
  session_id: string;
  turn_id?: string | null;
  kind: string;
  payload: any;
  created_at: number;
};

/** One binary attachment of a prompt. Images travel as a native ACP image
 *  block when the harness accepts them; otherwise the gateway saves the file
 *  and references its path in the prompt. */
export type AcpPromptAttachment = {
  name: string;
  mime_type: string;
  /** Base64 bytes, without a data-URL prefix. */
  data: string;
};

export type AcpPromptReceipt = { turn_id: string; queued?: boolean };

export type PromptTaskOptions = {
  plan_only?: boolean;
  skip_task?: boolean;
  goal_project_id?: string;
  task_target?: NonNullable<SessionSummary["work_context"]>;
  task_intent?: "discussion" | "revise";
  execution_policy?: Pick<import("@/features/control-plane").ExecutionPolicy, "mode" | "persistent" | "task_version" | "after_turn" | "plan_revision">;
};

export type QueuedPrompt = {
  plan_only?: boolean;
  goal?: boolean;
  task_target?: SessionSummary["work_context"];
  task_intent?: PromptTaskOptions["task_intent"];
  id: string;
  text: string;
  created_at: number;
  scheduled_at?: number;
};

export type SessionDetail = SessionSummary & {
  agent_info?: AgentInfo | null;
  capabilities?: AgentCapabilitiesView | null;
  config_options: ConfigOption[];
  modes?: SessionModesState | null;
  models?: SessionModelsState | null;
  available_commands: AvailableCommand[];
  prompt_suggestion?: string | null;
  plan: PlanEntry[];
  /** Owner of a live plan update. Historical plans are scoped by stored events. */
  plan_turn_id?: string | null;
  usage?: UsageInfo | null;
  pending_permissions: PendingPermission[];
  queued_prompts?: QueuedPrompt[];
  stderr: string[];
  events: StoredSessionEvent[];
};

export type CreateSessionRequest = {
  wiki_entry_id?: string;
  research_task?: ResearchTask;
  harness_id: string;
  title?: string;
  cwd?: string;
  additional_dirs?: string[];
  permission_mode?: PermissionMode;
  attach_mcp?: boolean;
  mcp_access?: McpAccessMode;
  linked_skill_roots?: string[];
  standing_instructions?: string;
  auto_start?: boolean;
  /** Open the session in this workspace: its directory becomes `cwd`. */
  workspace_id?: string;
};

export type UpdateSessionRequest = {
  title?: string;
  permission_mode?: PermissionMode;
  attach_mcp?: boolean;
  mcp_access?: McpAccessMode;
  linked_skill_roots?: string[];
  standing_instructions?: string;
  archived?: boolean;
  distillation_opt_out?: boolean;
};

export type AcpWorkspaceKind = "managed" | "local" | "worktree";
export type AcpMountAccess = "read_only" | "read_write";

export type AcpDataPoolMountInfo = {
  asset_id: string;
  version_id: string;
  version: number;
  tag?: string | null;
  logical_uri: string;
  status: "available_on_target" | "available_elsewhere" | "needs_transfer";
  mounts_local: boolean;
  local_path?: string | null;
  remote_path?: string | null;
  target_location_id?: string | null;
  location_id?: string | null;
  location_name?: string | null;
  ssh_host?: string | null;
  network_zone?: string | null;
  scheduler?: string | null;
  storage_mode?: string | null;
  replica_id?: string | null;
  replica_status?: string | null;
  wiki_entry_ids: string[];
};

export type AcpWorkspaceMount = {
  path: string;
  alias?: string | null;
  access?: AcpMountAccess;
  source:
    | { kind: "external_dir" }
    | { kind: "linked_workspace"; workspace_id: string }
    | { kind: "data_pool"; dataset_id: string; version?: string | null };
  link_skills?: boolean;
  description?: string | null;
  data_pool?: AcpDataPoolMountInfo | null;
};

/** One row of `acp_workspaces`: the directory harness sessions run in. */
export type LspAccess = "disabled" | "editor" | "editor_and_agent";

export type AcpWorkspace = {
  id: string;
  name: string;
  slug: string;
  kind: AcpWorkspaceKind;
  root_path: string;
  parent_workspace_id?: string | null;
  git_branch?: string | null;
  base_branch?: string | null;
  mounts: AcpWorkspaceMount[];
  default_harness_id?: string | null;
  permission_mode: PermissionMode | null;
  standing_instructions?: string | null;
  wiki_entry_id?: string | null;
  target_location_id?: string | null;
  remote_root_path?: string | null;
  tags: string[];
  pinned: boolean;
  archived: boolean;
  created_by_agent?: string | null;
  created_at: number;
  updated_at: number;
};

export type AcpGatewayEvent =
  | { kind: "harnesses_changed" }
  | { kind: "task_tree_changed"; project_id: string }
  | { kind: "session_created"; session: SessionSummary }
  | { kind: "session_updated"; session: SessionSummary }
  | { kind: "session_deleted"; session_id: string }
  | { kind: "session_rewound"; session_id: string; detail: SessionDetail }
  | { kind: "workspace_updated"; workspace: AcpWorkspace; files_changed: boolean }
  | { kind: "workspace_deleted"; workspace_id: string }
  | { kind: "session_event"; session_id: string; event: StoredSessionEvent }
  | { kind: "message_chunk"; session_id: string; turn_id: string; text: string }
  | { kind: "thought_chunk"; session_id: string; turn_id: string; text: string }
  | { kind: "tool_call"; session_id: string; turn_id: string; tool_call: any }
  | { kind: "plan_updated"; session_id: string; turn_id?: string | null; entries: PlanEntry[] }
  | { kind: "config_options_updated"; session_id: string; config_options: ConfigOption[] }
  | { kind: "mode_updated"; session_id: string; current_mode_id: string; modes?: SessionModesState | null }
  | { kind: "models_updated"; session_id: string; models: SessionModelsState }
  | { kind: "commands_updated"; session_id: string; commands: AvailableCommand[] }
  | { kind: "usage_updated"; session_id: string; usage: UsageInfo }
  | { kind: "permission_requested"; session_id: string; permission: PendingPermission }
  | { kind: "prompt_suggestion_updated"; session_id: string; suggestion: string | null }
  | { kind: "question_resolved"; session_id: string; request_id: string }
  | { kind: "permission_resolved"; session_id: string; request_id: string; decision: PermissionDecision; auto_approved: boolean }
  | { kind: "stderr_line"; session_id: string; line: string }
  | { kind: "turn_finished"; session_id: string; turn_id: string; stop_reason: string; error?: string | null }
  | { kind: "queue_updated"; session_id: string; queued_prompts: QueuedPrompt[] }
  | { kind: "mcp_servers_changed" }
  | { kind: "skills_changed" }
  | { kind: "wiki_distillation_updated"; record: WikiDistillationRecord }
  | { kind: "account_usage_updated"; state: AccountUsageState };

// ---------------------------------------------------------------------------
// Host MCP Registry & Session `/mcp` View
// ---------------------------------------------------------------------------

export type McpTransport = "http" | "stdio";

export type McpWorkspaces = {
  later: boolean;
  on: string[];
  off: string[];
};

export type McpSecretRow = {
  key: string;
  value?: string | null;
  keep?: boolean | null;
};

export type McpServerInput =
  | {
      kind: "http";
      name: string;
      url: string;
      headers: McpSecretRow[];
    }
  | {
      kind: "command";
      name: string;
      command: string;
      args: string[];
      env: McpSecretRow[];
    };

export type McpSignInState = "signed_out" | "signed_in" | "expired" | "unreadable";

export type McpInstallRequest = {
  prompt: string;
  harness_id: string;
  preferred_name?: string;
  permission_mode?: PermissionMode;
  shared_process?: boolean;
};

export type McpInstallStarted = {
  session: SessionDetail;
  turn_id: string;
  baseline_server_ids: string[];
  baseline_discovered_keys: string[];
};

export type McpInstallStatus = {
  session_id: string;
  added_servers: McpServerView[];
  new_discovered: DiscoveredMcpServer[];
};

export type McpSignInStatus = {
  state: McpSignInState;
  expires_at?: number | null;
  account?: string | null;
};

export type SharedProcessState =
  | { state: "stopped" }
  | { state: "running" }
  | { state: "failed"; reason: string };

export type McpServerView = {
  id: string;
  name: string;
  detail: string;
  transport: McpTransport;
  remote: boolean;
  sign_in?: McpSignInStatus | null;
  key_missing?: boolean | null;
  agents_off: string[];
  workspaces: McpWorkspaces;
  shared_process: boolean;
  enabled: boolean;
  process?: SharedProcessState | null;
  version: string;
};

export type McpMaskedSecret = {
  key: string;
  configured: boolean;
};

export type McpServerDetails = {
  id: string;
  version: string;
  name: string;
  transport: McpTransport;
  url?: string | null;
  command?: string | null;
  args: string[];
  secrets: McpMaskedSecret[];
  credential_id?: string | null;
};

export type McpAgentProblem = {
  kind: string;
  detail: string;
};

export type McpHostList = {
  servers: McpServerView[];
  agent_files: Record<string, boolean>;
  agent_problems?: Record<string, McpAgentProblem>;
};

export type DiscoveredMcpServer = {
  key: string;
  name: string;
  detail: string;
  transport: McpTransport;
  agents: string[];
  files: string[];
  project_names: string[];
  movable: boolean;
};

export type McpProbeReport = {
  ok: boolean;
  latency_ms: number;
  tool_count?: number | null;
  tools: string[];
  error?: string | null;
};

export type McpSignInProgress =
  | { state: "idle" }
  | {
      state: "waiting";
      attempt_id: string;
      authorization_url: string;
      authorization_origin?: string;
      expires_at: number;
    }
  | { state: "done" }
  | { state: "failed"; code: string };

export type McpServerStatus =
  | "not_started"
  | "unreported"
  | "connected"
  | "failed"
  | "needs_auth"
  | "disabled";

export type McpDriftKind = "changed" | "removed";

export type SessionMcpServerRow = {
  name: string;
  status: McpServerStatus;
  source?: string | null;
  tool_count?: number | null;
  error?: string | null;
  can_sign_in: boolean;
  can_reconnect: boolean;
  can_toggle: boolean;
  change?: McpDriftKind | null;
  server_id?: string | null;
  url?: string | null;
  signs_in: boolean;
};

export type SessionMcpView = {
  session_id: string;
  running: boolean;
  servers: SessionMcpServerRow[];
  changes: Record<string, McpDriftKind>;
  ignores_session_mcp?: string | null;
  restart_recommended: boolean;
};

// ---------------------------------------------------------------------------
// Skills Discovery & Transactional Install
// ---------------------------------------------------------------------------

export type SkillSourceKind = "home" | "repo" | "bundled" | "plugin";
export type SkillDiscoveryScope = "global" | "workspace" | "linked";

export type SkillScanSource = {
  id: string;
  label: string;
  path: string;
  source_kind: SkillSourceKind;
  plugin_name?: string | null;
  providers: string[];
  owner?: string | null;
  exists: boolean;
  skipped_reason?: string | null;
};

export type DiscoveredSkill = {
  id: string;
  name: string;
  description?: string | null;
  providers: string[];
  source_kind: SkillSourceKind;
  source_label: string;
  plugin_name?: string | null;
  root_path: string;
  root_paths: string[];
  directory_path: string;
  canonical_directory_path?: string;
  skill_file_path: string;
  scope: SkillDiscoveryScope;
  visible_to: string[];
  updated_at?: number | null;
};

export type SkillDiscoveryResult = {
  skills: DiscoveredSkill[];
  sources: SkillScanSource[];
  scanned_at: number;
};

export type SkillProviderView = {
  id: string;
  display_name: string;
  global_segments?: string[] | null;
  workspace_segments?: string[] | null;
  home_env?: string | null;
};

export type InstallSkillScope = "global" | { workspace: { cwd: string } };

export type SkillInstallSource =
  | { local_dir: { path: string } }
  | { archive: { path: string } }
  | { git_hub: { repo: string; path?: string | null; reference?: string | null } };

export type ManagedSkillInstall = {
  name: string;
  scope: InstallSkillScope;
  destination_identity: string;
  source?: SkillInstallSource | { system: { id: string; version: string } } | { adopted: { former_path: string } };
  canonical_path: string;
  digest: string;
  installed_at: string;
  placements: {
    provider: string;
    root_path: string;
    skill_path: string;
    mode: "canonical" | "symlink" | "copy";
  }[];
};

export type SkillInventoryItem = ManagedSkillInstall & {
  operation_id: string;
  installation_id: string;
  description?: string | null;
  version: string | null;
  commit: string | null;
  previous: string | null;
  pinned: boolean;
  recommended: boolean;
  providers: string[];
  provider_targets?: string[];
  harness_ids?: string[];
  visible_to?: string[];
  manifest?: string | null;
  files?: string[];
  local_diff?: string[];
  copies: boolean;
  managed_layout: boolean;
  issues: string[];
};

export type SkillCandidate = {
  source: SkillInstallSource;
  name: string;
  description: string | null;
  version: string | null;
  commit: string | null;
  tree?: string | null;
  selected: boolean;
  error?: string | null;
};

export const SKILL_BATCH_LIMIT = 256;

export type SkillUpdate = {
  name: string;
  candidate: SkillCandidate | null;
  error: string | null;
};

export type SkillChange = {
  name: string;
  revision?: string;
  action: "install" | "targets" | "update" | "preferences" | "repair" | "rollback" | "uninstall" | "return";
  candidate?: SkillCandidate;
  providers?: string[];
  harness_ids?: string[];
  copies?: boolean;
  pinned?: boolean;
  recommended?: boolean;
  backup?: boolean;
};

export type SkillPlan = {
  plan_id: string;
  items: {
    name: string;
    action: SkillChange["action"];
    version: string | null;
    commit: string | null;
    paths: { path: string; action: string; providers: string[]; harness_ids?: string[] }[];
    diff: string[];
    manifest: string | null;
    conflicts: string[];
    warnings?: string[];
    visible_to: string[];
  }[];
};

export type SkillChangeResult = {
  items: { name: string; status: "applied" | "unchanged" | "failed"; error: string | null }[];
};

export type SkillManagementRequest = {
  target: { kind: "discovered"; id: string } | { kind: "managed"; name: string };
  providers: string[];
};

export type SkillManagementPreview = {
  name: string;
  source_path: string | null;
  canonical_path: string;
  links: { path: string; providers: string[] }[];
  conflicts: string[];
  revision: string | null;
  digest: string;
};

export type BulkSkillAdoptionVersion = {
  digest: string;
  source_paths: string[];
  description: string | null;
};

export type BulkSkillAdoptionGroup = {
  name: string;
  canonical_path: string;
  versions: BulkSkillAdoptionVersion[];
};

export type BulkSkillAdoptionItem = { group: BulkSkillAdoptionGroup; selected_digest: string };

export type BulkSkillAdoptionIssue = {
  id: string;
  name: string;
  source_path: string | null;
  reason: string;
};

export type BulkSkillAdoptionPreview = {
  ready: BulkSkillAdoptionGroup[];
  needs_choice: BulkSkillAdoptionGroup[];
  manifest_previews: Record<string, { text: string; truncated: boolean }>;
  skipped: BulkSkillAdoptionIssue[];
};

export type BulkSkillAdoptionResult = {
  adopted: ManagedSkillInstall[];
  skipped: BulkSkillAdoptionIssue[];
};

export type AcpSystemSkill = {
  id: string;
  version: string;
  integration: "daemon_api" | "mcp" | "cli";
  access: "read_only" | "read_write";
  api_modules: string[];
  file_paths: string[];
  required_tools: string[];
};

export type AcpSystemSkillState = {
  skill_id: string;
  version: string | null;
  previous_version: string | null;
  revision: string | null;
  harness_ids: string[];
};

export type AcpSystemSkillRequest = {
  skill_id: string;
  harness_ids: string[];
  action: "set" | "rollback";
  version?: string;
};

export type AcpSystemSkillPreview = {
  current: AcpSystemSkillState;
  version: string | null;
  placements: {
    provider: string;
    path: string;
    action: "install" | "keep" | "update" | "remove";
    conflict: string | null;
  }[];
  conflicts: string[];
};

export type SkillInstallOutcome = {
  name: string;
  canonical_path: string;
  status: "installed" | "updated" | "unchanged" | "partial";
  placements: {
    provider: string;
    root_path: string;
    skill_path: string;
    mode: "canonical" | "symlink" | "copy";
  }[];
  rolled_back: string[];
  skipped: { provider: string; reason: string }[];
};

// ---------------------------------------------------------------------------
// External Harness Account Usage
// ---------------------------------------------------------------------------

export const USAGE_PROVIDERS = [
  "claude",
  "codex",
  "gemini",
  "antigravity",
  "copilot",
  "cursor",
  "opencode-go",
  "kimi",
  "minimax",
  "deepseek",
  "grok",
  "zcode",
  "muse",
] as const;

/** One external harness whose account quota Autonomics can read. */
export type UsageProviderId = (typeof USAGE_PROVIDERS)[number];

/** A quota window: 300 minutes is the 5-hour session, 10080 the week. */
export type RateLimitWindow = {
  used_percent: number;
  window_minutes: number;
  resets_at?: number | null;
  reset_description?: string | null;
};

/** One model or plan allowance inside a provider's quota. */
export type RateLimitBucket = RateLimitWindow & {
  id?: string | null;
  name: string;
  group?: string | null;
  window_name?: string | null;
};

/** A money-denominated allowance (Claude's extra usage, OpenCode Go prepaid). */
export type ExtraUsageInfo = {
  enabled: boolean;
  disabled_reason?: string | null;
  currency_code?: string | null;
  spent?: number | null;
  spend_limit?: number | null;
  spent_percent?: number | null;
  balance?: number | null;
  resets_at?: number | null;
};

export type PrepaidBalanceEntry = {
  currency_code: string;
  total: number;
  granted: number;
  topped_up: number;
};

export type PrepaidBalance = {
  available: boolean;
  entries: PrepaidBalanceEntry[];
};

/** `fetching` is transient; `unavailable` means the account is not usable here. */
export type UsageStatus = "idle" | "fetching" | "ok" | "error" | "unavailable";

export type UsageFailureKind =
  | "missing-credentials"
  | "stale-token"
  | "delegated-refresh-required"
  | "missing-scope"
  | "no-subscription"
  | "rate-limited"
  | "cli-unavailable"
  | "keychain-unavailable"
  | "network"
  | "server"
  | "parse"
  | "usage-unavailable"
  | "unknown";

export type UsageMetadata = {
  source?: string | null;
  last_successful_source?: string | null;
  credential_source?: string | null;
  auth_provenance?: string | null;
  account_label?: string | null;
  failure_kind?: UsageFailureKind | null;
  retry_at_ms?: number | null;
  /** The reading is the last good one, kept through a failure. */
  stale?: boolean;
};

export type ProviderUsageSnapshot = {
  provider: UsageProviderId;
  status: UsageStatus;
  session?: RateLimitWindow | null;
  weekly?: RateLimitWindow | null;
  fable_weekly?: RateLimitWindow | null;
  monthly?: RateLimitWindow | null;
  buckets: RateLimitBucket[];
  extra_usage?: ExtraUsageInfo | null;
  prepaid_balance?: PrepaidBalance | null;
  plan_type?: string | null;
  updated_at: number;
  error?: string | null;
  metadata: UsageMetadata;
};

export type UsagePercentageDisplay = "used" | "remaining";
export type StatusBarUsageMode = "compact" | "verbose";
export type UsageWindowPreference =
  | "auto"
  | "session"
  | "weekly"
  | "monthly"
  // A named per-model allowance (Gemini, Antigravity, Copilot buckets).
  | { bucket: string };

export type AccountUsagePreferences = {
  /** A missing entry means "track if the account is found on this machine". */
  enabled_providers: Record<string, boolean>;
  pinned_providers: UsageProviderId[];
  percentage_display: UsagePercentageDisplay;
  status_bar_mode: StatusBarUsageMode;
  /** Per account: which quota window its chip shows. A missing entry is the shortest window. */
  status_bar_windows: Partial<Record<UsageProviderId, UsageWindowPreference>>;
  poll_interval_secs: number;
  gemini_cli_oauth_enabled: boolean;
  minimax_endpoint_mode: "overseas" | "cn" | "cn-platform";
  zcode_site: "zai" | "bigmodel";
};

/** Which optional credential fields are saved, with masked previews. Full values never reach the browser. */
export type ProviderCredentialStatus = {
  provider: UsageProviderId;
  configured_in_vault: boolean;
  saved_fields: string[];
  masked_fields?: Record<string, string>;
  supports_vault_credentials: boolean;
};

export type AccountUsageState = {
  providers: Partial<Record<UsageProviderId, ProviderUsageSnapshot>>;
  preferences: AccountUsagePreferences;
  credentials: Partial<Record<UsageProviderId, ProviderCredentialStatus>>;
  refreshing: boolean;
  last_full_refresh_at?: number | null;
};

/** Credential fields to seal for a provider: a blank value clears its field. */
export type SaveUsageCredentialFields = Record<string, string>;

export type UpdateUsagePreferencesRequest = {
  enabled_providers?: Record<string, boolean>;
  pinned_providers?: UsageProviderId[];
  percentage_display?: UsagePercentageDisplay;
  status_bar_mode?: StatusBarUsageMode;
  status_bar_windows?: Partial<Record<UsageProviderId, UsageWindowPreference>>;
  poll_interval_secs?: number;
  gemini_cli_oauth_enabled?: boolean;
  minimax_endpoint_mode?: string;
  zcode_site?: string;
};

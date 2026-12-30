import i18next from "i18next";
import zhAcp from "@/i18n/locales/zh/acp.json";
import enAcp from "@/i18n/locales/en/acp.json";

if (!i18next.hasResourceBundle("zh", "acp")) {
  i18next.addResourceBundle("zh", "acp", zhAcp);
}
if (!i18next.hasResourceBundle("en", "acp")) {
  i18next.addResourceBundle("en", "acp", enAcp);
}

export { useAcpFileLinks } from "./use-acp-file-links";
export { AcpAgentIcon, resolveHarnessIconProps } from "./acp-agent-icon";
export { completeAcp, createAcpSession, fetchAcpTurnMessages, fetchAcpTurnToolEvents, type AcpCompletion } from "./acp-api";
export { AcpDashboard } from "./acp-dashboard";
export { AcpSidebar, AcpSidebarSessionRow, NewAcpSessionDialog } from "./acp-sidebar";
export { useAcpWorkspaceActions } from "./acp-workspace-actions";
export { AcpWorkspaceTree } from "./acp-workspace-tree";
export { AcpHarnessMenu, AcpHarnessPicker } from "./acp-harness-picker";
export { AcpHarnessesView } from "./acp-harnesses-view";
export { AcpMcpPanel } from "./acp-mcp-panel";
export { AcpSkillBrowser } from "./acp-skill-browser";
export { AcpSkillCatalog } from "./acp-skill-catalog";
export { AcpSessionBody, AcpSessionTabIcon, AcpSessionView } from "./acp-session-view";
export { AcpSettingsSidebar } from "./acp-settings-sidebar";
export { acpAgentStatus, acpHistoryMessages, acpSessionStep } from "./acp-transcript";
export { AcpActivityStatusSegment } from "./acp-activity-status-segment";
export { AcpUsageSettings } from "./acp-usage-settings";
export { AcpUsageStatusSegment } from "./acp-usage-status-segment";
export {
  archiveAcpSession,

  deleteAcpSession,
  distillAcpSession,
  fetchAcpGlobalSystemSkillInstallations,
  fetchAcpSessionDistillations,
  fetchRuntimeAcpConfig,
  fetchWikiDistillationConfig,
  updateRuntimeAcpConfig,
  updateWikiDistillationConfig,
} from "./acp-api";
export { AcpQuestionCard } from "./acp-question-card";
export type { PendingPermission, PermissionDecision } from "./acp-types";
export { AcpPermissionGate } from "./acp-permission-gate";
export { LspSettings } from "./lsp-settings";
export { AcpWorkspaceGit } from "./acp-workspace-git";
export { AcpWorkspacePanel } from "./acp-workspace-panel";
export { NewAcpWorkspaceDialog, NewAcpWorktreeDialog } from "./acp-workspace-dialogs";
export {
  ensureAcpWorkspacesLoaded,
  refreshAcpWorkspaces,
  useAcpWorkspaces,
} from "./acp-workspace-store";
export type { AcpWorkspace } from "./acp-types";
export { reportAcpError, reportAcpSessionError } from "./acp-inspector";
export {
  applyAcpEvent,
  bumpAcpRevision,
  cacheAcpSessionDetail,
  deleteAcpQueuedPrompt,
  ensureAcpAccountUsageLoaded,
  ensureAcpLoaded,
  getAcpLiveActivity,
  isAcpSessionWorking,
  loadAcpSessionDetail,
  loadAcpSessionDistillations,
  markAcpSessionRead,
  markAllAcpSessionsRead,
  openAcpActivityTray,
  openAcpHarnessesTab,
  openAcpSessionTab,
  openAcpWorkspaceTab,
  recordAcpSessionError,
  refreshAcpOverview,
  reorderAcpQueuedPrompts,
  steerAcpQueuedPrompt,
  submitAcpPrompt,
  updateAcpDefaultPermissionMode,
  updateAcpQueuedPrompt,
  registerAcpOpeners,
  useAcpPendingPermissionCount,
  useAcpSelector,
  useAcpSessionStream,
  useAcpState,
  useAcpUnreadCompletionCount,
  type AcpUnreadCompletion,
} from "./acp-store";
export type {
  AcpGatewayEvent,
  AcpPromptAttachment,
  HarnessConfig,
  HarnessInput,
  HarnessPreset,
  PermissionMode,
  PermissionModeChoice,
  ProbeResult,
  ResearchTask,
  RuntimeAcpConfig,
  SessionActivitySummary,
  SessionDetail,
  SessionGoal,
  SessionStatus,
  SessionSummary,
  WikiDistillationConfig,
  WikiDistillationRecord,
} from "./acp-types";

export { resolveDefaultHarness, resolveEffectivePermissionMode } from "./acp-types";
export { acpFileLocation, acpFileReference } from "./acp-file-context";
export { AcpWorkspaceFile } from "./acp-workspace-file";
export { registerAcpWorkspaceFileOpener, type AcpWorkspaceFileSpec } from "./acp-workspace-file-opener";

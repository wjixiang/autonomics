import i18next from "i18next";
import zhAgent from "@/i18n/locales/zh/agent.json";
import enAgent from "@/i18n/locales/en/agent.json";

// Register the "agent" namespace catalogues at module init so components can
// useTranslation("agent") without touching the central i18n bootstrap.
if (!i18next.hasResourceBundle("zh", "agent")) i18next.addResourceBundle("zh", "agent", zhAgent);
if (!i18next.hasResourceBundle("en", "agent")) i18next.addResourceBundle("en", "agent", enAgent);

export {
  AgentStatusIcon,
  agentStatusIconMeta,
  agentStatusTone,
  copyText,
  leafName,
  preview,
  statusLabel,
  type DisplaySettings,
} from "./agent";
export { AgentTranscript, AssistantMarkdown, type TranscriptRewind } from "./agent-transcript";
export { computeTurnDiffs, formatChangedFilePath, type TurnDiffFile, type TurnDiffSummary } from "./turn-diff";
export { TurnDiffCard, TurnFileList } from "./turn-diff-card";
export {
  computeTurnMedia,
  extractMarkdownImageTargets,
  extractVisualDirectives,
  isImagePath,
  parseVisualDirectiveLine,
  type TurnMediaSummary,
  type VisualDirective,
} from "./turn-media";
export { TurnImageLightbox, TurnMediaStrip } from "./turn-media-strip";
export { AgentVisualFrame, type ResolvedSessionVisual } from "./agent-visual-frame";
export { AgentMarkdownBody, renderAgentMarkdown, AgentMediaContext, type AgentMediaContextValue } from "./agent-markdown";
export { AgentFileLinks, type AgentFileLink, type AgentLinkAction } from "./agent-link-card";
export { ToolPayloadView } from "./agent-json";
export { QueuedMessages } from "./queued-messages";
export { ContextUsageRing } from "./context-usage-ring";
export { summarizeReportedUsage, summarizeTokenUsage, type ContextUsageSummary } from "./context-usage";
export { TokenUsageBadge } from "./token-usage";
export { AgentComposer, EFFORT_OPTIONS, effortLabel } from "./composer";
export type { SlashCommandItem, SlashCommandKind } from "./slash-commands";
export { AgentPlan, InspectorHeading, InspectorViewToggles } from "./inspector";

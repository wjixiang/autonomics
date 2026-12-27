import { activeProjectId } from "@/app/workbench/workbench-store";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity,
  CheckCircle2,
  ClipboardPaste,
  ExternalLink,
  KeyRound,
  LogOut,
  Plus,
  Radar,
  RefreshCw,
  Server,
  Share2,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import {
  addAcpMcpServers,
  completeAcpMcpSignInCallback,
  deleteAcpMcpServer,
  fetchAcpMcpServers,
  fetchDiscoveredAcpMcpServers,
  fetchRuntimeMcpConfig,
  importAcpMcpPaste,
  importDiscoveredAcpMcpServer,
  probeAcpMcpServer,
  setAcpMcpAgentEnabled,
  setAcpMcpEnabled,
  setAcpMcpFileSyncConsent,
  setAcpMcpSharedProcess,
  signOutAcpMcpServer,
  startAcpMcpInstall,
  startAcpMcpSignIn,
  updateRuntimeMcpConfig,
} from "./acp-api";
import { cacheAcpSessionDetail, ensureAcpLoaded, openAcpSessionTab, useAcpState } from "./acp-store";
import type {
  DiscoveredMcpServer,
  McpAccessMode,
  McpHostList,
  McpProbeReport,
  McpServerInput,
  McpServerView,
  RuntimeMcpConfig,
} from "./acp-types";

const FILE_SYNC_AGENTS: { id: string; label: string }[] = [
  { id: "grok", label: "Grok" },
  { id: "cursor", label: "Cursor" },
  { id: "droid", label: "Droid" },
  { id: "antigravity", label: "Antigravity" },
];

type SecretDraftRow = { key: string; value: string };

function looksLikeInstallPrompt(raw: string): boolean {
  const text = raw.trim();
  if (!text) return false;
  if (text.startsWith("{") || text.startsWith("[")) return false;
  if (/^(claude|codex)\s+mcp\s+(add|add-json)\b/i.test(text)) return false;
  if (/^https?:\/\/\S+$/i.test(text)) return false;
  const hasUrl = /https?:\/\/\S+/i.test(text);
  const hasSetupWords = /\b(read|setup|set\s+up|install|configure|guide|skill\.md|setup\.md)\b|安装|配置|帮我/i.test(text);
  return hasSetupWords && (hasUrl || text.split(/\s+/).length >= 5);
}

export function AcpMcpPanel({ embedded = false }: { embedded?: boolean } = {}) {
  const { t } = useTranslation("acp");
  const mcpAccessItems = [
    { value: "read_only", label: t("mcpAccess.read_only") },
    { value: "curate", label: t("mcpAccess.curate") },
    { value: "full", label: t("mcpAccess.full") },
  ];
  const acp = useAcpState();

  useEffect(() => {
    ensureAcpLoaded();
  }, []);

  const [hostList, setHostList] = useState<McpHostList>({
    servers: [],
    agent_files: {},
    agent_problems: {},
  });
  const [discovered, setDiscovered] = useState<DiscoveredMcpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAdd, setShowAdd] = useState(false);
  const [addMode, setAddMode] = useState<"paste" | "acp_prompt" | "http" | "command">("paste");

  // Paste import state
  const [pasteText, setPasteText] = useState("");
  const [pasteName, setPasteName] = useState("");
  const [pasteFailed, setPasteFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  // ACP prompt install state
  const [installPrompt, setInstallPrompt] = useState("");
  const [installHarnessId, setInstallHarnessId] = useState("");
  const [installPreferredName, setInstallPreferredName] = useState("");
  const [installSharedProcess, setInstallSharedProcess] = useState(false);

  // Structured add state
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [secrets, setSecrets] = useState<SecretDraftRow[]>([]);

  // Per-server probe & sign-in state
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probes, setProbes] = useState<Record<string, McpProbeReport>>({});
  const [signInPrompt, setSignInPrompt] = useState<{
    serverId: string;
    authUrl: string;
    pasted: string;
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [builtinMcp, setBuiltinMcp] = useState<RuntimeMcpConfig | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [list, disc, policy] = await Promise.all([
        fetchAcpMcpServers(),
        fetchDiscoveredAcpMcpServers(),
        fetchRuntimeMcpConfig().catch(() => null),
      ]);
      setHostList(list);
      setDiscovered(disc);
      if (policy) setBuiltinMcp(policy);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  const handleUpdateBuiltinMcp = async (patch: Partial<RuntimeMcpConfig>) => {
    setSavingPolicy(true);
    try {
      const next = await updateRuntimeMcpConfig(patch);
      setBuiltinMcp(next);
      toast.success(t("mcp.builtinPolicySaved"));
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingPolicy(false);
    }
  };

  useEffect(() => {
    void load();
  }, [load, acp.mcpRevision]);

  const enabledHarnesses = acp.harnesses.filter((h) => h.enabled);
  const selectedInstallHarnessId =
    enabledHarnesses.find((h) => h.id === installHarnessId)?.id ?? enabledHarnesses[0]?.id ?? "";

  const resetAddForm = () => {
    setPasteText("");
    setPasteName("");
    setPasteFailed(false);
    setInstallPrompt("");
    setInstallPreferredName("");
    setInstallSharedProcess(false);
    setName("");
    setUrl("");
    setCommand("");
    setArgsText("");
    setSecrets([]);
  };

  const switchPasteToAcpInstall = () => {
    setInstallPrompt(pasteText.trim());
    if (pasteName.trim()) setInstallPreferredName(pasteName.trim());
    setPasteFailed(false);
    setAddMode("acp_prompt");
  };

  const handleAdd = async () => {
    if (saving) return;
    setSaving(true);
    try {
      if (addMode === "acp_prompt") {
        const prompt = installPrompt.trim();
        if (!prompt) {
          toast.error(t("mcp.acpPromptRequired"));
          return;
        }
        if (!selectedInstallHarnessId) {
          toast.error(t("mcp.noEnabledHarness"));
          return;
        }
        const origin = activeProjectId();
        const started = await startAcpMcpInstall({
          prompt,
          harness_id: selectedInstallHarnessId,
          ...(installPreferredName.trim() ? { preferred_name: installPreferredName.trim() } : {}),
          permission_mode: "ask",
          shared_process: installSharedProcess,
        });
        cacheAcpSessionDetail(started.session);
        if (activeProjectId() === origin) openAcpSessionTab(started.session.id, started.session.title);
        toast.success(t("mcp.acpInstallStarted"));
        resetAddForm();
        setShowAdd(false);
        return;
      }
      if (addMode === "paste") {
        setPasteFailed(false);
        try {
          const created = await importAcpMcpPaste(pasteText.trim(), pasteName.trim() || undefined);
          toast.success(t("mcp.addedCount", { count: created.length }));
        } catch (cause) {
          setPasteFailed(true);
          throw cause;
        }
      } else {
        const cleanSecrets = secrets
          .map((row) => ({ key: row.key.trim(), value: row.value }))
          .filter((row) => row.key.length > 0 && row.value.length > 0);
        const input: McpServerInput =
          addMode === "http"
            ? {
                kind: "http",
                name: name.trim(),
                url: url.trim(),
                headers: cleanSecrets,
              }
            : {
                kind: "command",
                name: name.trim(),
                command: command.trim(),
                args: argsText
                  .split(/\r?\n/)
                  .map((s) => s.trim())
                  .filter(Boolean),
                env: cleanSecrets,
              };
        const created = await addAcpMcpServers({ servers: [input], name_given: true });
        toast.success(t("mcp.addedCount", { count: created.length }));
      }
      resetAddForm();
      setShowAdd(false);
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (server: McpServerView, enabled: boolean) => {
    setBusyId(server.id);
    try {
      await setAcpMcpEnabled(server.id, enabled);
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleShared = async (server: McpServerView, enabled: boolean) => {
    setBusyId(server.id);
    try {
      await setAcpMcpSharedProcess(server.id, enabled);
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleAgent = async (server: McpServerView, presetId: string, enabled: boolean) => {
    setBusyId(server.id);
    try {
      await setAcpMcpAgentEnabled(server.id, presetId, enabled);
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleProbe = async (server: McpServerView) => {
    setProbingId(server.id);
    try {
      const report = await probeAcpMcpServer(server.id);
      setProbes((prev) => ({ ...prev, [server.id]: report }));
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setProbingId(null);
    }
  };

  const handleDelete = async (server: McpServerView) => {
    setBusyId(server.id);
    try {
      await deleteAcpMcpServer(server.id);
      toast.success(t("mcp.deleted", { name: server.name }));
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleStartSignIn = async (server: McpServerView) => {
    setBusyId(server.id);
    try {
      const progress = await startAcpMcpSignIn(server.id);
      if (progress.state === "waiting") {
        window.open(progress.authorization_url, "_blank", "noopener,noreferrer");
        setSignInPrompt({
          serverId: server.id,
          authUrl: progress.authorization_url,
          pasted: "",
        });
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleCompleteSignIn = async () => {
    if (!signInPrompt || !signInPrompt.pasted.trim()) return;
    setBusyId(signInPrompt.serverId);
    try {
      await completeAcpMcpSignInCallback(signInPrompt.serverId, signInPrompt.pasted.trim());
      setSignInPrompt(null);
      toast.success(t("mcp.signedIn"));
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleSignOut = async (server: McpServerView) => {
    setBusyId(server.id);
    try {
      await signOutAcpMcpServer(server.id);
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleImportDiscovered = async (item: DiscoveredMcpServer) => {
    setBusyId(item.key);
    try {
      const created = await importDiscoveredAcpMcpServer(item.key);
      toast.success(t("mcp.importedOne", { name: created.name }));
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleFileSyncToggle = async (agentId: string, enabled: boolean) => {
    try {
      const next = await setAcpMcpFileSyncConsent(agentId, enabled);
      setHostList((prev) => ({ ...prev, agent_files: next }));
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const configuredPresets = Array.from(
    new Set(acp.harnesses.map((h) => h.preset).filter(Boolean) as string[]),
  );

  return (
    <div className="flex flex-col gap-5" data-testid="acp-mcp-panel">
      {/* Built-in Research Knowledge System MCP Policy */}
      {builtinMcp && (
        <section
          className="space-y-3 rounded-xl border bg-card p-4"
          data-testid="builtin-mcp-policy"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-2">
                <Server className="size-3.5 text-muted-foreground" />
                <h3 className="text-xs font-semibold">{t("mcp.builtinPolicyTitle")}</h3>
                <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px]">
                  /mcp
                </Badge>
              </div>
              <p className="text-[11px] text-muted-foreground">
                {t("mcp.builtinPolicyHint")}
              </p>
            </div>
            <Select
              items={mcpAccessItems}
              disabled={savingPolicy}
              value={builtinMcp.access_mode}
              onValueChange={(value) =>
                void handleUpdateBuiltinMcp({
                  access_mode: value as McpAccessMode,
                })
              }
            >
              <SelectTrigger size="sm" aria-label={t("mcp.builtinAccessMode")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[
                { value: "read_only", label: t("mcpAccess.read_only") },
                { value: "curate", label: t("mcpAccess.curate") },
                { value: "full", label: t("mcpAccess.full") },
              ].map((access) => (
                <SelectItem key={access.value} value={access.value}>{access.label}</SelectItem>
              ))}
              </SelectContent>
            </Select>
          </div>
          <p className="text-[11px] text-muted-foreground">
            {t(`mcpAccess.hint.${builtinMcp.access_mode}`)}
          </p>
          <div className="grid gap-2 border-t border-border/60 pt-2.5 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/50 bg-background/50 px-3 py-2">
              <div className="min-w-0">
                <p className="text-xs font-medium">{t("mcp.enableWikiWrite")}</p>
                <p className="text-[11px] text-muted-foreground">
                  {t("mcp.enableWikiWriteHint")}
                </p>
              </div>
              <Switch
                size="sm"
                disabled={savingPolicy}
                checked={builtinMcp.enable_wiki_write}
                onCheckedChange={(checked) =>
                  void handleUpdateBuiltinMcp({ enable_wiki_write: Boolean(checked) })
                }
              />
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/50 bg-background/50 px-3 py-2">
              <div className="min-w-0">
                <p className="text-xs font-medium">{t("mcp.enableBibWrite")}</p>
                <p className="text-[11px] text-muted-foreground">
                  {t("mcp.enableBibWriteHint")}
                </p>
              </div>
              <Switch
                size="sm"
                disabled={savingPolicy}
                checked={builtinMcp.enable_bib_write}
                onCheckedChange={(checked) =>
                  void handleUpdateBuiltinMcp({ enable_bib_write: Boolean(checked) })
                }
              />
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/50 bg-background/50 px-3 py-2">
              <div className="min-w-0">
                <p className="text-xs font-medium">{t("mcp.enableHostMcpWrite")}</p>
                <p className="text-[11px] text-muted-foreground">
                  {t("mcp.enableHostMcpWriteHint")}
                </p>
              </div>
              <Switch
                size="sm"
                aria-label={t("mcp.enableHostMcpWrite")}
                data-testid="toggle-host-mcp-write"
                disabled={savingPolicy}
                checked={builtinMcp.enable_host_mcp_write}
                onCheckedChange={(checked) =>
                  void handleUpdateBuiltinMcp({ enable_host_mcp_write: Boolean(checked) })
                }
              />
            </div>
            {([
              ["recommend_skills", "recommendSkills"],
              ["recommend_wiki", "recommendWiki"],
              ["show_recommendation_status", "showRecommendationStatus"],
            ] as const).map(([key, label]) => (
              <div key={key} className="flex items-center justify-between gap-3 rounded-lg border border-border/50 bg-background/50 px-3 py-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium">{t(`mcp.${label}`)}</p>
                  <p className="text-[11px] text-muted-foreground">{t(`mcp.${label}Hint`)}</p>
                </div>
                <Switch
                  size="sm"
                  aria-label={t(`mcp.${label}`)}
                  disabled={savingPolicy}
                  checked={builtinMcp[key]}
                  onCheckedChange={(checked) => void handleUpdateBuiltinMcp({ [key]: checked })}
                />
              </div>
            ))}
          </div>
          <p className="border-t border-border/60 pt-2.5 text-[11px] leading-relaxed text-muted-foreground">
            {t("mcp.dualIntegrationHint")}
          </p>
        </section>
      )}

      {/* Toolbar */}
      <div
        className={cn(
          "flex flex-wrap items-center gap-2",
          embedded ? "justify-end" : "justify-between",
        )}
      >
        {!embedded && <p className="text-xs text-muted-foreground">{t("mcp.subtitle")}</p>}
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            {t("harnesses.refresh")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            onClick={() => setShowAdd((v) => !v)}
          >
            <Plus className="size-3.5" />
            {t("mcp.addServer")}
          </Button>
        </div>
      </div>

      {/* Add / Paste Import Form */}
      {showAdd && (
        <section className="space-y-3 rounded-xl border bg-card p-4">
          <div className="flex flex-wrap items-center gap-1.5">
            {(["paste", "acp_prompt", "http", "command"] as const).map((mode) => (
              <Button
                key={mode}
                type="button"
                size="xs"
                variant={addMode === mode ? "default" : "outline"}
                data-testid={`mcp-add-mode-${mode}`}
                onClick={() => setAddMode(mode)}
              >
                {mode === "paste" && <ClipboardPaste className="size-3" />}
                {mode === "acp_prompt" && <Sparkles className="size-3" />}
                {t(`mcp.addMode.${mode}`)}
              </Button>
            ))}
          </div>

          {addMode === "paste" ? (
            <div className="space-y-2">
              <Input
                value={pasteName}
                onChange={(e) => setPasteName(e.target.value)}
                placeholder={t("mcp.pasteNamePlaceholder")}
                className="h-8 text-xs"
              />
              <Textarea
                rows={4}
                value={pasteText}
                onChange={(e) => {
                  setPasteText(e.target.value);
                  if (pasteFailed) setPasteFailed(false);
                }}
                placeholder={t("mcp.pastePlaceholder")}
                className="font-mono text-xs"
              />
              {(looksLikeInstallPrompt(pasteText) || (pasteFailed && pasteText.trim().length > 0)) && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-[11px]">
                  <span className="text-muted-foreground">{t("mcp.pastePromptDetected")}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    data-testid="mcp-switch-to-acp-install"
                    onClick={switchPasteToAcpInstall}
                  >
                    <Sparkles className="size-3" />
                    {t("mcp.switchToAcpInstall")}
                  </Button>
                </div>
              )}
            </div>
          ) : addMode === "acp_prompt" ? (
            <div className="space-y-2.5" data-testid="mcp-acp-install-form">
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {t("mcp.acpPromptHint")}
              </p>
              {enabledHarnesses.length === 0 ? (
                <div className="rounded-lg border border-dashed px-3 py-2 text-[11px] text-muted-foreground">
                  {t("mcp.noEnabledHarness")}
                </div>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2">
                  <Select
                    items={enabledHarnesses.map((h) => ({ value: h.id, label: h.name }))}
                    value={selectedInstallHarnessId}
                    onValueChange={(value) => setInstallHarnessId(value as string)}
                  >
                    <SelectTrigger size="sm" aria-label={t("mcp.acpHarnessLabel")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {enabledHarnesses.map((h) => (
                        <SelectItem key={h.id} value={h.id}>
                          {h.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    value={installPreferredName}
                    onChange={(e) => setInstallPreferredName(e.target.value)}
                    placeholder={t("mcp.acpPreferredNamePlaceholder")}
                    className="h-8 text-xs"
                  />
                </div>
              )}
              <Textarea
                rows={4}
                value={installPrompt}
                onChange={(e) => setInstallPrompt(e.target.value)}
                placeholder={t("mcp.acpPromptPlaceholder")}
                data-testid="mcp-acp-prompt-input"
                className="text-xs"
              />
              <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
                <Switch
                  size="sm"
                  checked={installSharedProcess}
                  onCheckedChange={(checked) => setInstallSharedProcess(Boolean(checked))}
                />
                <span>{t("mcp.shareAcrossSessions")}</span>
              </label>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="grid gap-2 sm:grid-cols-2">
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t("mcp.namePlaceholder")}
                  className="h-8 text-xs"
                />
                {addMode === "http" ? (
                  <Input
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="https://mcp.example.com/mcp"
                    className="h-8 font-mono text-xs"
                  />
                ) : (
                  <Input
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder="npx / uvx / /path/to/server"
                    className="h-8 font-mono text-xs"
                  />
                )}
              </div>
              {addMode === "command" && (
                <Textarea
                  rows={2}
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder={t("harnesses.argsPlaceholder")}
                  className="font-mono text-xs"
                />
              )}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {addMode === "http" ? t("mcp.sealedHeaders") : t("mcp.sealedEnv")}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setSecrets((rows) => [...rows, { key: "", value: "" }])}
                  >
                    <Plus className="size-3" />
                    {t("mcp.addSecretRow")}
                  </Button>
                </div>
                {secrets.map((row, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <Input
                      value={row.key}
                      onChange={(e) =>
                        setSecrets((prev) =>
                          prev.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)),
                        )
                      }
                      placeholder={addMode === "http" ? "Authorization" : "API_KEY"}
                      className="h-7 flex-1 font-mono text-xs"
                    />
                    <Input
                      type="password"
                      value={row.value}
                      onChange={(e) =>
                        setSecrets((prev) =>
                          prev.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)),
                        )
                      }
                      placeholder={t("mcp.secretValuePlaceholder")}
                      className="h-7 flex-1 font-mono text-xs"
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setSecrets((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <Trash2 className="size-3" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                resetAddForm();
                setShowAdd(false);
              }}
            >
              {t("harnesses.cancel")}
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={saving || (addMode === "acp_prompt" && enabledHarnesses.length === 0)}
              data-testid="mcp-add-submit"
              onClick={() => void handleAdd()}
            >
              {saving
                ? t("harnesses.saving")
                : addMode === "acp_prompt"
                  ? t("mcp.startAcpInstall")
                  : t("harnesses.save")}
            </Button>
          </div>
        </section>
      )}

      {/* OAuth Manual Callback Prompt */}
      {signInPrompt && (
        <section className="space-y-2 rounded-xl border border-primary/40 bg-card p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">{t("mcp.signInWaiting")}</span>
            <a
              href={signInPrompt.authUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-primary underline"
            >
              {t("mcp.openAuthPage")}
              <ExternalLink className="size-3" />
            </a>
          </div>
          <div className="flex items-center gap-2">
            <Input
              value={signInPrompt.pasted}
              onChange={(e) => setSignInPrompt({ ...signInPrompt, pasted: e.target.value })}
              placeholder={t("mcp.pasteCallbackPlaceholder")}
              className="h-7 flex-1 font-mono text-xs"
            />
            <Button type="button" size="xs" onClick={() => void handleCompleteSignIn()}>
              {t("mcp.completeSignIn")}
            </Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setSignInPrompt(null)}>
              {t("harnesses.cancel")}
            </Button>
          </div>
        </section>
      )}

      {/* Host Server List */}
      <section className="space-y-2">
        {hostList.servers.length === 0 ? (
          <div className="rounded-xl border border-dashed p-5 text-center text-xs text-muted-foreground">
            {t("mcp.empty")}
          </div>
        ) : (
          hostList.servers.map((server) => {
            const probe = probes[server.id];
            const isBusy = busyId === server.id;
            return (
              <div
                key={server.id}
                className="space-y-2.5 rounded-xl border bg-card p-3.5 text-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Server className="size-3.5 text-muted-foreground" />
                      <span className="font-medium">{server.name}</span>
                      <Badge variant="outline" className="text-[10px] uppercase">
                        {server.transport}
                      </Badge>
                      {server.shared_process && (
                        <Badge variant="secondary" className="gap-1 text-[10px]">
                          <Share2 className="size-2.5" />
                          {t("mcp.sharedProcess")}
                        </Badge>
                      )}
                      {server.sign_in && (
                        <Badge
                          variant={server.sign_in.state === "signed_in" ? "default" : "destructive"}
                          className="text-[10px]"
                        >
                          {t(`mcp.signInState.${server.sign_in.state}`)}
                        </Badge>
                      )}
                    </div>
                    <div className="truncate font-mono text-[11px] text-muted-foreground">
                      {server.detail}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Switch
                      checked={server.enabled}
                      disabled={isBusy}
                      aria-label={server.name}
                      onCheckedChange={(checked) => void handleToggleEnabled(server, checked)}
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={probingId === server.id}
                      onClick={() => void handleProbe(server)}
                    >
                      <Activity
                        className={cn("size-3", probingId === server.id && "animate-pulse")}
                      />
                      {t("harnesses.probe")}
                    </Button>
                    {server.sign_in && server.sign_in.state !== "signed_in" && (
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={isBusy}
                        onClick={() => void handleStartSignIn(server)}
                      >
                        <KeyRound className="size-3" />
                        {t("mcp.signIn")}
                      </Button>
                    )}
                    {server.sign_in?.state === "signed_in" && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => void handleSignOut(server)}
                      >
                        <LogOut className="size-3" />
                        {t("mcp.signOut")}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={isBusy}
                      onClick={() => void handleDelete(server)}
                    >
                      <Trash2 className="size-3 text-destructive" />
                    </Button>
                  </div>
                </div>

                {/* Secondary options: shared process (stdio) + per-harness toggles */}
                <div className="flex flex-wrap items-center gap-3 border-t pt-2 text-[11px] text-muted-foreground">
                  {server.transport === "stdio" && (
                    <label className="flex items-center gap-1.5">
                      <Switch
                        checked={server.shared_process}
                        disabled={isBusy}
                        onCheckedChange={(checked) => void handleToggleShared(server, checked)}
                      />
                      <span>{t("mcp.shareAcrossSessions")}</span>
                    </label>
                  )}
                  {configuredPresets.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1">
                      <span>{t("mcp.enabledFor")}</span>
                      {configuredPresets.map((presetId) => {
                        const on = !server.agents_off.includes(presetId);
                        return (
                          <button
                            key={presetId}
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleToggleAgent(server, presetId, !on)}
                            className={cn(
                              "rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors",
                              on
                                ? "border-primary/40 bg-primary/10 text-foreground"
                                : "border-border bg-muted/40 text-muted-foreground line-through",
                            )}
                          >
                            {presetId}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Probe result */}
                {probe && (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5 text-[11px]">
                    {probe.ok ? (
                      <>
                        <CheckCircle2 className="size-3.5 text-emerald-600" />
                        <span>
                          {t("mcp.probeOk", {
                            count: probe.tool_count ?? probe.tools.length,
                            ms: probe.latency_ms,
                          })}
                        </span>
                        {probe.tools.length > 0 && (
                          <span className="truncate font-mono text-muted-foreground">
                            {probe.tools.slice(0, 6).join(", ")}
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        <XCircle className="size-3.5 text-destructive" />
                        <span className="text-destructive">{probe.error || t("mcp.probeFail")}</span>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>

      {/* CLI File Sync Consent (Grok / Cursor / Droid / Antigravity) */}
      <section className="space-y-2 rounded-xl border bg-card p-3.5 text-xs">
        <div>
          <h4 className="font-medium">{t("mcp.fileSyncTitle")}</h4>
          <p className="text-[11px] text-muted-foreground">{t("mcp.fileSyncHint")}</p>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {FILE_SYNC_AGENTS.map((agent) => {
            const on = Boolean(hostList.agent_files[agent.id]);
            return (
              <div
                key={agent.id}
                className="flex items-center justify-between rounded-lg border px-2.5 py-1.5"
              >
                <span className="font-medium">{agent.label}</span>
                <Switch
                  checked={on}
                  onCheckedChange={(checked) => void handleFileSyncToggle(agent.id, checked)}
                />
              </div>
            );
          })}
        </div>
      </section>

      {/* Discovered from harness configs */}
      {discovered.length > 0 && (
        <section className="space-y-2 rounded-xl border bg-card p-3.5 text-xs">
          <div className="flex items-center gap-1.5">
            <Radar className="size-3.5 text-muted-foreground" />
            <h4 className="font-medium">{t("mcp.discoveredTitle")}</h4>
          </div>
          <div className="space-y-1.5">
            {discovered.map((item) => (
              <div
                key={item.key}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium">{item.name}</span>
                    <Badge variant="outline" className="text-[10px]">
                      {item.agents.join(", ")}
                    </Badge>
                  </div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground">
                    {item.detail}
                  </div>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busyId === item.key}
                  onClick={() => void handleImportDiscovered(item)}
                >
                  {t("mcp.import")}
                </Button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

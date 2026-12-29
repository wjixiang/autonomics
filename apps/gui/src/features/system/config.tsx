import { EmbeddingIndexStatus } from "./embedding-index-status";
import { ManagedEmbedding } from "./managed-embedding";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { gatewayRequest } from "@/gateway";
import {
  BookOpen,
  Box,
  Code2,
  Database,
  Globe,
  KeyRound,
  Palette,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Gauge,
  Sparkles,
  Terminal,
} from "lucide-react";
import { toast } from "sonner";
import type {
  EmbeddingConfig,
  StateSnapshot,
} from "@/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { areAgentSoundsEnabled, setAgentSoundsEnabled, soundEvents } from "@/lib/agent-sound";
import { AgentSoundSettings } from "./agent-sound-settings";
import { cn } from "@/lib/utils";
import { useTheme } from "@/hooks/use-theme";
import { setThemeMode, type ThemeMode } from "@/lib/theme";
import { setLanguage } from "@/i18n";
import { languages } from "@/i18n/languages";
import { openPalette } from "@/app/workbench/command-registry";
import { AcpHarnessesView, AcpMcpPanel, AcpSkillCatalog, AcpUsageSettings, LspSettings } from "@/features/acp";
import { RemoteHostsPanel } from "./remote-hosts-panel";
import { ExternalResourcesPanel } from "./external-resources-panel";
import { WikiPreferencesPanel } from "./wiki-preferences-panel";
import { BrowserPreferencesPanel } from "./browser-preferences-panel";
import {
  SettingsCard,
  SettingsCardFooter,
  SettingsRow,
  SettingsSearchResults,
  SettingsSection,
  SettingsShell,
  type SettingsNavGroup,
  type SettingsSearchEntry,
} from "./settings-layout";

type DisplaySettings = StateSnapshot["display_settings"];

const embeddingTabClass = cn(
  "h-full min-w-0 gap-2 rounded-none border-0 px-2 focus-visible:ring-inset",
  "data-active:font-semibold data-active:text-primary dark:data-active:text-primary data-active:hover:text-primary dark:data-active:hover:text-primary",
  "after:rounded-full after:bg-primary group-data-horizontal/tabs:after:bottom-[-1px]",
);

type SettingsTabId =
  | "general"
  | "external-resources"
  | "remote-hosts"
  | "appearance"
  | "browser"
  | "lsp"
  | "monaco"
  | "wiki"
  | "embedding"
  | "acp"
  | "acp-mcp"
  | "acp-skills"
  | "acp-usage";

function normalizeSettingsTab(tab?: string): SettingsTabId {
  switch (tab) {
    case "remote-hosts":
    case "general":
    case "external-resources":
    case "appearance":
    case "browser":
    case "lsp":
    case "monaco":
    case "wiki":
    case "embedding":
    case "acp":
    case "acp-mcp":
    case "acp-skills":
    case "acp-usage":
      return tab;
    case "bib":
      return "embedding";
    case "wiki-preferences":
      return "wiki";
    case "external":
    case "resources":
      return "external-resources";
    case "mcp":
      return "acp-mcp";
    case "skills":
      return "acp-skills";
    case "usage":
      return "acp-usage";
    case "settings":
      return "appearance";
    default:
      return "general";
  }
}

const MonacoSettingsForm = lazy(() => import("@/components/editor/monaco-settings-form").then(module => ({ default: module.MonacoSettingsForm })));

export function ConfigView({
  display,
  saveDisplay,
  initialTab = "general",
  requestedTab,
  requestedTabNonce,
}: {
  display: DisplaySettings;
  saveDisplay: (key: keyof DisplaySettings, value: boolean) => Promise<void>;
  initialTab?: string;
  requestedTab?: string;
  requestedTabNonce?: number;
}) {
  const { t, i18n } = useTranslation("system");
  const { mode: themeMode } = useTheme();
  const [activeTab, setActiveTab] = useState<SettingsTabId>(() =>
    normalizeSettingsTab(requestedTab ?? initialTab),
  );
  const [soundsEnabled, setSoundsEnabled] = useState(areAgentSoundsEnabled);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<string | null>(null);

  const [embeddingPanel, setEmbeddingPanel] = useState<"builtin" | "external">("builtin");
  const [embedding, setEmbedding] = useState<EmbeddingConfig | null>(null);
  const [embeddingSaving, setEmbeddingSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (requestedTab) {
      const tab = normalizeSettingsTab(requestedTab);
      setActiveTab(tab);
      // Wiki and bibliography shortcuts target the built-in index controls.
      if (tab === "embedding") setEmbeddingPanel("builtin");
      setSearchQuery("");
    }
  }, [requestedTab, requestedTabNonce]);

  const loadEmbedding = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const config: EmbeddingConfig = await gatewayRequest("GET", "/embedding-config");
      setEmbedding(config);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab === "embedding" && embeddingPanel === "external" && !embedding && !loading && !error) {
      void loadEmbedding();
    }
  }, [activeTab, embeddingPanel, embedding, loading, error, loadEmbedding]);

  // Scroll to a targeted setting after jumping from search, or reset to top on tab switch.
  useEffect(() => {
    const target = pendingFocusRef.current;
    if (target) {
      pendingFocusRef.current = null;
      const frame = requestAnimationFrame(() => {
        const element = viewportRef.current?.querySelector<HTMLElement>(
          `[data-setting-id="${CSS.escape(target)}"]`,
        );
        if (element) {
          element.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        setHighlightedId(target);
      });
      const timer = window.setTimeout(() => setHighlightedId(null), 1800);
      return () => {
        cancelAnimationFrame(frame);
        window.clearTimeout(timer);
      };
    }
    viewportRef.current?.scrollTo({ top: 0 });
  }, [activeTab, searchQuery]);

  const saveEmbedding = async (config: EmbeddingConfig) => {
    setEmbeddingSaving(true);
    try {
      const response = await gatewayRequest("PUT", "/embedding-config", { config });
      setEmbedding(response);
      toast.success(t("config.embeddingSaved"));
    } catch (cause) {
      toast.error(String(cause));
    } finally {
      setEmbeddingSaving(false);
    }
  };

  const searchIndex = useMemo<SettingsSearchEntry[]>(() => {
    const entries: SettingsSearchEntry[] = [
      {
        id: "general.language",
        tab: "general",
        tabLabel: t("config.tabs.general"),
        sectionLabel: t("config.tabs.general"),
        title: t("config.language"),
        description: t("config.languageHint"),
        keywords: "language locale english chinese i18n 语言 中文 英文",
        targetId: "language",
      },
      {
        id: "general.agentSoundsEnabled",
        tab: "general",
        tabLabel: t("config.tabs.general"),
        sectionLabel: t("config.agentSounds"),
        title: t("config.agentSoundsEnabled"),
        description: t("config.agentSoundsEnabledHint"),
        keywords: "agent notification audio sound mute enable disable 通知音频 提示音 开关 静音",
        targetId: "agent-sounds-enabled",
      },
      ...soundEvents.map((event): SettingsSearchEntry => ({
        id: `general.${event}Sound`,
        tab: "general",
        tabLabel: t("config.tabs.general"),
        sectionLabel: t("config.agentSounds"),
        title: t(`config.${event}Sound`),
        description: t(`config.${event}SoundHint`),
        keywords: "agent notification sound volume tone custom audio 提示音 音量 静音 通知 音色 自定义 音效 音频",
        targetId: `${event}-sound`,
      })),
      {
        id: "general.reload",
        tab: "general",
        tabLabel: t("config.tabs.general"),
        sectionLabel: t("config.tabs.general"),
        title: t("config.reloadConfig"),
        description: t("config.reloadConfigHint"),
        keywords: "reload sync refresh daemon configuration 同步 重新加载 刷新",
        targetId: "reload-config",
      },
      {
        id: "general.commandPalette",
        tab: "general",
        tabLabel: t("config.tabs.general"),
        sectionLabel: t("config.workspaceSection"),
        title: t("config.commandPalette"),
        description: t("config.commandPaletteHint"),
        keywords: "command palette shortcut ctrl+k quick open 命令面板 快捷键",
        targetId: "command-palette",
      },
      {
        id: "appearance.theme",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.tabs.appearance"),
        title: t("config.appearance"),
        description: t("config.appearanceHint"),
        keywords: "theme dark light system color scheme 外观 主题 深色 浅色 配色",
        targetId: "color-theme",
      },
      {
        id: "appearance.collapseThinking",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.display"),
        title: t("config.collapseThinking"),
        description: t("config.collapseThinkingHint"),
        keywords: "display collapse thinking reasoning transcript 折叠 思考 显示",
        targetId: "collapse-thinking",
      },
      {
        id: "appearance.collapseToolCalls",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.display"),
        title: t("config.collapseToolCalls"),
        description: t("config.collapseToolCallsHint"),
        keywords: "display collapse tool calls transcript 折叠 工具调用",
        targetId: "collapse-tool-calls",
      },
      {
        id: "appearance.collapseToolResults",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.display"),
        title: t("config.collapseToolResults"),
        description: t("config.collapseToolResultsHint"),
        keywords: "display collapse tool results output transcript 折叠 工具结果",
        targetId: "collapse-tool-results",
      },
      {
        id: "appearance.showToolResults",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.display"),
        title: t("config.showToolResults"),
        description: t("config.showToolResultsHint"),
        keywords: "display show hide tool calls results output transcript 显示 隐藏 工具调用结果",
        targetId: "show-tool-results",
      },
      {
        id: "appearance.showTurnDiffs",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.display"),
        title: t("config.showTurnDiffs"),
        description: t("config.showTurnDiffsHint"),
        keywords: "display show hide turn diff changed files summary transcript 显示 隐藏 文件变更 差异 摘要",
        targetId: "show-turn-diffs",
      },
      {
        id: "appearance.collapseTurnDiffs",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.display"),
        title: t("config.collapseTurnDiffs"),
        description: t("config.collapseTurnDiffsHint"),
        keywords: "display collapse expand turn diff changed files default transcript 折叠 收起 展开 文件变更 差异 默认",
        targetId: "collapse-turn-diffs",
      },
      {
        id: "appearance.showTurnImages",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.mediaSection"),
        title: t("config.showTurnImages"),
        description: t("config.showTurnImagesHint"),
        keywords: "display image media gallery turn strip generated tool output 图片 图像 渲染 画廊",
        targetId: "show-turn-images",
      },
      {
        id: "appearance.showWorkspaceDiskImages",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.mediaSection"),
        title: t("config.showWorkspaceDiskImages"),
        description: t("config.showWorkspaceDiskImagesHint"),
        keywords: "display image disk workspace script plot matplotlib auto surface 图片 落盘 自动发现 工作区",
        targetId: "show-workspace-disk-images",
      },
      {
        id: "appearance.showViewedImages",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.mediaSection"),
        title: t("config.showViewedImages"),
        description: t("config.showViewedImagesHint"),
        keywords: "display image viewed read_file screenshot pill 查看 图片 读取",
        targetId: "show-viewed-images",
      },
      {
        id: "appearance.renderMarkdownLocalImages",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.mediaSection"),
        title: t("config.renderMarkdownLocalImages"),
        description: t("config.renderMarkdownLocalImagesHint"),
        keywords: "display markdown local image inline file uri 内联 本地图片 Markdown",
        targetId: "render-markdown-local-images",
      },
      {
        id: "appearance.autoPreviewImageLinks",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.mediaSection"),
        title: t("config.autoPreviewImageLinks"),
        description: t("config.autoPreviewImageLinksHint"),
        keywords: "display markdown link image auto preview 链接 自动预览 图片",
        targetId: "auto-preview-image-links",
      },
      {
        id: "appearance.renderInlineVisuals",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.mediaSection"),
        title: t("config.renderInlineVisuals"),
        description: t("config.renderInlineVisualsHint"),
        keywords: "display inline visual html iframe chart diagram orca-visual autonomics-visual 内联 可视化 图表",
        targetId: "render-inline-visuals",
      },
      {
        id: "appearance.restrictImagesToWorkspace",
        tab: "appearance",
        tabLabel: t("config.tabs.appearance"),
        sectionLabel: t("config.mediaSection"),
        title: t("config.restrictImagesToWorkspace"),
        description: t("config.restrictImagesToWorkspaceHint"),
        keywords: "security image path workspace restrict outside scratch 安全 限制 工作区 本地路径",
        targetId: "restrict-images-to-workspace",
      },
      {
        id: "lsp.access",
        tab: "lsp",
        tabLabel: t("lsp.tab"),
        sectionLabel: t("lsp.tab"),
        title: t("lsp.tab"),
        description: t("lsp.description"),
        keywords: "lsp texlab latex tex hover completion diagnostics definition 语言服务器 补全 跳转 悬停 诊断",
        targetId: "lsp-access",
      },
      {
        id: "monaco.editor",
        tab: "monaco",
        tabLabel: t("monaco.tab"),
        sectionLabel: t("monaco.tab"),
        title: t("monaco.settings"),
        description: t("monaco.description"),
        keywords: "monaco editor font size tab width indentation word wrap line numbers minimap theme font family wrap column detect indentation spaces 编辑器 字体 字号 缩进 换行 换行列 行号 缩略图 主题 空格",
        targetId: "monaco-editor",
      },
      {
        id: "embedding.index",
        tab: "embedding",
        tabLabel: t("config.tabs.embedding"),
        sectionLabel: t("indexStatus.title"),
        title: t("indexStatus.title"),
        description: t("indexStatus.description"),
        keywords: "wiki bibliography semantic index status progress embedding chunks enable disable 知识库 文献库 语言嵌入 索引情况 建库进度 分块 启用 Wiki 索引 启用文献库索引 停用",
        targetId: "embedding-index",
      },
      {
        id: "embedding.device",
        tab: "embedding",
        tabLabel: t("config.tabs.embedding"),
        sectionLabel: t("indexStatus.title"),
        title: t("indexStatus.device"),
        description: t("indexStatus.deviceHint"),
        keywords: "GPU CPU Vulkan Metal Harrier built-in model inference acceleration 内置模型 硬件加速 推理设备 显卡",
        targetId: "embedding-device",
      },
      {
        id: "embedding.service",
        tab: "embedding",
        tabLabel: t("config.tabs.embedding"),
        sectionLabel: t("config.embeddingModel"),
        title: t("config.embeddingModel"),
        description: t("config.embeddingHint"),
        keywords: "embedding semantic search vector external service ollama openai base url batch timeout 外部服务 嵌入 语义搜索 向量",
        targetId: "embedding-enabled",
      },
      {
        id: "external.pubmed",
        tab: "external-resources",
        tabLabel: t("config.tabs.externalResources"),
        sectionLabel: t("config.externalResources.title"),
        title: t("config.externalResources.groups.pubmed.title"),
        description: t("config.externalResources.groups.pubmed.description"),
        keywords: "pubmed ncbi eutils api key email tool literature 文献 密钥 外部资源",
        targetId: "ext-pubmed",
      },
      {
        id: "external.openalex",
        tab: "external-resources",
        tabLabel: t("config.tabs.externalResources"),
        sectionLabel: t("config.externalResources.title"),
        title: t("config.externalResources.groups.openalex.title"),
        description: t("config.externalResources.groups.openalex.description"),
        keywords: "openalex api key literature 文献 密钥 外部资源",
        targetId: "ext-openalex",
      },
      {
        id: "external.crossref",
        tab: "external-resources",
        tabLabel: t("config.tabs.externalResources"),
        sectionLabel: t("config.externalResources.title"),
        title: t("config.externalResources.groups.crossref.title"),
        description: t("config.externalResources.groups.crossref.description"),
        keywords: "crossref mailto plus token doi polite pool literature 文献 密钥 外部资源",
        targetId: "ext-crossref",
      },
      {
        id: "external.s2",
        tab: "external-resources",
        tabLabel: t("config.tabs.externalResources"),
        sectionLabel: t("config.externalResources.title"),
        title: t("config.externalResources.groups.semanticScholar.title"),
        description: t("config.externalResources.groups.semanticScholar.description"),
        keywords: "semantic scholar s2 api key citations literature 文献 密钥 外部资源",
        targetId: "ext-semantic-scholar",
      },
      {
        id: "wiki.viewMode",
        tab: "wiki",
        tabLabel: t("config.tabs.wiki"),
        sectionLabel: t("config.wikiPrefs.canvasSection"),
        title: t("config.wikiPrefs.defaultViewMode"),
        description: t("config.wikiPrefs.defaultViewModeHint"),
        keywords: "wiki canvas tiling bsp master-stack layout view 画布 平铺 布局 视图",
        targetId: "wiki-default-view-mode",
      },
      {
        id: "wiki.snapGrid",
        tab: "wiki",
        tabLabel: t("config.tabs.wiki"),
        sectionLabel: t("config.wikiPrefs.canvasSection"),
        title: t("config.wikiPrefs.snapToGrid"),
        description: t("config.wikiPrefs.snapToGridHint"),
        keywords: "wiki canvas snap grid align objects readonly 画布 吸附 网格 只读",
        targetId: "wiki-snap-grid",
      },
      {
        id: "wiki.editingMode",
        tab: "wiki",
        tabLabel: t("config.tabs.wiki"),
        sectionLabel: t("config.wikiPrefs.editorSection"),
        title: t("config.wikiPrefs.editingMode"),
        description: t("config.wikiPrefs.editingModeHint"),
        keywords: "wiki markdown editor live preview source outline spellcheck brackets 编辑器 实时预览 源码 大纲 拼写 双链",
        targetId: "wiki-editing-mode",
      },
      {
        id: "wiki.hoverPreview",
        tab: "wiki",
        tabLabel: t("config.tabs.wiki"),
        sectionLabel: t("config.wikiPrefs.readingSection"),
        title: t("config.wikiPrefs.hoverPreview"),
        description: t("config.wikiPrefs.hoverPreviewHint"),
        keywords: "wiki wikilink hover preview card properties tags aliases 悬停 预览 属性 标签 别名",
        targetId: "wiki-hover-preview",
      },
      {
        id: "acp.harnesses",
        tab: "acp",
        tabLabel: t("config.tabs.acpHarnesses"),
        sectionLabel: t("config.tabs.acpHarnesses"),
        title: t("config.tabs.acpHarnesses"),
        description: t("config.acpHint"),
        keywords: "acp harness external agent claude codex registry probe 外部 agent",
      },
      {
        id: "acp.defaultHarness",
        tab: "acp",
        tabLabel: t("config.tabs.acpHarnesses"),
        sectionLabel: t("config.tabs.acpHarnesses"),
        title: t("config.acpDefaultHarness"),
        description: t("config.acpDefaultHarnessHint"),
        keywords: "acp default harness task dispatch 默认 任务 派发",
        targetId: "acp-default-harness",
      },
      {
        id: "acp.defaultPermissionMode",
        tab: "acp",
        tabLabel: t("config.tabs.acpHarnesses"),
        sectionLabel: t("config.tabs.acpHarnesses"),
        title: t("config.acpDefaultPermission"),
        description: t("config.acpDefaultPermissionHint"),
        keywords: "acp default permission mode launch ask auto allow workspace all 默认 启动 权限 策略 自动放行",
        targetId: "acp-default-permission",
      },
      {
        id: "acp.mcp",
        tab: "acp-mcp",
        tabLabel: t("config.tabs.acpMcp"),
        sectionLabel: t("config.tabs.acpMcp"),
        title: t("config.tabs.acpMcp"),
        description: t("config.acpMcpHint"),
        keywords: "acp mcp server stdio http sse oauth vault relay 服务 工具",
      },
      {
        id: "acp.skills",
        tab: "acp-skills",
        tabLabel: t("config.tabs.acpSkills"),
        sectionLabel: t("config.tabs.acpSkills"),
        title: t("config.tabs.acpSkills"),
        description: t("config.acpSkillsHint"),
        keywords: "acp skill skills github install harness 技能 安装",
      },
      {
        id: "acp.usage",
        tab: "acp-usage",
        tabLabel: t("config.tabs.acpUsage"),
        sectionLabel: t("config.tabs.acpUsage"),
        title: t("config.tabs.acpUsage"),
        description: t("config.acpUsageHint"),
        keywords: "acp usage quota rate limit status bar claude codex 用量 额度 限流",
      },
    ];

    if (window.autonomicsBrowser) {
      for (const [id, title, description] of [
        ["browser-home", t("browser.home"), t("browser.homeHint")],
        ["browser-search", t("browser.engine"), t("browser.engineHint")],
      ]) {
        entries.push({ id, tab: "browser", tabLabel: t("browser.title"), sectionLabel: t("browser.title"), title, description, targetId: id });
      }
    }
    return entries;
  }, [t]);

  const searchMatches = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return [];
    return searchIndex.filter((entry) => {
      const haystack = `${entry.title} ${entry.description ?? ""} ${entry.sectionLabel} ${entry.tabLabel} ${entry.keywords ?? ""}`.toLowerCase();
      return haystack.includes(needle);
    });
  }, [searchIndex, searchQuery]);

  const matchedTabs = useMemo(
    () => new Set(searchMatches.map((entry) => entry.tab)),
    [searchMatches],
  );

  const navGroups = useMemo<SettingsNavGroup[]>(() => {
    const tabKeywords = (tab: SettingsTabId, base: string) =>
      matchedTabs.has(tab) && searchQuery.trim() ? `${base} ${searchQuery.trim()}` : base;

    return [
      {
        id: "options",
        title: t("config.nav.options"),
        items: [
          {
            id: "general",
            label: t("config.tabs.general"),
            icon: <SlidersHorizontal />,
            keywords: tabKeywords("general", "general language workspace reset reload 通用 语言 工作台"),
          },
          {
            id: "remote-hosts",
            label: t("config.tabs.remoteHosts"),
            icon: <Terminal />,
            keywords: "SSH hosts remote 远程主机",
          },
          {
            id: "external-resources",
            label: t("config.tabs.externalResources"),
            icon: <KeyRound />,
            keywords: tabKeywords(
              "external-resources",
              "external resources pubmed ncbi eutils openalex crossref semantic scholar s2 api key token 外部资源 文献 数据源 密钥",
            ),
          },
          {
            id: "appearance",
            label: t("config.tabs.appearance"),
            icon: <Palette />,
            keywords: tabKeywords("appearance", "appearance theme dark light display collapse thinking 外观 主题 显示 折叠"),
          },
          {
            id: "monaco",
            label: t("monaco.tab"),
            icon: <Code2 />,
            keywords: tabKeywords("monaco", "monaco editor options 编辑器 配置"),
          },
          {
            id: "lsp",
            label: t("lsp.tab"),
            icon: <Server />,
            keywords: tabKeywords("lsp", "language servers LSP 语言服务"),
          },
          ...(window.autonomicsBrowser ? [{
            id: "browser",
            label: t("browser.title"),
            icon: <Globe />,
            keywords: tabKeywords("browser", "browser homepage start page search engine 浏览器 主页 搜索引擎"),
          }] : []),
          {
            id: "wiki",
            label: t("config.tabs.wiki"),
            icon: <BookOpen />,
            keywords: tabKeywords(
              "wiki",
              "wiki canvas tiling markdown editor live preview source snap grid hover preview properties 知识库 画布 平铺 编辑器 预览",
            ),
          },
        ],
      },
      {
        id: "ai",
        title: t("config.nav.ai"),
        items: [
          {
            id: "embedding",
            label: t("config.tabs.embedding"),
            icon: <Database />,
            keywords: tabKeywords("embedding", "embedding semantic search vector ollama 嵌入 语义搜索"),
          },
        ],
      },
      {
        id: "extensions",
        title: t("config.nav.extensions"),
        items: [
          {
            id: "acp",
            label: t("config.tabs.acpHarnesses"),
            icon: <Terminal />,
            keywords: tabKeywords("acp", "acp harness external claude codex registry 外部"),
          },
          {
            id: "acp-mcp",
            label: t("config.tabs.acpMcp"),
            icon: <Server />,
            keywords: tabKeywords("acp-mcp", "acp mcp servers stdio http sse oauth relay 服务"),
          },
          {
            id: "acp-skills",
            label: t("config.tabs.acpSkills"),
            icon: <Sparkles />,
            keywords: tabKeywords("acp-skills", "acp skills skill github install 技能"),
          },
          {
            id: "acp-usage",
            label: t("config.tabs.acpUsage"),
            icon: <Gauge />,
            keywords: tabKeywords("acp-usage", "acp usage quota rate limit 用量 额度"),
          },
        ],
      },
    ];
  }, [matchedTabs, searchQuery, t]);

  const handleSelectTab = useCallback((id: string) => {
    setActiveTab(normalizeSettingsTab(id));
    setSearchQuery("");
  }, []);

  const handleSelectSearchEntry = useCallback((entry: SettingsSearchEntry) => {
    pendingFocusRef.current = entry.targetId ?? null;
    if (entry.tab === "embedding") {
      setEmbeddingPanel(entry.id === "embedding.service" ? "external" : "builtin");
    }
    setActiveTab(normalizeSettingsTab(entry.tab));
    setSearchQuery("");
  }, []);

  const searching = searchQuery.trim().length > 0;
  const isWideTab =
    !searching &&
    (activeTab === "acp" ||
      activeTab === "acp-mcp" ||
      activeTab === "acp-skills" ||
      activeTab === "acp-usage");

  return (
    <SettingsShell
      groups={navGroups}
      activeTab={activeTab}
      onSelectTab={handleSelectTab}
      query={searchQuery}
      onQueryChange={setSearchQuery}
      searchPlaceholder={t("config.search")}
      searchClearLabel={t("config.searchClear")}
      searchEmptyLabel={t("config.searchEmpty")}
      navLabel={t("config.navLabel")}
      viewportLabel={t("config.title")}
      viewportRef={viewportRef}
      wide={isWideTab}
    >
      {searching && (
        <SettingsSearchResults
          query={searchQuery}
          entries={searchMatches}
          onSelectEntry={handleSelectSearchEntry}
          title={t("config.searchResults")}
          emptyTitle={t("config.searchEmpty")}
          emptyHint={t("config.searchEmptyHint")}
        />
      )}

      {!searching && activeTab === "general" && (
        <>
          <SettingsCard>
            <SettingsRow
              id="language"
              highlighted={highlightedId === "language"}
              title={t("config.language")}
              description={t("config.languageHint")}
            >
              <Select
                value={i18n.language === "en" ? "en" : "zh"}
                onValueChange={(value) => {
                  if (value === "zh" || value === "en") setLanguage(value);
                }}
              >
                <SelectTrigger aria-label={t("config.language")} className="min-w-36">
                  <SelectValue>
                    {() =>
                      languages.find((lang) => lang.value === (i18n.language === "en" ? "en" : "zh"))
                        ?.label ?? i18n.language
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent align="end" alignItemWithTrigger={false}>
                  {languages.map((lang) => (
                    <SelectItem key={lang.value} value={lang.value}>
                      {lang.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingsRow>
            <SettingsRow
              id="reload-config"
              highlighted={highlightedId === "reload-config"}
              title={t("config.reloadConfig")}
              description={t("config.reloadConfigHint")}
            >
              <Button
                size="sm"
                variant="secondary"
                className="border border-border/60"
                onClick={() =>
                  void loadEmbedding().then(() => toast.success(t("config.configReloaded")))
                }
              >
                <RefreshCw /> {t("config.reload")}
              </Button>
            </SettingsRow>
          </SettingsCard>

          <SettingsSection heading={t("config.agentSounds")} description={t("config.customSoundHint")}>
            <SettingsCard>
              <SettingsRow
                id="agent-sounds-enabled"
                highlighted={highlightedId === "agent-sounds-enabled"}
                inlineOnMobile
                title={t("config.agentSoundsEnabled")}
                description={t("config.agentSoundsEnabledHint")}
              >
                <Switch
                  aria-label={t("config.agentSoundsEnabled")}
                  checked={soundsEnabled}
                  onCheckedChange={(checked) => {
                    setAgentSoundsEnabled(checked);
                    setSoundsEnabled(checked);
                  }}
                />
              </SettingsRow>
              {soundEvents.map((event) => (
                <AgentSoundSettings
                  key={event}
                  event={event}
                  enabled={soundsEnabled}
                  highlighted={highlightedId === `${event}-sound`}
                />
              ))}
            </SettingsCard>
          </SettingsSection>

          <SettingsSection heading={t("config.workspaceSection")}>
            <SettingsCard>
              <SettingsRow
                id="command-palette"
                highlighted={highlightedId === "command-palette"}
                title={t("config.commandPalette")}
                description={t("config.commandPaletteHint")}
              >
                <Button
                  size="sm"
                  variant="secondary"
                  className="border border-border/60"
                  onClick={() => openPalette("all")}
                >
                  {t("config.openButton")}
                </Button>
              </SettingsRow>
            </SettingsCard>
          </SettingsSection>
        </>
      )}

      {!searching && activeTab === "remote-hosts" && <RemoteHostsPanel />}

      {!searching && activeTab === "browser" && window.autonomicsBrowser && (
        <BrowserPreferencesPanel highlightedId={highlightedId} />
      )}

      {!searching && activeTab === "external-resources" && (
        <ExternalResourcesPanel highlightedId={highlightedId} />
      )}

      {!searching && activeTab === "wiki" && (
        <WikiPreferencesPanel highlightedId={highlightedId} />
      )}

      {!searching && activeTab === "lsp" && (
        <div data-setting-id="lsp-access">
          <LspSettings />
        </div>
      )}

      {!searching && activeTab === "monaco" && (
        <SettingsSection heading={t("monaco.settings")} description={t("monaco.description")}>
          <SettingsCard>
            <div data-setting-id="monaco-editor" className={cn("p-4 sm:p-5", highlightedId === "monaco-editor" && "bg-primary/8")}>
              <Suspense><MonacoSettingsForm /></Suspense>
            </div>
          </SettingsCard>
        </SettingsSection>
      )}

      {!searching && activeTab === "appearance" && (
        <>
          <SettingsCard>
            <SettingsRow
              id="color-theme"
              highlighted={highlightedId === "color-theme"}
              title={t("config.appearance")}
              description={t("config.appearanceHint")}
            >
              <Select
                value={themeMode}
                onValueChange={(value) => {
                  if (value === "system" || value === "light" || value === "dark") {
                    setThemeMode(value as ThemeMode);
                  }
                }}
              >
                <SelectTrigger aria-label={t("config.appearance")} className="min-w-36">
                  <SelectValue>
                    {() =>
                      themeMode === "light"
                        ? t("config.themes.light")
                        : themeMode === "dark"
                          ? t("config.themes.dark")
                          : t("config.themes.system")
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent align="end" alignItemWithTrigger={false}>
                  <SelectItem value="system">{t("config.themes.system")}</SelectItem>
                  <SelectItem value="light">{t("config.themes.light")}</SelectItem>
                  <SelectItem value="dark">{t("config.themes.dark")}</SelectItem>
                </SelectContent>
              </Select>
            </SettingsRow>
          </SettingsCard>

          <SettingsSection heading={t("config.display")} description={t("config.displayHint")}>
            <SettingsCard>
              <SettingsRow
                id="collapse-thinking"
                highlighted={highlightedId === "collapse-thinking"}
                inlineOnMobile
                title={t("config.collapseThinking")}
                description={t("config.collapseThinkingHint")}
              >
                <Switch
                  aria-label={t("config.collapseThinking")}
                  checked={display.collapse_thinking}
                  onCheckedChange={(checked) => void saveDisplay("collapse_thinking", Boolean(checked))}
                />
              </SettingsRow>
              <SettingsRow
                id="collapse-tool-calls"
                highlighted={highlightedId === "collapse-tool-calls"}
                inlineOnMobile
                title={t("config.collapseToolCalls")}
                description={t("config.collapseToolCallsHint")}
              >
                <Switch
                  aria-label={t("config.collapseToolCalls")}
                  checked={display.collapse_tool_calls}
                  onCheckedChange={(checked) => void saveDisplay("collapse_tool_calls", Boolean(checked))}
                />
              </SettingsRow>
              <SettingsRow
                id="collapse-tool-results"
                highlighted={highlightedId === "collapse-tool-results"}
                inlineOnMobile
                title={t("config.collapseToolResults")}
                description={t("config.collapseToolResultsHint")}
              >
                <Switch
                  aria-label={t("config.collapseToolResults")}
                  checked={display.collapse_tool_results}
                  onCheckedChange={(checked) => void saveDisplay("collapse_tool_results", Boolean(checked))}
                />
              </SettingsRow>
              <SettingsRow
                id="show-tool-results"
                highlighted={highlightedId === "show-tool-results"}
                inlineOnMobile
                title={t("config.showToolResults")}
                description={t("config.showToolResultsHint")}
              >
                <Switch
                  aria-label={t("config.showToolResults")}
                  checked={!display.hide_tool_results}
                  onCheckedChange={(checked) => void saveDisplay("hide_tool_results", !checked)}
                />
              </SettingsRow>
              <SettingsRow
                id="show-turn-diffs"
                highlighted={highlightedId === "show-turn-diffs"}
                inlineOnMobile
                title={t("config.showTurnDiffs")}
                description={t("config.showTurnDiffsHint")}
              >
                <Switch
                  aria-label={t("config.showTurnDiffs")}
                  checked={!display.hide_turn_diffs}
                  onCheckedChange={(checked) => void saveDisplay("hide_turn_diffs", !checked)}
                />
              </SettingsRow>
              <SettingsRow
                id="collapse-turn-diffs"
                highlighted={highlightedId === "collapse-turn-diffs"}
                inlineOnMobile
                title={t("config.collapseTurnDiffs")}
                description={t("config.collapseTurnDiffsHint")}
              >
                <Switch
                  aria-label={t("config.collapseTurnDiffs")}
                  checked={Boolean(display.collapse_turn_diffs)}
                  onCheckedChange={(checked) => void saveDisplay("collapse_turn_diffs", Boolean(checked))}
                />
              </SettingsRow>
            </SettingsCard>
          </SettingsSection>

          <SettingsSection heading={t("config.mediaSection")}>
            <SettingsCard>
              <SettingsRow
                id="show-turn-images"
                highlighted={highlightedId === "show-turn-images"}
                inlineOnMobile
                title={t("config.showTurnImages")}
                description={t("config.showTurnImagesHint")}
              >
                <Switch
                  aria-label={t("config.showTurnImages")}
                  checked={!display.hide_turn_images}
                  onCheckedChange={(checked) => void saveDisplay("hide_turn_images", !checked)}
                />
              </SettingsRow>
              <SettingsRow
                id="show-workspace-disk-images"
                highlighted={highlightedId === "show-workspace-disk-images"}
                inlineOnMobile
                title={t("config.showWorkspaceDiskImages")}
                description={t("config.showWorkspaceDiskImagesHint")}
              >
                <Switch
                  aria-label={t("config.showWorkspaceDiskImages")}
                  disabled={Boolean(display.hide_turn_images)}
                  checked={!display.hide_workspace_disk_images}
                  onCheckedChange={(checked) => void saveDisplay("hide_workspace_disk_images", !checked)}
                />
              </SettingsRow>
              <SettingsRow
                id="show-viewed-images"
                highlighted={highlightedId === "show-viewed-images"}
                inlineOnMobile
                title={t("config.showViewedImages")}
                description={t("config.showViewedImagesHint")}
              >
                <Switch
                  aria-label={t("config.showViewedImages")}
                  disabled={Boolean(display.hide_turn_images)}
                  checked={!display.hide_viewed_images}
                  onCheckedChange={(checked) => void saveDisplay("hide_viewed_images", !checked)}
                />
              </SettingsRow>
              <SettingsRow
                id="render-markdown-local-images"
                highlighted={highlightedId === "render-markdown-local-images"}
                inlineOnMobile
                title={t("config.renderMarkdownLocalImages")}
                description={t("config.renderMarkdownLocalImagesHint")}
              >
                <Switch
                  aria-label={t("config.renderMarkdownLocalImages")}
                  checked={!display.disable_markdown_local_images}
                  onCheckedChange={(checked) => void saveDisplay("disable_markdown_local_images", !checked)}
                />
              </SettingsRow>
              <SettingsRow
                id="auto-preview-image-links"
                highlighted={highlightedId === "auto-preview-image-links"}
                inlineOnMobile
                title={t("config.autoPreviewImageLinks")}
                description={t("config.autoPreviewImageLinksHint")}
              >
                <Switch
                  aria-label={t("config.autoPreviewImageLinks")}
                  disabled={Boolean(display.disable_markdown_local_images)}
                  checked={!display.disable_image_link_previews}
                  onCheckedChange={(checked) => void saveDisplay("disable_image_link_previews", !checked)}
                />
              </SettingsRow>
              <SettingsRow
                id="render-inline-visuals"
                highlighted={highlightedId === "render-inline-visuals"}
                inlineOnMobile
                title={t("config.renderInlineVisuals")}
                description={t("config.renderInlineVisualsHint")}
              >
                <Switch
                  aria-label={t("config.renderInlineVisuals")}
                  checked={!display.disable_inline_visuals}
                  onCheckedChange={(checked) => void saveDisplay("disable_inline_visuals", !checked)}
                />
              </SettingsRow>
              <SettingsRow
                id="restrict-images-to-workspace"
                highlighted={highlightedId === "restrict-images-to-workspace"}
                inlineOnMobile
                title={t("config.restrictImagesToWorkspace")}
                description={t("config.restrictImagesToWorkspaceHint")}
              >
                <Switch
                  aria-label={t("config.restrictImagesToWorkspace")}
                  checked={Boolean(display.restrict_images_to_workspace)}
                  onCheckedChange={(checked) => void saveDisplay("restrict_images_to_workspace", Boolean(checked))}
                />
              </SettingsRow>
            </SettingsCard>
          </SettingsSection>
        </>
      )}

      {!searching && activeTab === "embedding" && (
        <Tabs
          className="gap-5"
          value={embeddingPanel}
          onValueChange={value => {
            if (value === "builtin" || value === "external") setEmbeddingPanel(value);
          }}
        >
          <TabsList
            aria-label={t("config.tabs.embedding")}
            variant="line"
            className="w-full gap-0 border-b border-border p-0 group-data-horizontal/tabs:h-10"
          >
            <TabsTrigger value="builtin" className={embeddingTabClass}>
              <Box aria-hidden /> {t("config.embeddingBuiltin")}
            </TabsTrigger>
            <TabsTrigger value="external" className={embeddingTabClass}>
              <Globe aria-hidden /> {t("config.embeddingExternal")}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="builtin" className="space-y-6">
            <EmbeddingIndexStatus highlighted={highlightedId === "embedding-index"} />
            <ManagedEmbedding />
          </TabsContent>
          <TabsContent value="external">
            {error ? (
              <SettingsCard>
                <SettingsRow title={t("config.loadFailed", { error })} className="text-destructive">
                  <Button size="sm" variant="outline" onClick={() => void loadEmbedding()}>
                    {t("config.tryAgain")}
                  </Button>
                </SettingsRow>
              </SettingsCard>
            ) : loading || !embedding ? (
              <div className="px-5 py-4 text-sm text-muted-foreground" role="status">
                {t("config.loading")}
              </div>
            ) : (
              <form
                className="space-y-6"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveEmbedding(embedding);
                }}
              >
                <SettingsCard>
                  <SettingsRow
                    id="embedding-enabled"
                    highlighted={highlightedId === "embedding-enabled"}
                    inlineOnMobile
                    title={t("config.embeddingModel")}
                    badge={
                      <Badge variant={embedding.enabled ? "secondary" : "outline"}>
                        {embedding.enabled ? t("config.enabled") : t("config.disabled")}
                      </Badge>
                    }
                    description={t("config.embeddingHint")}
                  >
                    <Switch
                      aria-label={t("config.enabledLabel")}
                      checked={embedding.enabled}
                      onCheckedChange={(checked) =>
                        setEmbedding({ ...embedding, enabled: Boolean(checked) })
                      }
                    />
                  </SettingsRow>
                </SettingsCard>

                <SettingsSection heading={t("config.embeddingServiceSection")}>
                  <SettingsCard>
                    <SettingsRow
                      title={t("config.baseUrl")}
                      description={t("config.embeddingBaseUrlHint")}
                    >
                      <Input
                        aria-label={t("config.baseUrl")}
                        className="w-full sm:w-72"
                        value={embedding.base_url}
                        onChange={(event) => setEmbedding({ ...embedding, base_url: event.target.value })}
                      />
                    </SettingsRow>
                    <SettingsRow title={t("config.model")} description={t("config.embeddingModelNameHint")}>
                      <Input
                        aria-label={t("config.model")}
                        className="w-full sm:w-72"
                        value={embedding.model}
                        onChange={(event) => setEmbedding({ ...embedding, model: event.target.value })}
                      />
                    </SettingsRow>
                    <SettingsRow title={t("config.batchSize")} description={t("config.batchSizeHint")}>
                      <Input
                        aria-label={t("config.batchSize")}
                        className="w-28"
                        type="number"
                        min={1}
                        value={embedding.batch_size}
                        onChange={(event) =>
                          setEmbedding({ ...embedding, batch_size: Number(event.target.value) })
                        }
                      />
                    </SettingsRow>
                    <SettingsRow
                      title={t("config.timeoutSeconds")}
                      description={t("config.timeoutSecondsHint")}
                    >
                      <Input
                        aria-label={t("config.timeoutSeconds")}
                        className="w-28"
                        type="number"
                        min={1}
                        value={embedding.timeout_secs}
                        onChange={(event) =>
                          setEmbedding({ ...embedding, timeout_secs: Number(event.target.value) })
                        }
                      />
                    </SettingsRow>
                    <SettingsCardFooter>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => void loadEmbedding()}
                      >
                        {t("config.reload")}
                      </Button>
                      <Button type="submit" size="sm" disabled={embeddingSaving}>
                        {embeddingSaving ? t("config.saving") : t("config.save")}
                      </Button>
                    </SettingsCardFooter>
                  </SettingsCard>
                </SettingsSection>
              </form>
            )}
          </TabsContent>
        </Tabs>
      )}

      {!searching && activeTab === "acp" && (
        <div data-settings-block="acp">
          <SettingsSection
            heading={t("config.tabs.acpHarnesses")}
            description={t("config.acpHint")}
          >
            <AcpHarnessesView embedded highlightedId={highlightedId} />
          </SettingsSection>
        </div>
      )}

      {!searching && activeTab === "acp-mcp" && (
        <div data-settings-block="acp-mcp">
          <SettingsSection
            heading={t("config.tabs.acpMcp")}
            description={t("config.acpMcpHint")}
          >
            <AcpMcpPanel embedded />
          </SettingsSection>
        </div>
      )}

      {!searching && activeTab === "acp-skills" && (
        <div data-settings-block="acp-skills">
          <SettingsSection
            heading={t("config.tabs.acpSkills")}
            description={t("config.acpSkillsHint")}
          >
            <AcpSkillCatalog />
          </SettingsSection>
        </div>
      )}

      {!searching && activeTab === "acp-usage" && (
        <div data-settings-block="acp-usage">
          <SettingsSection
            heading={t("config.tabs.acpUsage")}
            description={t("config.acpUsageHint")}
          >
            <AcpUsageSettings />
          </SettingsSection>
        </div>
      )}
    </SettingsShell>
  );
}

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw } from "lucide-react";
import { toast } from "sonner";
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
import { Textarea } from "@/components/ui/textarea";
import {
  fetchWikiDistillationConfig,
  updateWikiDistillationConfig,
  type WikiDistillationConfig,
} from "@/features/acp";
import {
  resetWikiPreferences,
  updateWikiPreferences,
  useWikiPreferences,
  type WikiEditingMode,
  type WikiPreferences,
  type WikiTilingPreset,
  type WikiViewMode,
} from "@/features/wiki";
import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from "./settings-layout";

export function WikiPreferencesPanel({
  highlightedId,
}: {
  highlightedId: string | null;
}) {
  const { t } = useTranslation("system");
  const prefs = useWikiPreferences();
  const [resetting, setResetting] = useState(false);
  const [distill, setDistill] = useState<WikiDistillationConfig | null>(null);
  const [distillBusy, setDistillBusy] = useState(false);
  const [idleSecsDraft, setIdleSecsDraft] = useState("600");
  const [minTurnsDraft, setMinTurnsDraft] = useState("1");
  const [cooldownDraft, setCooldownDraft] = useState("300");
  const [maxConcurrentDraft, setMaxConcurrentDraft] = useState("1");
  const [tagsDraft, setTagsDraft] = useState("experience,distilled");
  const [promptDraft, setPromptDraft] = useState("");

  useEffect(() => {
    let active = true;
    void fetchWikiDistillationConfig()
      .then((cfg) => {
        if (!active) return;
        setDistill(cfg);
        setIdleSecsDraft(String(cfg.idle_threshold_secs));
        setMinTurnsDraft(String(cfg.min_turns_since_last));
        setCooldownDraft(String(cfg.cooldown_secs));
        setMaxConcurrentDraft(String(cfg.max_concurrent));
        setTagsDraft(cfg.default_tags);
        setPromptDraft(cfg.prompt_template);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const saveDistill = async (patchObj: Partial<WikiDistillationConfig>) => {
    setDistillBusy(true);
    try {
      const next = await updateWikiDistillationConfig(patchObj);
      setDistill(next);
      setIdleSecsDraft(String(next.idle_threshold_secs));
      setMinTurnsDraft(String(next.min_turns_since_last));
      setCooldownDraft(String(next.cooldown_secs));
      setMaxConcurrentDraft(String(next.max_concurrent));
      setTagsDraft(next.default_tags);
      setPromptDraft(next.prompt_template);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDistillBusy(false);
    }
  };

  const patch = async <K extends keyof WikiPreferences>(
    key: K,
    value: WikiPreferences[K],
  ) => {
    try {
      await updateWikiPreferences({ [key]: value });
    } catch (cause) {
      toast.error(String(cause));
    }
  };

  const handleReset = async () => {
    setResetting(true);
    try {
      await resetWikiPreferences();
      toast.success(t("config.wikiPrefs.resetDone"));
    } catch (cause) {
      toast.error(String(cause));
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="space-y-6" data-settings-block="wiki-preferences">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            {t("config.wikiPrefs.title")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t("config.wikiPrefs.intro")}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={resetting}
          onClick={() => void handleReset()}
        >
          <RotateCcw className="mr-1.5 size-3.5" />
          {t("config.wikiPrefs.resetDefaults")}
        </Button>
      </div>

      <SettingsSection
        heading={t("config.wikiPrefs.canvasSection")}
        description={t("config.wikiPrefs.canvasSectionHint")}
      >
        <SettingsCard>
          <SettingsRow
            id="wiki-default-view-mode"
            highlighted={highlightedId === "wiki-default-view-mode"}
            title={t("config.wikiPrefs.defaultViewMode")}
            description={t("config.wikiPrefs.defaultViewModeHint")}
          >
            <Select
              value={prefs.default_view_mode}
              onValueChange={(value) => {
                if (value === "canvas" || value === "tiling") {
                  void patch("default_view_mode", value as WikiViewMode);
                }
              }}
            >
              <SelectTrigger aria-label={t("config.wikiPrefs.defaultViewMode")} className="min-w-44">
                <SelectValue>
                  {() =>
                    prefs.default_view_mode === "tiling"
                      ? t("config.wikiPrefs.viewModes.tiling")
                      : t("config.wikiPrefs.viewModes.canvas")
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent align="end" alignItemWithTrigger={false}>
                <SelectItem value="canvas">{t("config.wikiPrefs.viewModes.canvas")}</SelectItem>
                <SelectItem value="tiling">{t("config.wikiPrefs.viewModes.tiling")}</SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow
            id="wiki-tiling-preset"
            highlighted={highlightedId === "wiki-tiling-preset"}
            title={t("config.wikiPrefs.defaultTilingPreset")}
            description={t("config.wikiPrefs.defaultTilingPresetHint")}
          >
            <Select
              value={prefs.default_tiling_preset}
              onValueChange={(value) => {
                if (value === "bsp" || value === "master-stack") {
                  void patch("default_tiling_preset", value as WikiTilingPreset);
                }
              }}
            >
              <SelectTrigger
                aria-label={t("config.wikiPrefs.defaultTilingPreset")}
                className="min-w-44"
              >
                <SelectValue>
                  {() =>
                    prefs.default_tiling_preset === "master-stack"
                      ? t("config.wikiPrefs.tilingPresets.masterStack")
                      : t("config.wikiPrefs.tilingPresets.bsp")
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent align="end" alignItemWithTrigger={false}>
                <SelectItem value="bsp">{t("config.wikiPrefs.tilingPresets.bsp")}</SelectItem>
                <SelectItem value="master-stack">
                  {t("config.wikiPrefs.tilingPresets.masterStack")}
                </SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow
            id="wiki-snap-grid"
            highlighted={highlightedId === "wiki-snap-grid"}
            inlineOnMobile
            title={t("config.wikiPrefs.snapToGrid")}
            description={t("config.wikiPrefs.snapToGridHint")}
          >
            <Switch
              aria-label={t("config.wikiPrefs.snapToGrid")}
              checked={prefs.snap_to_grid}
              onCheckedChange={(checked) => void patch("snap_to_grid", Boolean(checked))}
            />
          </SettingsRow>
          <SettingsRow
            id="wiki-snap-objects"
            highlighted={highlightedId === "wiki-snap-objects"}
            inlineOnMobile
            title={t("config.wikiPrefs.snapToObjects")}
            description={t("config.wikiPrefs.snapToObjectsHint")}
          >
            <Switch
              aria-label={t("config.wikiPrefs.snapToObjects")}
              checked={prefs.snap_to_objects}
              onCheckedChange={(checked) => void patch("snap_to_objects", Boolean(checked))}
            />
          </SettingsRow>
          <SettingsRow
            id="wiki-default-readonly"
            highlighted={highlightedId === "wiki-default-readonly"}
            inlineOnMobile
            title={t("config.wikiPrefs.defaultReadonly")}
            description={t("config.wikiPrefs.defaultReadonlyHint")}
          >
            <Switch
              aria-label={t("config.wikiPrefs.defaultReadonly")}
              checked={prefs.default_readonly}
              onCheckedChange={(checked) => void patch("default_readonly", Boolean(checked))}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        heading={t("config.wikiPrefs.editorSection")}
        description={t("config.wikiPrefs.editorSectionHint")}
      >
        <SettingsCard>
          <SettingsRow
            id="wiki-editing-mode"
            highlighted={highlightedId === "wiki-editing-mode"}
            title={t("config.wikiPrefs.editingMode")}
            description={t("config.wikiPrefs.editingModeHint")}
          >
            <Select
              value={prefs.editing_mode}
              onValueChange={(value) => {
                if (value === "ir" || value === "sv") {
                  void patch("editing_mode", value as WikiEditingMode);
                }
              }}
            >
              <SelectTrigger aria-label={t("config.wikiPrefs.editingMode")} className="min-w-44">
                <SelectValue>
                  {() =>
                    prefs.editing_mode === "sv"
                      ? t("config.wikiPrefs.editingModes.sv")
                      : t("config.wikiPrefs.editingModes.ir")
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectContent align="end" alignItemWithTrigger={false}>
                <SelectItem value="ir">{t("config.wikiPrefs.editingModes.ir")}</SelectItem>
                <SelectItem value="sv">{t("config.wikiPrefs.editingModes.sv")}</SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow
            id="wiki-chinese-brackets"
            highlighted={highlightedId === "wiki-chinese-brackets"}
            inlineOnMobile
            title={t("config.wikiPrefs.chineseBrackets")}
            description={t("config.wikiPrefs.chineseBracketsHint")}
          >
            <Switch
              aria-label={t("config.wikiPrefs.chineseBrackets")}
              checked={prefs.chinese_bracket_conversion}
              onCheckedChange={(checked) =>
                void patch("chinese_bracket_conversion", Boolean(checked))
              }
            />
          </SettingsRow>
          <SettingsRow
            id="wiki-show-outline"
            highlighted={highlightedId === "wiki-show-outline"}
            inlineOnMobile
            title={t("config.wikiPrefs.showOutline")}
            description={t("config.wikiPrefs.showOutlineHint")}
          >
            <Switch
              aria-label={t("config.wikiPrefs.showOutline")}
              checked={prefs.show_outline_by_default}
              onCheckedChange={(checked) =>
                void patch("show_outline_by_default", Boolean(checked))
              }
            />
          </SettingsRow>
          <SettingsRow
            id="wiki-spellcheck"
            highlighted={highlightedId === "wiki-spellcheck"}
            inlineOnMobile
            title={t("config.wikiPrefs.spellcheck")}
            description={t("config.wikiPrefs.spellcheckHint")}
          >
            <Switch
              aria-label={t("config.wikiPrefs.spellcheck")}
              checked={prefs.spellcheck}
              onCheckedChange={(checked) => void patch("spellcheck", Boolean(checked))}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        heading={t("config.wikiPrefs.readingSection")}
        description={t("config.wikiPrefs.readingSectionHint")}
      >
        <SettingsCard>
          <SettingsRow
            id="wiki-hover-preview"
            highlighted={highlightedId === "wiki-hover-preview"}
            inlineOnMobile
            title={t("config.wikiPrefs.hoverPreview")}
            description={t("config.wikiPrefs.hoverPreviewHint")}
          >
            <Switch
              aria-label={t("config.wikiPrefs.hoverPreview")}
              checked={prefs.wikilink_hover_preview}
              onCheckedChange={(checked) =>
                void patch("wikilink_hover_preview", Boolean(checked))
              }
            />
          </SettingsRow>
          <SettingsRow
            id="wiki-show-properties"
            highlighted={highlightedId === "wiki-show-properties"}
            inlineOnMobile
            title={t("config.wikiPrefs.showProperties")}
            description={t("config.wikiPrefs.showPropertiesHint")}
          >
            <Switch
              aria-label={t("config.wikiPrefs.showProperties")}
              checked={prefs.show_properties_by_default}
              onCheckedChange={(checked) =>
                void patch("show_properties_by_default", Boolean(checked))
              }
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        heading={t("config.wikiPrefs.distillationSection")}
        description={t("config.wikiPrefs.distillationSectionHint")}
      >
        <div data-testid="wiki-distillation-settings">
          <SettingsCard>
            <SettingsRow
              id="wiki-distillation-enabled"
              highlighted={highlightedId === "wiki-distillation-enabled"}
              inlineOnMobile
              title={t("config.wikiPrefs.distillEnabled")}
              description={t("config.wikiPrefs.distillEnabledHint")}
            >
              <Switch
                aria-label={t("config.wikiPrefs.distillEnabled")}
                data-testid="wiki-distillation-enabled-switch"
                disabled={distillBusy || !distill}
                checked={Boolean(distill?.enabled)}
                onCheckedChange={(checked) => void saveDistill({ enabled: Boolean(checked) })}
              />
            </SettingsRow>
            <SettingsRow
              id="wiki-distillation-idle-secs"
              highlighted={highlightedId === "wiki-distillation-idle-secs"}
              title={t("config.wikiPrefs.distillIdleSecs")}
              description={t("config.wikiPrefs.distillIdleSecsHint")}
            >
              <Input
                type="number"
                min={30}
                max={86400}
                aria-label={t("config.wikiPrefs.distillIdleSecs")}
                data-testid="wiki-distillation-idle-input"
                className="w-28"
                disabled={distillBusy || !distill}
                value={idleSecsDraft}
                onChange={(e) => setIdleSecsDraft(e.target.value)}
                onBlur={() => {
                  const n = Math.round(Number(idleSecsDraft));
                  if (Number.isFinite(n) && n >= 30 && n <= 86400 && n !== distill?.idle_threshold_secs) {
                    void saveDistill({ idle_threshold_secs: n });
                  } else if (distill) {
                    setIdleSecsDraft(String(distill.idle_threshold_secs));
                  }
                }}
              />
            </SettingsRow>
            <SettingsRow
              id="wiki-distillation-min-turns"
              highlighted={highlightedId === "wiki-distillation-min-turns"}
              title={t("config.wikiPrefs.distillMinTurns")}
              description={t("config.wikiPrefs.distillMinTurnsHint")}
            >
              <Input
                type="number"
                min={1}
                max={50}
                aria-label={t("config.wikiPrefs.distillMinTurns")}
                className="w-28"
                disabled={distillBusy || !distill}
                value={minTurnsDraft}
                onChange={(e) => setMinTurnsDraft(e.target.value)}
                onBlur={() => {
                  const n = Math.round(Number(minTurnsDraft));
                  if (Number.isFinite(n) && n >= 1 && n <= 50 && n !== distill?.min_turns_since_last) {
                    void saveDistill({ min_turns_since_last: n });
                  } else if (distill) {
                    setMinTurnsDraft(String(distill.min_turns_since_last));
                  }
                }}
              />
            </SettingsRow>
            <SettingsRow
              id="wiki-distillation-cooldown"
              highlighted={highlightedId === "wiki-distillation-cooldown"}
              title={t("config.wikiPrefs.distillCooldown")}
              description={t("config.wikiPrefs.distillCooldownHint")}
            >
              <Input
                type="number"
                min={0}
                max={86400}
                aria-label={t("config.wikiPrefs.distillCooldown")}
                className="w-28"
                disabled={distillBusy || !distill}
                value={cooldownDraft}
                onChange={(e) => setCooldownDraft(e.target.value)}
                onBlur={() => {
                  const n = Math.round(Number(cooldownDraft));
                  if (Number.isFinite(n) && n >= 0 && n <= 86400 && n !== distill?.cooldown_secs) {
                    void saveDistill({ cooldown_secs: n });
                  } else if (distill) {
                    setCooldownDraft(String(distill.cooldown_secs));
                  }
                }}
              />
            </SettingsRow>
            <SettingsRow
              id="wiki-distillation-max-concurrent"
              highlighted={highlightedId === "wiki-distillation-max-concurrent"}
              title={t("config.wikiPrefs.distillMaxConcurrent")}
              description={t("config.wikiPrefs.distillMaxConcurrentHint")}
            >
              <Input
                type="number"
                min={1}
                max={4}
                aria-label={t("config.wikiPrefs.distillMaxConcurrent")}
                className="w-28"
                disabled={distillBusy || !distill}
                value={maxConcurrentDraft}
                onChange={(e) => setMaxConcurrentDraft(e.target.value)}
                onBlur={() => {
                  const n = Math.round(Number(maxConcurrentDraft));
                  if (Number.isFinite(n) && n >= 1 && n <= 4 && n !== distill?.max_concurrent) {
                    void saveDistill({ max_concurrent: n });
                  } else if (distill) {
                    setMaxConcurrentDraft(String(distill.max_concurrent));
                  }
                }}
              />
            </SettingsRow>
            <SettingsRow
              id="wiki-distillation-tags"
              highlighted={highlightedId === "wiki-distillation-tags"}
              title={t("config.wikiPrefs.distillTags")}
              description={t("config.wikiPrefs.distillTagsHint")}
            >
              <Input
                type="text"
                aria-label={t("config.wikiPrefs.distillTags")}
                className="w-56"
                disabled={distillBusy || !distill}
                value={tagsDraft}
                onChange={(e) => setTagsDraft(e.target.value)}
                onBlur={() => {
                  if (distill && tagsDraft !== distill.default_tags) {
                    void saveDistill({ default_tags: tagsDraft });
                  }
                }}
              />
            </SettingsRow>
            <SettingsRow
              id="wiki-distillation-prompt"
              highlighted={highlightedId === "wiki-distillation-prompt"}
              title={t("config.wikiPrefs.distillPrompt")}
              description={t("config.wikiPrefs.distillPromptHint")}
              align="start"
              controlClassName="w-full sm:w-80"
            >
              <Textarea
                aria-label={t("config.wikiPrefs.distillPrompt")}
                placeholder={t("config.wikiPrefs.distillPromptPlaceholder")}
                className="min-h-20 text-xs"
                disabled={distillBusy || !distill}
                value={promptDraft}
                onChange={(e) => setPromptDraft(e.target.value)}
                onBlur={() => {
                  if (distill && promptDraft !== distill.prompt_template) {
                    void saveDistill({ prompt_template: promptDraft });
                  }
                }}
              />
            </SettingsRow>
          </SettingsCard>
        </div>
      </SettingsSection>
    </div>
  );
}

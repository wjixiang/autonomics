import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, Eye, History, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { AcpAgentIcon } from "./acp-agent-icon";
import {
  applyAcpSystemSkill,
  fetchAcpGlobalSystemSkillInstallations,
  previewAcpSystemSkill,
} from "./acp-api";
import { ensureAcpLoaded, useAcpState } from "./acp-store";
import type {
  AcpSystemSkill,
  AcpSystemSkillPreview,
  AcpSystemSkillRequest,
  AcpSystemSkillState,
  HarnessConfig,
  SkillProviderView,
} from "./acp-types";

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function AcpBundledSkillSettings({ providers, skill }: { providers: SkillProviderView[]; skill: AcpSystemSkill }) {
  const acp = useAcpState();
  const installProviders = new Set(providers.map(provider => provider.id));
  const eligible = acp.harnesses.filter(harness =>
    harness.enabled && harness.preset && installProviders.has(harness.preset),
  );
  const [bindings, setBindings] = useState<AcpSystemSkillState[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const binding = bindings?.find((item) => item.skill_id === skill.id);

  useEffect(() => {
    ensureAcpLoaded();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchAcpGlobalSystemSkillInstallations(controller.signal).then((states) => {
      if (controller.signal.aborted) return;
      setBindings(states);
      setError(null);
    }, (cause) => {
      if (!controller.signal.aborted) setError(errorText(cause));
    });
    return () => controller.abort();
  }, [acp.skillsRevision, refresh]);

  return (
    <section className="space-y-4 text-xs" data-testid="acp-system-skills">
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {bindings && (
        <SystemSkillEditor key={`${skill.id}:${binding?.revision ?? ""}`} skill={skill}
          harnesses={eligible} binding={binding} refresh={() => setRefresh((count) => count + 1)}
          onApplied={(state) => setBindings((previous) => [
            ...(previous?.filter((item) => item.skill_id !== state.skill_id) ?? []),
            state,
          ])} />
      )}
    </section>
  );
}

function SystemSkillEditor({ skill, harnesses, binding, refresh, onApplied }: {
  skill: AcpSystemSkill;
  harnesses: HarnessConfig[];
  binding?: AcpSystemSkillState;
  refresh: () => void;
  onApplied: (state: AcpSystemSkillState) => void;
}) {
  const { t } = useTranslation("acp");
  const idPrefix = useId();
  const selectAllId = `${idPrefix}-select-all`;
  const [selected, setSelected] = useState(binding?.harness_ids ?? []);
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<{ result: AcpSystemSkillPreview; request: AcpSystemSkillRequest } | null>(null);
  const eligibleIds = new Set(harnesses.map((harness) => harness.id));
  const selectedEligibleCount = selected.filter((id) => eligibleIds.has(id)).length;
  const allEligibleSelected = eligibleIds.size > 0 && selectedEligibleCount === eligibleIds.size;
  const inactiveIds = (binding?.harness_ids ?? []).filter((id) => !eligibleIds.has(id));
  const changed = selected.length !== (binding?.harness_ids.length ?? 0)
    || selected.some((id) => !binding?.harness_ids.includes(id));
  const previewResult = preview?.result;
  const placementConflicts = new Set(previewResult?.placements
    .filter((item) => item.conflict)
    .map((item) => `${item.path}: ${item.conflict}`));
  const globalConflicts = previewResult?.conflicts.filter((conflict) => !placementConflicts.has(conflict)) ?? [];

  function toggleHarness(id: string, checked: boolean) {
    setPreview(null);
    setSelected((previous) => checked ? [...previous, id] : previous.filter((item) => item !== id));
  }

  function toggleAllEligible(checked: boolean) {
    setPreview(null);
    setSelected((previous) => checked
      ? [...new Set([...previous, ...eligibleIds])]
      : previous.filter((id) => !eligibleIds.has(id)));
  }

  async function previewChange(action: AcpSystemSkillRequest["action"], version?: string) {
    const request = { skill_id: skill.id, harness_ids: selected, action, version };
    setPending(true);
    setPreview(null);
    try {
      const result = await previewAcpSystemSkill(request);
      if (result.current.revision !== (binding?.revision ?? null)) {
        toast.error(t("skills.system.changed"));
        refresh();
        return;
      }
      setPreview({ result, request });
    } catch (cause) {
      toast.error(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function apply() {
    if (!preview) return;
    setPending(true);
    try {
      const state = await applyAcpSystemSkill({
        ...preview.request,
        revision: preview.result.current.revision,
      });
      onApplied(state);
      toast.success(t("skills.system.applied"));
    } catch (cause) {
      toast.error(errorText(cause));
      refresh();
    } finally {
      setPending(false);
      setPreview(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/35 px-3 py-2 dark:bg-background/45">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 rounded-full",
              binding?.version ? "bg-success" : "bg-muted-foreground/50",
            )}
          />
          {t("skills.system.installedVersion", { version: binding?.version ?? t("skills.system.notInstalled") })}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={skill.integration === "daemon_api" ? "secondary" : "outline"} className="h-5 px-2 text-[11px] font-medium">
            {t(skill.integration === "daemon_api" ? "skills.system.daemonApiBadge" : "skills.system.mcpBadge")}
          </Badge>
          <Badge variant="outline" className="h-5 px-2 font-mono text-[11px] font-normal text-muted-foreground">
            {t("skills.system.bundledVersion", { version: skill.version })}
          </Badge>
        </div>
      </div>

      {skill.integration === "daemon_api" && skill.api_modules.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/50 bg-background/40 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span>{t("skills.system.daemonApiModules")}</span>
          {skill.api_modules.map((mod) => (
            <code key={mod} className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-foreground">
              {`/api/v1/${mod}`}
            </code>
          ))}
        </div>
      )}

      <FieldSet disabled={pending} className="gap-0 overflow-hidden rounded-xl border border-border/70 bg-muted/20 dark:bg-background/35">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            <FieldLegend variant="label" className="mb-0 text-xs font-semibold text-foreground">
              {t("skills.system.globalHarnesses")}
            </FieldLegend>
            {harnesses.length > 0 && (
              <Badge variant="secondary" className="h-4.5 px-1.5 font-mono text-[10px] font-medium">
                {selectedEligibleCount}/{harnesses.length}
              </Badge>
            )}
          </div>
          {harnesses.length > 0 && (
            <div className="inline-flex items-center gap-2">
              <Checkbox
                id={selectAllId}
                disabled={pending}
                checked={allEligibleSelected}
                indeterminate={selectedEligibleCount > 0 && !allEligibleSelected}
                onCheckedChange={toggleAllEligible}
              />
              <FieldLabel
                htmlFor={selectAllId}
                className="cursor-pointer text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                {t("skills.system.selectAllHarnesses")}
              </FieldLabel>
            </div>
          )}
        </div>

        <div className="space-y-3 p-3">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {t("skills.system.globalVisibility")}
          </p>

          {harnesses.length === 0 && (
            <p className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-muted-foreground">
              {t("skills.system.noHarnesses")}
            </p>
          )}

          {(harnesses.length > 0 || inactiveIds.length > 0) && (
            <FieldGroup className="grid max-h-72 grid-cols-1 gap-2 overflow-y-auto pr-0.5 pb-0.5 sm:grid-cols-2">
              {harnesses.map((harness, index) => {
                const checked = selected.includes(harness.id);
                const checkboxId = `${idPrefix}-harness-${index}`;
                return (
                  <label
                    key={harness.id}
                    htmlFor={checkboxId}
                    className={cn(
                      "flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 transition-colors select-none",
                      checked
                        ? "border-primary/45 bg-primary/10 text-foreground shadow-2xs"
                        : "border-border/60 bg-card/70 text-foreground/85 hover:border-border hover:bg-accent/40",
                    )}
                  >
                    <Checkbox
                      id={checkboxId}
                      disabled={pending}
                      checked={checked}
                      onCheckedChange={(next) => toggleHarness(harness.id, next === true)}
                    />
                    <AcpAgentIcon preset={harness.preset} name={harness.name} variant="inline" size={16} />
                    <span className="min-w-0 flex-1 truncate text-xs font-medium" title={harness.name}>
                      {harness.name}
                    </span>
                  </label>
                );
              })}
              {inactiveIds.map((id, index) => {
                const checked = selected.includes(id);
                const checkboxId = `${idPrefix}-inactive-${index}`;
                return (
                  <label
                    key={id}
                    htmlFor={checkboxId}
                    className={cn(
                      "flex items-center gap-2.5 rounded-lg border border-dashed border-border/70 bg-muted/25 px-2.5 py-2 text-muted-foreground select-none",
                      checked ? "cursor-pointer" : "cursor-not-allowed opacity-65",
                    )}
                  >
                    <Checkbox
                      id={checkboxId}
                      disabled={pending || !checked}
                      checked={checked}
                      onCheckedChange={(next) => toggleHarness(id, next === true)}
                    />
                    <span className="min-w-0 flex-1 truncate text-xs">
                      {t("skills.system.unavailableHarness", { name: id })}
                    </span>
                  </label>
                );
              })}
            </FieldGroup>
          )}
        </div>
      </FieldSet>

      <div className="flex flex-wrap items-center justify-end gap-2">
        {binding?.previous_version && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending || changed}
            onClick={() => void previewChange("rollback")}
          >
            <History className="size-3.5" aria-hidden="true" />
            {t("skills.system.previewRollback", { version: binding.previous_version })}
          </Button>
        )}
        {binding?.version && binding.version !== skill.version && selected.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending || changed}
            onClick={() => void previewChange("set", skill.version)}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            {t("skills.system.previewUpdate", { version: skill.version })}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant={changed || binding?.version ? "default" : "outline"}
          disabled={pending || (!changed && !binding?.version)}
          onClick={() => void previewChange("set")}
        >
          <Eye className="size-3.5" aria-hidden="true" />
          {t("skills.system.preview")}
        </Button>
      </div>

      {previewResult && (
        <div
          aria-live="polite"
          className="space-y-3 rounded-xl border border-border/80 bg-muted/30 p-3.5 dark:bg-background/55"
          data-testid="acp-system-skill-preview"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-foreground">
              {previewResult.version
                ? t("skills.system.previewVersion", { version: previewResult.version })
                : t("skills.system.previewGlobalRemoval")}
            </div>
            {previewResult.version && (skill.integration === "daemon_api" ? skill.api_modules.length > 0 : skill.required_tools.length > 0) && (
              <p className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                <span>
                  {t(skill.integration === "daemon_api" ? "skills.system.daemonApiModules" : "skills.system.requiredTools")}
                </span>
                <code className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {skill.integration === "daemon_api"
                    ? skill.api_modules.map((mod) => `/api/v1/${mod}`).join(", ")
                    : skill.required_tools.join(", ")}
                </code>
              </p>
            )}
          </div>

          <ul className="space-y-1.5">
            {previewResult.placements.map((placement) => (
              <li
                key={`${placement.provider}:${placement.path}`}
                className="space-y-1 rounded-lg border border-border/50 bg-card/70 px-2.5 py-2 break-all"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px]">
                    {t(`skills.system.placement.${placement.action}`)}
                  </Badge>
                  <span className="font-medium text-foreground">
                    {placement.provider === "shared"
                      ? t("skills.system.globalSharedPlacement")
                      : placement.provider}
                  </span>
                </div>
                <code className="block font-mono text-[11px] text-muted-foreground">{placement.path}</code>
                {placement.conflict && (
                  <div className="flex items-start gap-1.5 rounded-md bg-destructive/10 px-2 py-1 text-[11px] text-destructive">
                    <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                    <span>{placement.conflict}</span>
                  </div>
                )}
              </li>
            ))}
          </ul>

          {globalConflicts.length > 0 && (
            <ul className="space-y-1 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-destructive">
              {globalConflicts.map((conflict, index) => (
                <li key={index} className="flex items-start gap-1.5 text-[11px]">
                  <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                  <span>{conflict}</span>
                </li>
              ))}
            </ul>
          )}

          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              disabled={pending || globalConflicts.length > 0 || placementConflicts.size > 0}
              onClick={() => void apply()}
            >
              <Check className="size-3.5" aria-hidden="true" />
              {t("skills.system.apply")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, History, Loader2, RefreshCw } from "lucide-react";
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
} from "./acp-api";
import { ensureAcpLoaded, useAcpState } from "./acp-store";
import type {
  AcpSystemSkill,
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
    <section className="flex min-h-0 flex-1 flex-col gap-3 text-xs" data-testid="acp-system-skills">
      {error && <p role="alert" className="shrink-0 text-destructive">{error}</p>}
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
  const apiModules = skill.api_modules ?? [];
  const { t } = useTranslation("acp");
  const idPrefix = useId();
  const selectAllId = `${idPrefix}-select-all`;
  const [selected, setSelected] = useState(binding?.harness_ids ?? []);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const eligibleIds = new Set(harnesses.map((harness) => harness.id));
  const selectedEligibleCount = selected.filter((id) => eligibleIds.has(id)).length;
  const allEligibleSelected = eligibleIds.size > 0 && selectedEligibleCount === eligibleIds.size;
  const inactiveIds = (binding?.harness_ids ?? []).filter((id) => !eligibleIds.has(id));
  const changed = selected.length !== (binding?.harness_ids.length ?? 0)
    || selected.some((id) => !binding?.harness_ids.includes(id));

  function toggleHarness(id: string, checked: boolean) {
    setError(null);
    setSelected((previous) => checked ? [...previous, id] : previous.filter((item) => item !== id));
  }

  function toggleAllEligible(checked: boolean) {
    setError(null);
    setSelected((previous) => checked
      ? [...new Set([...previous, ...eligibleIds])]
      : previous.filter((id) => !eligibleIds.has(id)));
  }

  async function applyChange(action: AcpSystemSkillRequest["action"], version?: string) {
    setPending(true);
    setError(null);
    try {
      const state = await applyAcpSystemSkill({
        skill_id: skill.id,
        harness_ids: selected,
        action,
        version,
        revision: binding?.revision ?? null,
      });
      onApplied(state);
      toast.success(t("skills.system.applied"));
    } catch (cause) {
      const message = errorText(cause);
      setError(message);
      toast.error(message);
      refresh();
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/35 px-3 py-2 dark:bg-background/45">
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
          <Badge
            variant={skill.integration === "daemon_api" || skill.integration === "cli" ? "secondary" : "outline"}
            className="h-5 px-2 text-[11px] font-medium"
          >
            {t(
              skill.integration === "daemon_api"
                ? "skills.system.daemonApiBadge"
                : skill.integration === "cli"
                  ? "skills.system.cliBadge"
                  : "skills.system.mcpBadge",
            )}
          </Badge>
          <Badge variant="outline" className="h-5 px-2 font-mono text-[11px] font-normal text-muted-foreground">
            {t("skills.system.bundledVersion", { version: skill.version })}
          </Badge>
        </div>
      </div>

      {skill.integration === "daemon_api" && apiModules.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 rounded-lg border border-border/50 bg-background/40 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span>{t("skills.system.daemonApiModules")}</span>
          {apiModules.map((mod) => (
            <code key={mod} className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-foreground">
              {`/api/v1/${mod}`}
            </code>
          ))}
        </div>
      )}

      <FieldSet disabled={pending} className="flex min-h-40 flex-1 flex-col gap-0 overflow-hidden rounded-xl border border-border/70 bg-muted/20 dark:bg-background/35">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2.5">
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

        <div className="flex min-h-0 flex-1 flex-col gap-3 p-3">
          <p className="shrink-0 text-[11px] leading-relaxed text-muted-foreground">
            {t("skills.system.globalVisibility")}
          </p>

          {harnesses.length === 0 && (
            <p className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-muted-foreground">
              {t("skills.system.noHarnesses")}
            </p>
          )}

          {(harnesses.length > 0 || inactiveIds.length > 0) && (
            <FieldGroup className="grid min-h-0 flex-1 content-start grid-cols-1 gap-2 overflow-y-auto pr-0.5 pb-0.5 sm:grid-cols-2">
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

      {error && (
        <div
          role="alert"
          className="flex shrink-0 items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <p className="whitespace-pre-wrap break-words">{error}</p>
        </div>
      )}

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-3">
        {binding?.previous_version && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending || changed}
            onClick={() => void applyChange("rollback")}
          >
            <History className="size-3.5" aria-hidden="true" />
            {t("skills.system.rollbackTo", { version: binding.previous_version })}
          </Button>
        )}
        {binding?.version && binding.version !== skill.version && selected.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending || changed}
            onClick={() => void applyChange("set", skill.version)}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            {t("skills.system.updateTo", { version: skill.version })}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant={binding?.version && selected.length === 0 ? "destructive" : changed || !binding?.version ? "default" : "outline"}
          disabled={pending || (!changed && !binding?.version)}
          onClick={() => void applyChange("set")}
        >
          {pending
            ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            : <Check className="size-3.5" aria-hidden="true" />}
          {binding?.version && selected.length === 0
            ? t("skills.uninstall")
            : binding?.version
              ? t("skills.system.apply")
              : t("skills.library.action.install")}
        </Button>
      </div>
    </div>
  );
}

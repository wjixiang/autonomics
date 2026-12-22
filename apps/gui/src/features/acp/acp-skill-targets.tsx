import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { AcpAgentIcon } from "./acp-agent-icon";
import type { HarnessConfig, SkillInventoryItem, SkillProviderView } from "./acp-types";

export type SkillTargets = { providers: string[]; harness_ids: string[] };
const targetStore = "autonomics.skills.lastTargets";

export function initialSkillTargets(
  item: SkillInventoryItem | undefined,
  _providers: SkillProviderView[],
  harnesses: HarnessConfig[],
  activeHarnessId?: string,
): SkillTargets {
  if (item) {
    const legacyProviders = (item.provider_targets ?? item.providers).filter(id => id !== "shared");
    const explicitHarnesses = item.harness_ids ?? [];
    const matchedHarnesses = explicitHarnesses.length > 0
      ? explicitHarnesses
      : harnesses.filter(h => h.preset && legacyProviders.includes(h.preset)).map(h => h.id);
    return {
      providers: [],
      harness_ids: matchedHarnesses,
    };
  }
  try {
    const saved = JSON.parse(localStorage.getItem(targetStore) ?? "null");
    if (Array.isArray(saved?.harness_ids)) return {
      providers: [],
      harness_ids: harnesses.filter(h => saved.harness_ids.includes(h.id)).map(h => h.id),
    };
  } catch { /* Use the current agent if browser preferences are inaccessible. */ }
  return { providers: [], harness_ids: harnesses.filter(h => h.id === activeHarnessId).map(h => h.id) };
}

export function rememberSkillTargets(selected: SkillTargets) {
  try {
    localStorage.setItem(targetStore, JSON.stringify({ providers: [], harness_ids: selected.harness_ids }));
  } catch { /* Optional preferences do not affect an installation. */ }
}

export function hasSkillTargets(selected: SkillTargets) {
  return !!(selected.providers.length || selected.harness_ids.length);
}

export function TargetOptions({ choices, selected, onChange, fillHeight = false, className }: {
  choices: { id: string; name: string; preset?: string | null }[];
  selected: string[];
  onChange: (ids: string[]) => void;
  fillHeight?: boolean;
  className?: string;
}) {
  const { t } = useTranslation("acp");
  const missing = selected.filter(id => !choices.some(choice => choice.id === id));
  return (
    <div
      className={cn(
        "grid content-start grid-cols-1 gap-1.5 overflow-y-auto p-0.5 sm:grid-cols-2",
        fillHeight ? "min-h-0 flex-1 pr-0.5" : "max-h-52",
        className,
      )}
    >
      {choices.map(({ id, preset, name }) => {
        const checked = selected.includes(id);
        return (
          <label key={id} className={cn(
            "flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 transition-colors select-none",
            checked
              ? "border-primary/45 bg-primary/10 text-foreground shadow-2xs"
              : "border-border/60 bg-card/70 text-foreground/85 hover:border-border hover:bg-accent/40",
          )}>
            <Checkbox checked={checked} onCheckedChange={next => onChange(next
              ? [...selected, id] : selected.filter(value => value !== id))} />
            <AcpAgentIcon preset={preset} name={name} size={14} variant="inline" />
            <span className="min-w-0 flex-1 truncate font-medium" title={name}>{name}</span>
          </label>
        );
      })}
      {missing.map(id => (
        <label key={id} className="flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-border/70 bg-muted/25 px-2.5 py-2 text-muted-foreground select-none">
          <Checkbox checked onCheckedChange={() => onChange(selected.filter(value => value !== id))} />
          <span className="min-w-0 flex-1 truncate">{t("skills.system.unavailableHarness", { name: id })}</span>
        </label>
      ))}
    </div>
  );
}

export function AcpSkillTargets({ harnesses, selected, setSelected, copies, setCopies, fillHeight = false }: {
  providers?: SkillProviderView[];
  harnesses: HarnessConfig[];
  selected: SkillTargets;
  setSelected: (selected: SkillTargets) => void;
  copies: boolean;
  setCopies: (copies: boolean) => void;
  fillHeight?: boolean;
}) {
  const { t } = useTranslation("acp");
  const idPrefix = useId();
  const selectAllHarnessesId = `${idPrefix}-select-all-harnesses`;
  const active = hasSkillTargets(selected);

  const harnessIds = harnesses.map(h => h.id);
  const harnessIdSet = new Set(harnessIds);
  const selectedHarnessCount = selected.harness_ids.filter(id => harnessIdSet.has(id)).length;
  const allHarnessesSelected = harnessIds.length > 0 && selectedHarnessCount === harnessIds.length;

  function toggleAllHarnesses(checked: boolean) {
    const nextHarnesses = checked
      ? [...new Set([...selected.harness_ids, ...harnessIds])]
      : selected.harness_ids.filter(id => !harnessIdSet.has(id));
    setSelected({ providers: [], harness_ids: nextHarnesses });
  }

  return (
    <div className={cn(fillHeight ? "flex min-h-0 flex-1 flex-col gap-3" : "space-y-3")}>
      <div className={cn(
        "overflow-hidden rounded-xl border border-border/70 bg-muted/20 dark:bg-background/35",
        fillHeight ? "flex min-h-40 flex-1 flex-col" : "space-y-0",
      )}>
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
          <div className="flex items-center gap-1.5">
            <h4 className="font-semibold text-foreground">{t("skills.system.globalHarnesses")}</h4>
            {harnesses.length > 0 && (
              <Badge variant="secondary" className="h-4.5 px-1.5 font-mono text-[10px] font-medium">
                {selectedHarnessCount}/{harnesses.length}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-2">
            {harnesses.length > 0 && (
              <label
                htmlFor={selectAllHarnessesId}
                className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground select-none"
              >
                <Checkbox
                  id={selectAllHarnessesId}
                  checked={allHarnessesSelected}
                  indeterminate={selectedHarnessCount > 0 && !allHarnessesSelected}
                  onCheckedChange={checked => toggleAllHarnesses(checked === true)}
                />
                <span>{t("skills.library.selectAll")}</span>
              </label>
            )}
            <Button
              size="xs"
              variant="ghost"
              className="h-6 px-1.5 text-[11px]"
              disabled={!active}
              onClick={() => setSelected({ providers: [], harness_ids: [] })}
            >
              {t("skills.library.libraryOnly")}
            </Button>
          </div>
        </div>
        <div className={cn("p-2.5", fillHeight && "flex min-h-0 flex-1 flex-col")}>
          {harnesses.length === 0 && selected.harness_ids.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-muted-foreground">
              {t("skills.system.noHarnesses")}
            </p>
          ) : (
            <TargetOptions
              choices={harnesses}
              selected={selected.harness_ids}
              onChange={harness_ids => setSelected({ providers: [], harness_ids })}
              fillHeight={fillHeight}
            />
          )}
        </div>
      </div>

      <div className="shrink-0 space-y-2">
        <p className="text-muted-foreground">{t(active ? "skills.library.shared" : "skills.library.stored")}</p>
        {active && (
          <label className="flex cursor-pointer items-center gap-2 select-none">
            <Checkbox checked={copies} onCheckedChange={setCopies} />{t("skills.library.copies")}
          </label>
        )}
      </div>
    </div>
  );
}

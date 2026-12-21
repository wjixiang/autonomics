import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { AcpAgentIcon } from "./acp-agent-icon";
import type { HarnessConfig, SkillInventoryItem, SkillProviderView } from "./acp-types";

export type SkillTargets = { providers: string[]; harness_ids: string[] };
const targetStore = "autonomics.skills.lastTargets";

export function initialSkillTargets(
  item: SkillInventoryItem | undefined,
  providers: SkillProviderView[],
  harnesses: HarnessConfig[],
  activeHarnessId?: string,
): SkillTargets {
  if (item) return {
    providers: (item.provider_targets ?? item.providers).filter(id => id !== "shared"),
    harness_ids: item.harness_ids ?? [],
  };
  try {
    const saved = JSON.parse(localStorage.getItem(targetStore) ?? "null");
    if (Array.isArray(saved?.providers) && Array.isArray(saved?.harness_ids)) return {
      providers: providers.filter(p => saved.providers.includes(p.id)).map(p => p.id),
      harness_ids: harnesses.filter(h => saved.harness_ids.includes(h.id)).map(h => h.id),
    };
  } catch { /* Use the current agent if browser preferences are inaccessible. */ }
  return { providers: [], harness_ids: harnesses.filter(h => h.id === activeHarnessId).map(h => h.id) };
}

export function rememberSkillTargets(selected: SkillTargets) {
  try {
    localStorage.setItem(targetStore, JSON.stringify(selected));
  } catch { /* Optional preferences do not affect an installation. */ }
}

export function hasSkillTargets(selected: SkillTargets) {
  return !!(selected.providers.length || selected.harness_ids.length);
}

export function TargetOptions({ choices, selected, onChange }: {
  choices: { id: string; name: string; preset?: string | null }[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useTranslation("acp");
  const missing = selected.filter(id => !choices.some(choice => choice.id === id));
  return (
    <div className="grid max-h-52 grid-cols-1 gap-1.5 overflow-y-auto p-0.5 sm:grid-cols-2">
      {choices.map(({ id, preset, name }) => {
        const checked = selected.includes(id);
        return (
          <label key={id} className={cn("flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2",
            checked ? "border-primary/45 bg-primary/5" : "hover:bg-muted")}>
            <Checkbox checked={checked} onCheckedChange={next => onChange(next
              ? [...selected, id] : selected.filter(value => value !== id))} />
            <AcpAgentIcon preset={preset} name={name} size={14} variant="inline" />
            <span className="min-w-0 truncate" title={name}>{name}</span>
          </label>
        );
      })}
      {missing.map(id => (
        <label key={id} className="flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2">
          <Checkbox checked onCheckedChange={() => onChange(selected.filter(value => value !== id))} />
          {t("skills.system.unavailableHarness", { name: id })}
        </label>
      ))}
    </div>
  );
}

export function AcpSkillTargets({ providers, harnesses, selected, setSelected, copies, setCopies }: {
  providers: SkillProviderView[];
  harnesses: HarnessConfig[];
  selected: SkillTargets;
  setSelected: (selected: SkillTargets) => void;
  copies: boolean;
  setCopies: (copies: boolean) => void;
}) {
  const { t } = useTranslation("acp");
  const active = hasSkillTargets(selected);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium">{t("skills.system.globalHarnesses")}</h4>
        <Button size="xs" variant="ghost" disabled={!active} onClick={() => setSelected({ providers: [], harness_ids: [] })}>
          {t("skills.library.libraryOnly")}
        </Button>
      </div>
      <TargetOptions choices={harnesses} selected={selected.harness_ids} onChange={harness_ids => setSelected({ ...selected, harness_ids })} />
      <details open={!harnesses.length || selected.providers.length > 0} className="space-y-2">
        <summary className="cursor-pointer font-medium">{t("skills.library.providers")}</summary>
        <p className="text-muted-foreground">{t("skills.library.providerHint")}</p>
        <TargetOptions choices={providers.map(({ id, display_name }) => ({ id, name: display_name, preset: id }))}
          selected={selected.providers} onChange={providers => setSelected({ ...selected, providers })} />
      </details>
      <p className="text-muted-foreground">{t(active ? "skills.library.shared" : "skills.library.stored")}</p>
      {active && (
        <label className="flex cursor-pointer items-center gap-2">
          <Checkbox checked={copies} onCheckedChange={setCopies} />{t("skills.library.copies")}
        </label>
      )}
    </div>
  );
}

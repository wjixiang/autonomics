import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, FolderInput, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { AcpAgentIcon } from "./acp-agent-icon";
import { applyAcpSkillManagement, previewAcpSkillManagement } from "./acp-api";
import type { SkillManagementRequest, SkillProviderView } from "./acp-types";

export type ManagedSkillSelection = {
  name: string;
  target: Extract<SkillManagementRequest["target"], { kind: "discovered" }>;
};

export function AcpManagedSkillDialog({ selection, providers, onClose, onApplied }: {
  selection: ManagedSkillSelection;
  providers: SkillProviderView[];
  onClose: () => void;
  onApplied: () => void;
}) {
  const { t } = useTranslation("acp");
  const idPrefix = useId();
  const selectAllId = `${idPrefix}-select-all`;
  const [selectedProviders, setSelectedProviders] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const request = { target: selection.target, providers: selectedProviders };
  const availableIds = providers.map(provider => provider.id);
  const selectedAvailableCount = selectedProviders.filter(id => availableIds.includes(id)).length;
  const allAvailableSelected = availableIds.length > 0 && selectedAvailableCount === availableIds.length;

  function toggleProvider(id: string, checked: boolean) {
    setError(null);
    setSelectedProviders(previous => checked
      ? [...previous, id]
      : previous.filter(item => item !== id));
  }

  function toggleAllAvailable(checked: boolean) {
    setError(null);
    setSelectedProviders(checked ? availableIds : []);
  }

  async function apply() {
    setPending(true);
    setError(null);
    try {
      const plan = await previewAcpSkillManagement(request);
      if (plan.conflicts.length > 0) {
        setError(plan.conflicts.join("\n"));
        return;
      }
      await applyAcpSkillManagement(request, plan);
      toast.success(t("skills.adoption.applied", { name: selection.name }));
      onApplied();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !pending) onClose(); }}>
      <DialogContent className="max-h-[85vh] gap-4 overflow-y-auto sm:max-w-xl" data-testid="acp-managed-skill-dialog">
        <DialogHeader className="border-b border-border/60 pb-3">
          <div className="flex items-center gap-2.5 pr-6">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/50 text-foreground dark:bg-secondary/80">
              <FolderInput className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <DialogTitle className="truncate text-sm font-semibold">
                {t("skills.adoption.title", { name: selection.name })}
              </DialogTitle>
              <DialogDescription className="text-xs">
                {t("skills.adoption.description")}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {providers.length > 0 && (
          <FieldSet disabled={pending} className="gap-0 overflow-hidden rounded-xl border border-border/70 bg-muted/20 dark:bg-background/35">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2.5">
              <div className="flex items-center gap-2">
                <FieldLegend variant="label" className="mb-0 text-xs font-semibold text-foreground">
                  {t("skills.adoption.targets")}
                </FieldLegend>
                <Badge variant="secondary" className="h-4.5 px-1.5 font-mono text-[10px] font-medium">
                  {selectedAvailableCount}/{providers.length}
                </Badge>
              </div>
              <div className="inline-flex items-center gap-2">
                <Checkbox
                  id={selectAllId}
                  disabled={pending}
                  checked={allAvailableSelected}
                  indeterminate={selectedAvailableCount > 0 && !allAvailableSelected}
                  onCheckedChange={checked => toggleAllAvailable(checked === true)}
                />
                <FieldLabel
                  htmlFor={selectAllId}
                  className="cursor-pointer text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  {t("skills.system.selectAllHarnesses")}
                </FieldLabel>
              </div>
            </div>

            <div className="p-3">
              <FieldGroup className="grid max-h-64 grid-cols-1 gap-2 overflow-y-auto pr-0.5 pb-0.5 sm:grid-cols-2">
                {providers.map((provider, index) => {
                  const checked = selectedProviders.includes(provider.id);
                  const checkboxId = `${idPrefix}-provider-${index}`;
                  return (
                    <label
                      key={provider.id}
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
                        checked={checked}
                        disabled={pending}
                        onCheckedChange={next => toggleProvider(provider.id, next === true)}
                      />
                      <AcpAgentIcon preset={provider.id} name={provider.display_name} variant="inline" size={16} />
                      <span className="min-w-0 flex-1 truncate text-xs font-medium" title={provider.display_name}>
                        {provider.display_name}
                      </span>
                    </label>
                  );
                })}
              </FieldGroup>
            </div>
          </FieldSet>
        )}

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <p className="whitespace-pre-wrap break-words">{error}</p>
          </div>
        )}

        <DialogFooter className="gap-2 border-t border-border/60 pt-3">
          <Button
            type="button"
            size="sm"
            disabled={pending}
            onClick={() => void apply()}
          >
            {pending
              ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              : <Check className="size-3.5" aria-hidden="true" />}
            {t("skills.adoption.adopt")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, CheckCircle2, Eye, Folder, FolderInput, Link2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { AcpAgentIcon } from "./acp-agent-icon";
import { applyAcpSkillManagement, previewAcpSkillManagement } from "./acp-api";
import type { SkillManagementPreview, SkillManagementRequest, SkillProviderView } from "./acp-types";

export type ManagedSkillSelection = {
  name: string;
  target: SkillManagementRequest["target"];
  installedProviders?: string[];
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
  const [preview, setPreview] = useState<SkillManagementPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<"preview" | "apply" | null>(null);
  const pending = pendingAction !== null;
  const adopting = selection.target.kind === "discovered";
  const request = { target: selection.target, providers: selectedProviders };
  const installedSet = new Set(selection.installedProviders ?? []);
  const installedProviders = providers.filter(provider => installedSet.has(provider.id));
  const availableProviders = providers.filter(provider => !installedSet.has(provider.id));
  const providerDisplayNames = new Map(providers.map(provider => [provider.id, provider.display_name]));
  const availableIds = availableProviders.map(provider => provider.id);
  const selectedAvailableCount = selectedProviders.filter(id => availableIds.includes(id)).length;
  const allAvailableSelected = availableIds.length > 0 && selectedAvailableCount === availableIds.length;

  function toggleProvider(id: string, checked: boolean) {
    setPreview(null);
    setError(null);
    setSelectedProviders(previous => checked
      ? [...previous, id]
      : previous.filter(item => item !== id));
  }

  function toggleAllAvailable(checked: boolean) {
    setPreview(null);
    setError(null);
    setSelectedProviders(checked ? availableIds : []);
  }

  async function previewChange() {
    setPendingAction("preview");
    setError(null);
    setPreview(null);
    try {
      setPreview(await previewAcpSkillManagement(request));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPendingAction(null);
    }
  }

  async function apply() {
    if (!preview) return;
    setPendingAction("apply");
    setError(null);
    try {
      await applyAcpSkillManagement(request, preview);
      toast.success(t("skills.adoption.applied", { name: selection.name }));
      onApplied();
    } catch (cause) {
      setPreview(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !pending) onClose(); }}>
      <DialogContent className="max-h-[85vh] gap-4 overflow-y-auto sm:max-w-xl" data-testid="acp-managed-skill-dialog">
        <DialogHeader className="border-b border-border/60 pb-3">
          <div className="flex items-center gap-2.5 pr-6">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/50 text-foreground dark:bg-secondary/80">
              {adopting ? <FolderInput className="size-4" aria-hidden="true" /> : <Link2 className="size-4" aria-hidden="true" />}
            </span>
            <div className="min-w-0 space-y-0.5">
              <DialogTitle className="truncate text-sm font-semibold">
                {t(adopting ? "skills.adoption.title" : "skills.adoption.linksTitle", { name: selection.name })}
              </DialogTitle>
              <DialogDescription className="text-xs">
                {t(adopting ? "skills.adoption.description" : "skills.adoption.linksDescription")}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {!adopting && installedProviders.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border/60 bg-muted/35 px-3 py-2 text-xs dark:bg-background/45">
            <span className="mr-1 text-[11px] font-medium text-muted-foreground">
              {t("skills.table.visibleTo")}
            </span>
            {installedProviders.map(provider => (
              <Badge key={provider.id} variant="secondary" className="gap-1.5 px-2 py-0.5 text-[11px] font-normal">
                <AcpAgentIcon preset={provider.id} name={provider.display_name} variant="inline" size={12} />
                {provider.display_name}
              </Badge>
            ))}
          </div>
        )}

        {availableProviders.length > 0 && (
          <FieldSet disabled={pending} className="gap-0 overflow-hidden rounded-xl border border-border/70 bg-muted/20 dark:bg-background/35">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2.5">
              <div className="flex items-center gap-2">
                <FieldLegend variant="label" className="mb-0 text-xs font-semibold text-foreground">
                  {t("skills.adoption.targets")}
                </FieldLegend>
                <Badge variant="secondary" className="h-4.5 px-1.5 font-mono text-[10px] font-medium">
                  {selectedAvailableCount}/{availableProviders.length}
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
                {availableProviders.map((provider, index) => {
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

        {!adopting && availableProviders.length === 0 && (
          <div className="flex items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 bg-muted/20 px-3.5 py-5 text-xs text-muted-foreground">
            <CheckCircle2 className="size-4 text-success" aria-hidden="true" />
            <span>{t("skills.adoption.allLinked")}</span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <p className="break-words">{error}</p>
          </div>
        )}

        {preview && (
          <div
            className="space-y-3 rounded-xl border border-border/80 bg-muted/30 p-3.5 text-xs dark:bg-background/55"
            aria-live="polite"
          >
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 font-semibold text-foreground">
                <Folder className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <p>{t("skills.adoption.canonicalPath")}</p>
              </div>
              <div className="rounded-lg border border-border/50 bg-card/70 px-2.5 py-2">
                <code className="block break-all font-mono text-[11px] text-muted-foreground">
                  {preview.canonical_path}
                </code>
              </div>
            </div>

            {preview.links.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 font-semibold text-foreground">
                  <Link2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  <p>{t("skills.adoption.linkPaths")}</p>
                  <Badge variant="secondary" className="h-4.5 px-1.5 font-mono text-[10px] font-medium">
                    {preview.links.length}
                  </Badge>
                </div>
                <ul className="space-y-1.5">
                  {preview.links.map(link => (
                    <li
                      key={link.path}
                      className="space-y-1 rounded-lg border border-border/50 bg-card/70 px-2.5 py-2"
                    >
                      {link.providers.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1">
                          {link.providers.map(providerId => {
                            const displayName = providerDisplayNames.get(providerId) ?? providerId;
                            return (
                              <Badge key={providerId} variant="secondary" className="h-4.5 gap-1 px-1.5 text-[10px]">
                                <AcpAgentIcon preset={providerId} name={displayName} variant="inline" size={11} />
                                {displayName}
                              </Badge>
                            );
                          })}
                        </div>
                      )}
                      <code className="block break-all font-mono text-[11px] text-muted-foreground">
                        {link.path}
                      </code>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {preview.conflicts.length > 0 && (
              <ul className="space-y-1 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-destructive">
                {preview.conflicts.map(conflict => (
                  <li key={conflict} className="flex items-start gap-1.5 break-all text-[11px]">
                    <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                    <span>{conflict}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <DialogFooter className="gap-2 border-t border-border/60 pt-3">
          <Button
            type="button"
            size="sm"
            variant={preview ? "outline" : "default"}
            disabled={pending || (!adopting && selectedProviders.length === 0)}
            onClick={() => void previewChange()}
          >
            {pendingAction === "preview"
              ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              : <Eye className="size-3.5" aria-hidden="true" />}
            {t("skills.system.preview")}
          </Button>
          {preview && (
            <Button
              type="button"
              size="sm"
              disabled={pending || preview.conflicts.length > 0}
              onClick={() => void apply()}
            >
              {pendingAction === "apply"
                ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                : <Check className="size-3.5" aria-hidden="true" />}
              {t(adopting ? "skills.adoption.adopt" : "skills.adoption.addLinks")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

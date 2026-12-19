import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { applyAcpBulkSkillAdoption, previewAcpBulkSkillAdoption } from "./acp-api";
import type { BulkSkillAdoptionItem, BulkSkillAdoptionPreview, BulkSkillAdoptionResult } from "./acp-types";

export function AcpBulkSkillAdoptionDialog({ onClose, onApplied }: {
  onClose: () => void;
  onApplied: () => void;
}) {
  const { t } = useTranslation("acp");
  const [preview, setPreview] = useState<BulkSkillAdoptionPreview | null>(null);
  const [result, setResult] = useState<BulkSkillAdoptionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const groupsNeedingChoice = preview?.needs_choice ?? [];
  const unresolved = groupsNeedingChoice.filter(group => !Object.hasOwn(selections, group.name)).length;
  const selectedCount = (preview?.ready.length ?? 0) + groupsNeedingChoice.length - unresolved;
  const skipped = [...(preview?.skipped ?? []), ...(result?.skipped ?? [])];

  useEffect(() => {
    const controller = new AbortController();
    void previewAcpBulkSkillAdoption(controller.signal).then(setPreview, cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => controller.abort();
  }, []);

  async function apply() {
    if (!preview || !selectedCount || applying || result) return;
    const items: BulkSkillAdoptionItem[] = preview.ready.map(group => ({
      group, selected_digest: group.versions[0].digest,
    }));
    for (const group of preview.needs_choice) {
      if (Object.hasOwn(selections, group.name)) {
        items.push({ group, selected_digest: selections[group.name] });
      }
    }
    setApplying(true);
    setError(null);
    try {
      setResult(await applyAcpBulkSkillAdoption(items));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      onApplied();
      setApplying(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !applying) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl" data-testid="acp-bulk-skill-adoption">
        <DialogHeader>
          <DialogTitle>{t("skills.adoption.bulk.action")}</DialogTitle>
          <DialogDescription>{t("skills.adoption.bulk.description")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 text-xs" aria-live="polite" aria-busy={applying || (!preview && !error)}>
          {error && <p role="alert" className="break-words text-destructive">{error}</p>}
          {!preview && !error && <p className="text-muted-foreground">{t("skills.adoption.bulk.scanning")}</p>}
          {result && <p className="font-medium">{t("skills.adoption.bulk.completed", { count: result.adopted.length })}</p>}
          {unresolved > 0 && (
            <p className="text-muted-foreground">{t("skills.adoption.bulk.unresolved", { count: unresolved })}</p>
          )}
          {!result && preview && preview.ready.length > 0 && (
            <section>
              <h3 className="mb-1 font-medium">{t("skills.adoption.bulk.ready", { count: preview.ready.length })}</h3>
              <ul className="max-h-40 overflow-y-auto rounded-md border p-2">
                {preview.ready.map(group => (
                  <li key={group.name} className="break-all py-1">
                    <span className="font-medium">{group.name}</span>
                    {group.versions[0].source_paths.map(path => (
                      <code key={path} className="block text-muted-foreground">{path}</code>
                    ))}
                    <code className="block text-muted-foreground">→ {group.canonical_path}</code>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {!result && groupsNeedingChoice.length > 0 && (
            <section className="space-y-2">
              <h3 className="font-medium">{t("skills.adoption.bulk.needsChoice", { count: groupsNeedingChoice.length })}</h3>
              <p className="text-muted-foreground">{t("skills.adoption.bulk.chooseDescription")}</p>
              <div className="max-h-64 space-y-2 overflow-y-auto">
                {groupsNeedingChoice.map(group => (
                  <fieldset key={group.name} disabled={applying} className="space-y-2 rounded-md border p-2">
                    <legend className="px-1 font-medium">{group.name}</legend>
                    <label className="flex items-center gap-2">
                      <input
                        type="radio"
                        name={group.name}
                        checked={!Object.hasOwn(selections, group.name)}
                        onChange={() => setSelections(previous => {
                          const next = { ...previous };
                          delete next[group.name];
                          return next;
                        })}
                      />
                      {t("skills.adoption.bulk.leaveUnchanged")}
                    </label>
                    {group.versions.map((version, index) => {
                      const manifest = preview?.manifest_previews[version.digest];
                      return (
                        <div key={version.digest}>
                          <label className="flex items-start gap-2">
                            <input
                              type="radio"
                              name={group.name}
                              className="mt-0.5"
                              checked={selections[group.name] === version.digest}
                              onChange={() => setSelections(previous => ({ ...previous, [group.name]: version.digest }))}
                            />
                            <span className="min-w-0 break-all">
                              <span className="font-medium">{t("skills.adoption.bulk.keepVersion", { number: index + 1 })}</span>
                              {version.description && <span className="block break-words">{version.description}</span>}
                              {version.source_paths.map(path => (
                                <code key={path} className="block text-muted-foreground">{path}</code>
                              ))}
                            </span>
                          </label>
                          {manifest && (
                            <details className="ms-5 mt-1">
                              <summary className="cursor-pointer text-muted-foreground">
                                {t("skills.adoption.bulk.showManifest")}
                              </summary>
                              <pre className="max-h-40 overflow-auto rounded bg-muted p-2 whitespace-pre-wrap break-words">{manifest.text}</pre>
                              {manifest.truncated && <p className="text-muted-foreground">{t("skills.adoption.bulk.truncatedManifest")}</p>}
                            </details>
                          )}
                        </div>
                      );
                    })}
                  </fieldset>
                ))}
              </div>
            </section>
          )}
          {!result && preview && !preview.ready.length && !groupsNeedingChoice.length && (
            <p className="text-muted-foreground">{t("skills.adoption.bulk.empty")}</p>
          )}
          {skipped.length > 0 && (
            <section>
              <h3 className="mb-1 font-medium">{t("skills.adoption.bulk.skipped", { count: skipped.length })}</h3>
              <ul className="max-h-40 overflow-y-auto rounded-md border p-2">
                {skipped.map(item => (
                  <li key={item.id} className="break-words py-1">
                    <span className="font-medium">{item.name}</span>
                    {item.source_path && <code className="block break-all text-muted-foreground">{item.source_path}</code>}
                    <p className="text-destructive">{item.reason}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={applying} onClick={onClose}>
            {t(result ? "skills.adoption.bulk.done" : "skills.adoption.bulk.cancel")}
          </Button>
          {!result && selectedCount > 0 && (
            <Button type="button" disabled={applying} onClick={() => void apply()}>
              {applying
                ? t("skills.adoption.bulk.applying")
                : t("skills.adoption.bulk.confirm", { count: selectedCount })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

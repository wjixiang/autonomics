import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { applyAcpBulkSkillAdoption, previewAcpBulkSkillAdoption } from "./acp-api";
import type { BulkSkillAdoptionPreview, BulkSkillAdoptionResult } from "./acp-types";

export function AcpBulkSkillAdoptionDialog({ onClose, onApplied }: {
  onClose: () => void;
  onApplied: () => void;
}) {
  const { t } = useTranslation("acp");
  const [preview, setPreview] = useState<BulkSkillAdoptionPreview | null>(null);
  const [result, setResult] = useState<BulkSkillAdoptionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const skipped = [...(preview?.skipped ?? []), ...(result?.skipped ?? [])];

  useEffect(() => {
    const controller = new AbortController();
    void previewAcpBulkSkillAdoption(controller.signal).then(setPreview, cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => controller.abort();
  }, []);

  async function apply() {
    if (!preview?.ready.length || applying || result) return;
    setApplying(true);
    setError(null);
    try {
      setResult(await applyAcpBulkSkillAdoption(preview.ready));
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
          {!result && preview && (preview.ready.length > 0 ? (
            <section>
              <h3 className="mb-1 font-medium">{t("skills.adoption.bulk.ready", { count: preview.ready.length })}</h3>
              <ul className="max-h-40 overflow-y-auto rounded-md border p-2">
                {preview.ready.map(({ id, preview: item }) => (
                  <li key={id} className="break-all py-1">
                    <span className="font-medium">{item.name}</span>
                    <code className="block text-muted-foreground">{item.source_path}</code>
                    <code className="block text-muted-foreground">→ {item.canonical_path}</code>
                  </li>
                ))}
              </ul>
            </section>
          ) : <p className="text-muted-foreground">{t("skills.adoption.bulk.empty")}</p>)}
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
          {!result && Boolean(preview?.ready.length) && (
            <Button type="button" disabled={applying} onClick={() => void apply()}>
              {applying
                ? t("skills.adoption.bulk.applying")
                : t("skills.adoption.bulk.confirm", { count: preview?.ready.length })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

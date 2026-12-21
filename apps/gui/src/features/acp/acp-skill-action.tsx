import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Confirmation = { title: string; detail: string; proceed: () => void };

// The Gateway also serves CLI clients, so unknown diagnostics stay readable verbatim.
export function SkillWarning({ message, name }: { message: string; name: string }) {
  const { t } = useTranslation("acp");
  const warnings = new Map([
    [name + ": the project skill may shadow a global installation.", "skills.project.shadow"],
    ["No license declared. Check redistribution rights before sharing.", "skills.studio.licenseWarning"],
    ["Review scripts and executable files before running a trial or sharing.", "skills.studio.scriptWarning"],
    ["Review binary assets separately for private information.", "skills.studio.binaryWarning"],
  ]);
  const key = warnings.get(message);
  return <span className="break-words text-amber-700 dark:text-amber-300">{key ? t(key, { name }) : message}</span>;
}

export function useSkillAction() {
  const { t } = useTranslation("acp");
  const [pending, setPending] = useState(false);
  const [controller, setController] = useState<AbortController>();
  const [error, setError] = useState("");
  const [confirmation, confirm] = useState<Confirmation | null>(null);

  async function run(action: () => Promise<void>, abort?: AbortController) {
    if (pending) return;
    setPending(true);
    setController(abort);
    setError("");
    try {
      await action();
    } catch (cause) {
      if (!abort?.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
      setController(undefined);
    }
  }

  function leave(dirty: boolean, proceed: () => void) {
    if (pending) return;
    if (dirty) confirm({ title: t("skills.studio.discard"), detail: t("skills.studio.unsaved"), proceed });
    else proceed();
  }

  const feedback = (
    <>
      {pending && <div role="status" className="sticky top-0 z-10 flex items-center gap-2 rounded-lg bg-popover py-2">
        <Loader2 className="size-4 animate-spin" />{t("skills.collections.working")}
        {controller && <Button size="xs" variant="outline" onClick={() => controller.abort()}>{t("skills.adoption.bulk.cancel")}</Button>}
      </div>}
      {error && <p role="alert" className="sticky top-0 z-10 max-h-32 overflow-auto break-all rounded-lg border bg-popover p-3 text-destructive">
        {error}
      </p>}
      <Dialog open={!!confirmation} onOpenChange={open => { if (!open) confirm(null); }}>
        {confirmation && <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{confirmation.title}</DialogTitle>
            <DialogDescription className="break-words">{confirmation.detail}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => confirm(null)}>{t("skills.adoption.bulk.cancel")}</Button>
            <Button variant="destructive" onClick={() => { confirm(null); confirmation.proceed(); }}>{confirmation.title}</Button>
          </DialogFooter>
        </DialogContent>}
      </Dialog>
    </>
  );
  return { pending, confirming: !!confirmation, setError, run, confirm, leave, feedback };
}

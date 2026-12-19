import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { checkAcpRewindCheckpoint } from "./acp-api";
import type { RewindCheckpointReason, RewindCheckpointStatus } from "./acp-types";

export type AcpRewindTarget = {
  seq: number;
};

function checkpointUnavailableMessage(
  reason: RewindCheckpointReason | null | undefined,
  t: (key: string) => string,
): string {
  switch (reason) {
    case "non_git":
      return t("rewind.unavailableNonGit");
    case "workspace_busy":
      return t("rewind.unavailableWorkspaceBusy");
    case "capture_failed":
      return t("rewind.unavailableCaptureFailed");
    case "no_checkpoint":
      return t("rewind.unavailableNoCheckpoint");
    case "git_index_locked":
      return t("rewind.gitIndexLocked");
    case "checkpoint_unavailable":
    default:
      return t("rewind.unavailableExpired");
  }
}

/**
 * Confirmation dialog for rewinding an ACP chat to an earlier user message,
 * ported from Orca's native-chat rewind dialog. Probes whether a workspace
 * Git snapshot exists for the target turn and offers an optional checkbox to
 * also restore workspace files.
 */
export function AcpRewindDialog({
  sessionId,
  target,
  submitting,
  onClose,
  onConfirm,
}: {
  sessionId: string;
  target: AcpRewindTarget | null;
  submitting: boolean;
  onClose: () => void;
  onConfirm: (seq: number, restoreFiles: boolean) => void;
}) {
  const { t } = useTranslation("acp");
  const checkboxId = useId();
  const [checkpoint, setCheckpoint] = useState<"checking" | RewindCheckpointStatus>("checking");
  const [restoreFiles, setRestoreFiles] = useState(false);

  useEffect(() => {
    if (!target) return;
    setCheckpoint("checking");
    setRestoreFiles(false);
    const controller = new AbortController();
    checkAcpRewindCheckpoint(sessionId, target.seq, controller.signal)
      .then((status) => {
        if (!controller.signal.aborted) {
          setCheckpoint(status);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCheckpoint({ can_restore_files: false, reason: "checkpoint_unavailable" });
        }
      });
    return () => controller.abort();
  }, [sessionId, target]);

  if (!target) return null;

  const checking = checkpoint === "checking";
  const canRestoreFiles = !checking && checkpoint.can_restore_files;
  const effectiveRestoreFiles = canRestoreFiles && restoreFiles;
  const snapshotDescription = checking
    ? t("rewind.checkingSnapshot")
    : canRestoreFiles
      ? t("rewind.restoreFilesDescription")
      : checkpointUnavailableMessage(checkpoint.reason, t);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <DialogContent showCloseButton={!submitting} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("rewind.title")}</DialogTitle>
          <DialogDescription>{t("rewind.confirmationBase")}</DialogDescription>
        </DialogHeader>

        <label
          htmlFor={checkboxId}
          className={cn(
            "flex items-start gap-3 rounded-lg border border-border/70 px-3 py-2.5 transition-colors",
            canRestoreFiles && !submitting
              ? "cursor-pointer bg-muted/20 hover:bg-accent/40"
              : "cursor-not-allowed opacity-60",
          )}
        >
          <Checkbox
            id={checkboxId}
            checked={effectiveRestoreFiles}
            disabled={!canRestoreFiles || submitting}
            onCheckedChange={(checked) => setRestoreFiles(checked === true)}
            className="mt-0.5"
          />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-foreground">
              {t("rewind.restoreFilesLabel")}
            </span>
            <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
              {snapshotDescription}
            </span>
          </span>
        </label>

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={onClose}>
            {t("rewind.cancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={effectiveRestoreFiles ? "destructive" : "default"}
            disabled={checking || submitting}
            onClick={() => onConfirm(target.seq, effectiveRestoreFiles)}
          >
            {effectiveRestoreFiles ? t("rewind.confirmWithFiles") : t("rewind.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

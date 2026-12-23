// Confirmation for removing a workspace. Shared by the workspace panel's
// Delete button and the sidebar's workspace context menu.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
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
import { deleteAcpWorkspace } from "./acp-workspace-api";
import type { AcpWorkspace } from "./acp-types";

type DeleteOptions = { delete_files: boolean; force: boolean; delete_branch: boolean };

export function AcpWorkspaceDeleteDialog({ workspace, onClose, onDeleted }: {
  workspace: AcpWorkspace;
  /** Set whenever the dialog should show, so the options reset on reopen. */
  onClose: () => void;
  onDeleted?: () => Promise<void> | void;
}) {
  const { t } = useTranslation("acp");
  const [options, setOptions] = useState<DeleteOptions>({ delete_files: false, force: false, delete_branch: false });
  const [busy, setBusy] = useState(false);
  const patch = (change: Partial<DeleteOptions>) => setOptions(current => ({ ...current, ...change }));
  async function confirm() {
    setBusy(true);
    try {
      await deleteAcpWorkspace(workspace.id, options);
      await onDeleted?.();
      onClose();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("workspace.deleteWorkspaceTitle")}</DialogTitle>
          <DialogDescription>{t("workspace.deleteWorkspaceDesc", { name: workspace.name })}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5 text-xs">
          {workspace.kind === "managed" && (
            <label className="flex items-center gap-1.5">
              <Checkbox checked={options.delete_files} onCheckedChange={(checked) => patch({ delete_files: Boolean(checked) })} />
              {t("workspace.deleteFilesToo")}
            </label>
          )}
          {workspace.kind === "worktree" && (
            <>
              <p className="text-muted-foreground">{t("workspace.deleteWorktreeNote")}</p>
              <label className="flex items-center gap-1.5">
                <Checkbox checked={options.force} onCheckedChange={(checked) => patch({ force: Boolean(checked) })} />
                {t("workspace.forceDiscard")}
              </label>
              <label className="flex items-center gap-1.5">
                <Checkbox checked={options.delete_branch} onCheckedChange={(checked) => patch({ delete_branch: Boolean(checked) })} />
                {t("workspace.deleteBranch")}
              </label>
            </>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>{t("workspace.cancel")}</Button>
          <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {t("workspace.deleteWorkspace")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

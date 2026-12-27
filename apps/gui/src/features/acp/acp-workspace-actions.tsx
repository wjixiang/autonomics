import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, FolderPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { refreshAcpOverview } from "./acp-store";
import type { AcpWorkspace } from "./acp-types";
import { AcpWorkspaceDeleteDialog } from "./acp-workspace-delete-dialog";
import { NewAcpWorktreeDialog, NewAcpWorkspaceDialog } from "./acp-workspace-dialogs";
import { refreshAcpWorkspaces } from "./acp-workspace-store";

export function useAcpWorkspaceActions(selectWorkspace: (id: string) => void) {
  const { t } = useTranslation("acp");
  const [deletingWorkspace, setDeletingWorkspace] = useState<AcpWorkspace | null>(null);
  const [newWorkspaceKind, setNewWorkspaceKind] = useState<"managed" | "local" | null>(null);
  const [worktreeParent, setWorktreeParent] = useState<AcpWorkspace | null>(null);

  const onCreated = (workspace: AcpWorkspace) => {
    void refreshAcpWorkspaces().then(() => selectWorkspace(workspace.id));
  };

  const buttons = (
    <>
      {[
        {
          testId: "acp-new-managed-workspace",
          labelKey: "sidebar.newWorkspace",
          titleKey: "workspace.newManaged",
          descriptionKey: "workspace.newManagedDesc",
          Icon: FolderPlus,
          open: () => setNewWorkspaceKind("managed"),
        },
        {
          testId: "acp-register-local-workspace",
          labelKey: "sidebar.openLocalFolder",
          titleKey: "workspace.registerLocal",
          descriptionKey: "workspace.registerLocalDesc",
          Icon: FolderOpen,
          open: () => setNewWorkspaceKind("local"),
        },
      ].map((action) => (
        // Hovering lights the icon up and says what the action does.
        <HoverCard key={action.testId}>
          <HoverCardTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                className="text-muted-foreground transition-colors hover:bg-accent hover:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground"
                aria-label={t(action.labelKey)}
                data-testid={action.testId}
                onClick={action.open}
              >
                <action.Icon className="size-3.5" />
              </Button>
            }
          />
          <HoverCardContent side="bottom" align="start" className="w-60 space-y-1 p-2.5 text-xs" data-testid={`${action.testId}-hint`}>
            <div className="font-medium">{t(action.titleKey)}</div>
            <p className="text-muted-foreground">{t(action.descriptionKey)}</p>
          </HoverCardContent>
        </HoverCard>
      ))}
    </>
  );
  const dialogs = (
    <>
      {deletingWorkspace && (
        <AcpWorkspaceDeleteDialog
          workspace={deletingWorkspace}
          onClose={() => setDeletingWorkspace(null)}
          onDeleted={() => {
            return Promise.all([refreshAcpWorkspaces(), refreshAcpOverview()]).then(() => undefined);
          }}
        />
      )}
      <NewAcpWorkspaceDialog
        open={newWorkspaceKind !== null}
        kind={newWorkspaceKind ?? "managed"}
        onOpenChange={(open) => { if (!open) setNewWorkspaceKind(null); }}
        onCreated={onCreated}
      />
      <NewAcpWorktreeDialog
        open={worktreeParent !== null}
        parent={worktreeParent}
        onOpenChange={(open) => { if (!open) setWorktreeParent(null); }}
        onCreated={onCreated}
      />
    </>
  );
  return { buttons, dialogs, onNewWorktree: setWorktreeParent, onDelete: setDeletingWorkspace };
}

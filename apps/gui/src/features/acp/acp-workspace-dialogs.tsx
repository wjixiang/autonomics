import { activeProjectId, linkCreatedWorkspace } from "@/app/workbench/workbench-store";
// Open a local directory or create a Git worktree of a registered repository.
import { useEffect, useState } from "react";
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
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { AcpWorkspace, PermissionMode, PermissionModeChoice } from "./acp-types";
import { PermissionModeIcon } from "./acp-permission-icon";
import { ensureAcpLoaded, useAcpSelector } from "./acp-store";
import { createAcpWorktree, createAcpWorkspace } from "./acp-workspace-api";
import { upsertAcpWorkspace } from "./acp-workspace-store";
import { AcpHostFolderPicker } from "./acp-host-folder-picker";
import { AcpHostPathInput } from "./acp-host-path-input";

function useSubmit(open: boolean, onDone: (workspace: AcpWorkspace) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) setError(null);
  }, [open]);
  const submit = async (action: () => Promise<AcpWorkspace>) => {
    setBusy(true);
    try {
      const origin = activeProjectId();
      const workspace = await action();
      linkCreatedWorkspace(origin, workspace.id);
      onDone(workspace);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, submit };
}

export function NewAcpWorkspaceDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (workspace: AcpWorkspace) => void;
}) {
  const { t } = useTranslation("acp");
  const defaultPermissionMode = useAcpSelector((snap) => snap.defaultPermissionMode);
  const [name, setName] = useState("");
  const [rootPath, setRootPath] = useState("");
  const [permissionMode, setPermissionMode] = useState<PermissionModeChoice>("inherit");
  const [browsing, setBrowsing] = useState(false);
  const permissionItems: { value: PermissionModeChoice; label: string }[] = [
    {
      value: "inherit",
      label: t("permissions.inheritWorkspaceWithEffective", {
        mode: t(`permissions.${defaultPermissionMode}`),
      }),
    },
    { value: "ask", label: t("permissions.ask") },
    { value: "auto_allow_workspace", label: t("permissions.auto_allow_workspace") },
    { value: "auto_allow_all", label: t("permissions.auto_allow_all") },
  ];
  const effectivePermission: PermissionMode =
    permissionMode === "inherit" ? defaultPermissionMode : permissionMode;
  const { busy, error, submit } = useSubmit(props.open, (workspace) => {
    upsertAcpWorkspace(workspace);
    toast.success(t("workspace.createdToast", { name: workspace.name }));
    props.onOpenChange(false);
    props.onCreated?.(workspace);
  });
  useEffect(() => {
    if (props.open) {
      ensureAcpLoaded();
      setName("");
      setRootPath("");
      setPermissionMode("inherit");
    }
  }, [props.open]);
  const chosen = (path: string) => {
    setRootPath(path);
    // The folder's own name is the natural name for the workspace.
    if (!name.trim()) setName(path.split(/[\\/]/).filter(Boolean).pop() ?? path);
    setBrowsing(false);
  };

  const path = rootPath.trim();
  const canSubmit = !busy && Boolean(path);
  const save = () => {
    if (!canSubmit) return;
    void submit(() => createAcpWorkspace({
      kind: "local",
      name: name.trim() || path.split(/[\\/]/).filter(Boolean).pop() || path,
      root_path: path,
      permission_mode: permissionMode === "inherit" ? undefined : permissionMode,
    }));
  };

  return (
    <Dialog open={props.open} onOpenChange={(open) => { if (!busy) props.onOpenChange(open); }}>
      <DialogContent className="sm:max-w-md" data-testid="acp-new-workspace-dialog" data-kind="local">
        <DialogHeader>
          <DialogTitle>{t("sidebar.openWorkspace")}</DialogTitle>
          <DialogDescription>{t("workspace.registerLocalDesc")}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-1.5">
          <AcpHostPathInput
            autoFocus
            ariaLabel={t("workspace.rootPath")}
            placeholder={t("workspace.rootPathPlaceholder")}
            value={rootPath}
            disabled={busy}
            onChange={setRootPath}
            onSelectPath={(path) => {
              setRootPath(path);
              if (!name.trim()) setName(path.split(/[\\/]/).filter(Boolean).pop() ?? path);
            }}
          />
          <Button variant="outline" disabled={busy} data-testid="acp-workspace-browse" onClick={() => setBrowsing(true)}>
            {t("workspace.browse")}
          </Button>
        </div>
        <Input
          aria-label={t("workspace.name")}
          placeholder={t("workspace.namePlaceholder")}
          value={name}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) save();
          }}
        />
        <div className="grid gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            {t("workspace.permissionMode")}
          </span>
          <div className="flex items-center gap-2">
            <PermissionModeIcon
              mode={effectivePermission}
              className={effectivePermission === "ask" ? "text-muted-foreground" : undefined}
            />
            <Select
              disabled={busy}
              items={permissionItems}
              value={permissionMode}
              onValueChange={(value) => {
                if (value) setPermissionMode(value as PermissionModeChoice);
              }}
            >
              <SelectTrigger aria-label={t("workspace.permissionMode")} size="sm" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {permissionItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => props.onOpenChange(false)}>{t("workspace.cancel")}</Button>
          <Button disabled={!canSubmit} onClick={save}>
            {t("workspace.ok")}
          </Button>
        </DialogFooter>
      </DialogContent>
      <AcpHostFolderPicker
        open={browsing}
        initialPath={rootPath.trim() || undefined}
        onOpenChange={setBrowsing}
        onPick={chosen}
      />
    </Dialog>
  );
}

export function NewAcpWorktreeDialog(props: {
  open: boolean;
  parent: AcpWorkspace | null;
  onOpenChange: (open: boolean) => void;
  onCreated?: (workspace: AcpWorkspace) => void;
}) {
  const { t } = useTranslation("acp");
  const [branch, setBranch] = useState("");
  const [baseBranch, setBaseBranch] = useState("");
  const [reuse, setReuse] = useState(false);
  const { busy, error, submit } = useSubmit(props.open, (workspace) => {
    upsertAcpWorkspace(workspace);
    toast.success(t("workspace.worktreeCreatedToast", { branch: workspace.git_branch ?? workspace.name }));
    props.onOpenChange(false);
    props.onCreated?.(workspace);
  });
  useEffect(() => {
    if (props.open) {
      setBranch("");
      setBaseBranch("");
      setReuse(false);
    }
  }, [props.open]);
  const parent = props.parent;

  return (
    <Dialog open={props.open} onOpenChange={(open) => { if (!busy) props.onOpenChange(open); }}>
      <DialogContent className="sm:max-w-md" data-testid="acp-new-worktree-dialog">
        <DialogHeader>
          <DialogTitle>{t("workspace.newWorktree")}</DialogTitle>
          <DialogDescription>{t("workspace.newWorktreeDesc", { name: parent?.name ?? "" })}</DialogDescription>
        </DialogHeader>
        <Input autoFocus aria-label={t("workspace.branch")} placeholder={t("workspace.branchPlaceholder")} value={branch} disabled={busy} onChange={(event) => setBranch(event.target.value)} />
        <Input aria-label={t("workspace.baseBranch")} placeholder={t("workspace.baseBranchPlaceholder")} value={baseBranch} disabled={busy} onChange={(event) => setBaseBranch(event.target.value)} />
        <label className="flex items-center gap-1.5 text-xs">
          <Checkbox checked={reuse} disabled={busy} onCheckedChange={(checked) => setReuse(Boolean(checked))} />
          {t("workspace.reuseBranch")}
        </label>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => props.onOpenChange(false)}>{t("workspace.cancel")}</Button>
          <Button
            disabled={busy || !parent || branch.trim().length === 0}
            onClick={() => void submit(() => createAcpWorktree(parent!.id, { branch: branch.trim(), base_branch: baseBranch.trim() || undefined, reuse_branch: reuse }))}
          >
            {t("workspace.ok")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

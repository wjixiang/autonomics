import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ensureAcpWorkspacesLoaded, NewAcpWorkspaceDialog, openAcpWorkspaceTab, useAcpWorkspaces } from "@/features/acp";
import type { Project } from "../project-index";
import { saveProject, useProjectIndex } from "../workbench-store";

export function ProjectDialog({ project, onClose, onSaved }: {
  project?: Project;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation("workbench");
  const { projects } = useProjectIndex();
  const { workspaces, error } = useAcpWorkspaces();
  const [name, setName] = useState(project?.name ?? "");
  const [choice, setChoice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => { void ensureAcpWorkspacesLoaded(); }, []);
  const owners = new Map(projects.filter(p => p.workspaceId).map(p => [p.workspaceId, p.name]));
  const previous = new Set(project?.pendingWorkspaceIds);
  const options = (workspaces ?? []).filter(w => !w.archived && !owners.has(w.id))
    .sort((a, b) => Number(previous.has(b.id)) - Number(previous.has(a.id)));
  const id = project?.workspaceId ?? options.find(w => w.id === choice)?.id;
  const workspace = workspaces?.find(w => w.id === id);
  const title = !project ? t("projects.new") : project.workspaceId ? t("projects.settings") : t("projects.bind");
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md" data-project-dialog="">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t(previous.size ? "projects.resolveWorkspace" : "projects.fixed")}</DialogDescription>
        </DialogHeader>
        <form className="grid min-w-0 gap-4" onSubmit={event => {
          event.preventDefault();
          if (!id || !saveProject(name, id, project?.id)) return setInvalid(true);
          onSaved();
        }}>
          <label className="grid gap-1.5 text-sm">{t("projects.name")}
            <Input autoFocus required value={name} onChange={e => { setName(e.target.value); setInvalid(false); }} />
          </label>
          <div className="grid min-w-0 gap-1.5 text-sm">
            <span>{t("projects.workspace")}</span>
            {project?.workspaceId ? (
              <Button type="button" variant="outline" className="min-w-0 justify-between" onClick={() => {
                openAcpWorkspaceTab(project.workspaceId!);
                onSaved();
              }}>
                <span className="truncate">{workspace?.name ?? project.workspaceId}</span><Settings2 />
              </Button>
            ) : <>
              <Select items={options.map(w => ({ value: w.id, label: w.name }))} value={id ?? null} onValueChange={setChoice}>
                <SelectTrigger className="w-full" aria-label={t("projects.workspace")}>
                  <SelectValue placeholder={t("projects.choose")} />
                </SelectTrigger>
                <SelectContent>
                  {options.map(w => <SelectItem key={w.id} value={w.id}>
                    <span className="grid min-w-0"><span>{w.name}</span>
                      <span className="truncate text-xs text-muted-foreground">{w.root_path}</span>
                    </span>
                  </SelectItem>)}
                </SelectContent>
              </Select>
              {[...previous].map(value => (
                <span key={value} className="truncate text-xs text-muted-foreground">
                  {workspaces?.find(w => w.id === value)?.name ?? value}
                  {owners.has(value) && ` · ${t("projects.owner", { name: owners.get(value) })}`}
                </span>
              ))}
              <Button type="button" size="sm" variant="outline" onClick={() => setCreating(true)}>
                <FolderOpen />{t("projects.createWorkspace")}
              </Button>
            </>}
            {workspace && <span className="break-all text-xs text-muted-foreground">{workspace.root_path}</span>}
            {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
          </div>
          {invalid && <p role="alert" className="text-xs text-destructive">{t("projects.duplicate")}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>{t("projects.cancel")}</Button>
            <Button type="submit" disabled={!name.trim() || !id}>{t("projects.save")}</Button>
          </DialogFooter>
        </form>
        <NewAcpWorkspaceDialog open={creating} onOpenChange={setCreating} onCreated={created => {
          setChoice(created.id);
          if (!name.trim()) setName(created.name);
        }} />
      </DialogContent>
    </Dialog>
  );
}

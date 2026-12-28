import { useState } from "react";
import { FolderOpen, Link2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Project } from "@/app/workbench/project-index";
import { setProjectWorkLink } from "@/app/workbench/workbench-store";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { Snapshot } from "./work-snapshot";

export function projectWork(project?: Project, snapshot?: Snapshot): Snapshot {
  if (!snapshot) return { goals: [], tasks: [], inbox: [] };
  if (!project) return snapshot;
  const goals = new Set(project.goalIds);
  const standalone = new Set(project.taskIds);
  const tasks = snapshot.tasks.filter(task =>
    task.input.goal_id ? goals.has(task.input.goal_id) : standalone.has(task.id));
  const ids = new Set(tasks.map(task => task.id));
  return {
    goals: snapshot.goals.filter(goal => goals.has(goal.id)),
    tasks,
    inbox: snapshot.inbox.filter(item => ids.has(item.task_id)),
  };
}

export function ProjectWorkLinks({ project, snapshot, open, setOpen }: {
  project: Project; snapshot?: Snapshot; open: boolean; setOpen: (open: boolean) => void;
}) {
  const { t } = useTranslation("work");
  const [query, setQuery] = useState("");
  const search = query.trim().toLocaleLowerCase();
  const groups = open && snapshot ? [
    { key: "goalIds", title: t("goals"), rows: snapshot.goals.map(g => ({ id: g.id, title: g.original.objective, status: g.status })) },
    { key: "taskIds", title: t("standaloneTasks"), rows: snapshot.tasks.filter(a => !a.input.goal_id)
      .map(a => ({ id: a.id, title: a.input.objective, status: a.status })) },
  ] as const : [];

  return <div className="flex items-center gap-2 border-b bg-muted/30 px-4 py-1 text-xs">
    <FolderOpen className="size-4 shrink-0 text-muted-foreground" />
    <span className="flex-1 truncate font-medium" title={project.name}>{project.name}</span>
    <Button variant="ghost" size="sm" disabled={!snapshot} onClick={() => { setQuery(""); setOpen(true); }}>
      <Link2 />{t("manageLinks")}
    </Button>
    <Dialog open={open} onOpenChange={value => { setQuery(""); setOpen(value); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="break-words">{t("projectWork")} · {project.name}</DialogTitle>
          <DialogDescription>{t("projectLinkHint")}</DialogDescription>
        </DialogHeader>
        <Input aria-label={t("search")} placeholder={t("search")} value={query} onChange={event => setQuery(event.target.value)} />
        <div className="max-h-[48dvh] overflow-y-auto">
          {groups.map(({ key, title, rows }) => {
            const linked = new Set(project[key]);
            const matches = rows.filter(row => (row.title + " " + row.id).toLocaleLowerCase().includes(search));
            return <fieldset key={key} className="min-w-0 pb-3">
              <legend className="px-2 py-1 text-xs font-medium text-muted-foreground">{title} · {linked.size}</legend>
              {!matches.length && <p className="px-2 py-1 text-xs text-muted-foreground">{t("noResults")}</p>}
              {matches.map(row => <label key={row.id} className="flex cursor-pointer items-center gap-2 rounded-md p-2 text-sm hover:bg-muted">
                <input type="checkbox" checked={linked.has(row.id)}
                  onChange={event => setProjectWorkLink(project.id, key, row.id, event.target.checked)} />
                <span className="min-w-0 flex-1 break-words">{row.title}</span>
                <span className="text-xs text-muted-foreground">{t("status." + row.status)}</span>
              </label>)}
            </fieldset>;
          })}
        </div>
      </DialogContent>
    </Dialog>
  </div>;
}

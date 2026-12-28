export const GLOBAL_PROJECT = "global";

export type Project = {
  id: string;
  name: string;
  archived?: boolean;
  goalIds?: string[];
  /** Only standalone tasks. Goal tasks follow their parent. */
  taskIds?: string[];
  workspaceIds?: string[];
  showAllAcp?: boolean;
};

function resourceIds(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === "string" && !!id.trim()))]
    : [];
}
export type ProjectIndex = { active: string; projects: Project[]; collapsed: boolean; base: Project[]; syncError?: boolean };

const KEY = "autonomics.projects.v1";

function parseProjects(items: Project[]): Project[] {
  const ids = new Set([GLOBAL_PROJECT]);
  return items.filter((item: Project) => {
    if (typeof item?.id !== "string" || !item.id.trim() || ids.has(item.id) ||
        typeof item.name !== "string" || !item.name.trim()) return false;
    ids.add(item.id);
    return true;
  }).map((project: Project) => ({
    id: project.id,
    name: project.name.trim(),
    archived: project.archived === true,
    showAllAcp: project.showAllAcp === true,
    goalIds: resourceIds(project.goalIds),
    taskIds: resourceIds(project.taskIds),
    workspaceIds: resourceIds(project.workspaceIds),
  }));
}

export function readProjectIndex(): ProjectIndex {
  const fallback = { active: GLOBAL_PROJECT, projects: [], base: [], collapsed: false };
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (!Array.isArray(raw?.projects)) return fallback;
    const projects = parseProjects(raw.projects);
    // A v1 cache without a sync marker is a legacy import. Keep the original
    // baseline while edits are pending so reloads can retry only those edits.
    const base = Array.isArray(raw.pendingBase) ? parseProjects(raw.pendingBase)
      : raw.synced ? projects : [];
    const active = projects.some((item: Project) => item.id === raw.active && !item.archived)
      ? raw.active : GLOBAL_PROJECT;
    return { active, projects, base, collapsed: raw.collapsed === true };
  } catch {
    return fallback;
  }
}

export function saveProjectIndex(index: ProjectIndex) {
  try {
    localStorage.setItem(KEY, JSON.stringify({
      active: index.active, collapsed: index.collapsed, projects: index.projects,
      synced: true, pendingBase: index.base === index.projects ? undefined : index.base,
    }));
  } catch {
    // Storage may be unavailable in private browsing.
  }
}

// Replay only local changes over the latest gateway snapshot. In particular,
// linking one workspace must not undo another client's link or rename.
export function mergeProjects(base: Project[], local: Project[], remote: Project[]) {
  if (base === local) return remote;
  const previous = new Map(base.map(p => [p.id, p]));
  const merged = new Map(remote.map(p => [p.id, p]));
  const names = new Set(remote.map(p => p.name.toLowerCase()));
  for (const project of local) {
    const before = previous.get(project.id);
    const current = merged.get(project.id);
    // A repeated import (or retry after a lost response) cannot replace an
    // existing project with a stale browser copy.
    if (!before && current) continue;
    if (before && !current) continue;
    const next = { ...(current ?? project) };
    if (before) {
      if (before.archived !== project.archived) next.archived = project.archived;
      if (before.showAllAcp !== project.showAllAcp) next.showAllAcp = project.showAllAcp;
      for (const key of ["workspaceIds", "goalIds", "taskIds"] as const) {
        const old = new Set(before[key]);
        const links = new Set(next[key]);
        const wanted = new Set(project[key]);
        for (const id of old) if (!wanted.has(id)) links.delete(id);
        for (const id of wanted) if (!old.has(id)) links.add(id);
        next[key] = [...links];
      }
    }
    if (!before || before.name !== project.name) {
      if (current) names.delete(current.name.toLowerCase());
      next.name = project.name;
      for (let i = 2; names.has(next.name.toLowerCase()); i++) next.name = `${project.name} (${i})`;
      names.add(next.name.toLowerCase());
    }
    merged.set(next.id, next);
  }
  return [...merged.values()];
}

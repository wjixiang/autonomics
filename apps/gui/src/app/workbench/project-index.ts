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
    ? [...new Set(value.filter((id): id is string => typeof id === "string" && !!id))]
    : [];
}
export type ProjectIndex = { active: string; projects: Project[]; collapsed: boolean };

const KEY = "autonomics.projects.v1";

export function readProjectIndex(): ProjectIndex {
  const fallback = { active: GLOBAL_PROJECT, projects: [], collapsed: false };
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (!Array.isArray(raw?.projects)) return fallback;
    const ids = new Set([GLOBAL_PROJECT]);
    const projects = raw.projects.filter((item: Project) => {
      if (typeof item?.id !== "string" || !item.id || ids.has(item.id) ||
          typeof item.name !== "string" || !item.name.trim()) return false;
      ids.add(item.id);
      return true;
    }).map((project: Project) => ({
      id: project.id,
      name: project.name,
      archived: project.archived === true,
      showAllAcp: project.showAllAcp === true,
      goalIds: resourceIds(project.goalIds),
      taskIds: resourceIds(project.taskIds),
      workspaceIds: resourceIds(project.workspaceIds),
    }));
    const active = projects.some((item: Project) => item.id === raw.active && !item.archived)
      ? raw.active : GLOBAL_PROJECT;
    return { active, projects, collapsed: raw.collapsed === true };
  } catch {
    return fallback;
  }
}

export function saveProjectIndex(index: ProjectIndex) {
  try {
    localStorage.setItem(KEY, JSON.stringify(index));
  } catch {
    // Storage may be unavailable in private browsing.
  }
}

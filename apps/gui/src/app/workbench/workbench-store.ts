/** Project-local layouts share a registry of editor kinds. The global
 * workbench keeps its original storage key and editor IDs across upgrades. */
import { gatewayRequest, GatewayHttpError } from "@/gateway";
import { GLOBAL_PROJECT, mergeProjects, parseProjects, readProjectIndex, saveProjectIndex, type ProjectIndex } from "./project-index";
import { useSyncExternalStore } from "react";
import { newId } from "@/lib/utils";
import { editorKind } from "./editor-registry";
import { layoutGroups, removeLayoutGroup, resizeLayout, rightLayoutGroup, splitLayout, validLayout, type DropDirection, type EditorLayout } from "./editor-layout";

export type GroupId = string;
export type EditorId = string;

export type EditorRef = {
  id: EditorId;
  kind: string;
  /** Feature-defined editor input; `{ kind:key }` reuse patches it. */
  params: Record<string, unknown>;
  /** Feature-defined per-instance UI state (M2: wiki history stack). */
  state: unknown;
  pinned: boolean;
};

export type EditorGroup = { editors: EditorRef[]; activeId: EditorId | null };

export type WorkbenchState = {
  /** Bumped on every mutation so the snapshot identity always changes. */
  revision: number;
  groups: { active: GroupId; main: EditorGroup; secondary: EditorGroup | null; extra: Record<GroupId, EditorGroup> };
  editorLayout: EditorLayout;
  /** Last focused wiki editor, retained while its graph tab is active. */
  lastWikiEditorId: EditorId | null;
  /** Most recently focused document that can be attached to an agent. */
  lastContextEditorId: EditorId | null;
  /** Main-group share of the split layout, percent (25–75). */
  splitRatio: number;
};

const STORAGE_KEY = "autonomics.workbench.v2";

/** Pre-M2 wiki tab persistence; migrated into editor tabs, then removed. */
const WIKI_TABS_KEY = "wiki.tabs.v1";

function clampPercent(value: number, min: number, max: number, fallback: number) {
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

/** A wiki editor's per-instance state (history stack + cursor + mode). */
export type WikiEntryEditorState = {
  stack: Array<{ kind: "entry"; entryId: string; title: string }>;
  cursor: number;
  mode: "read" | "edit";
  title: string;
};

/** A browser editor's persisted title, last URL and browser profile. */
export type BrowserEditorState = {
  title?: string;
  url?: string;
  profileId?: string;
};

/** Stable editor id: `kind:key` with recursively sorted object keys, so the
 *  same logical editor opened with differently-ordered params reuses the tab. */
export function editorKey(params: Record<string, unknown>): string {
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
  };
  return canonical(params);
}

function defaultState(): WorkbenchState {
  return {
    revision: 0,
    groups: { active: "main", main: { editors: [], activeId: null }, secondary: null, extra: {} },
    editorLayout: { group: "main" },
    lastWikiEditorId: null,
    lastContextEditorId: null,
    splitRatio: 50,
  };
}

/** Migrates the pre-M2 wiki tab strip into editor tabs. Runs whenever the
 *  legacy key is still present; the key is removed afterwards. Locations
 *  on a tab's history stack that point at the (retired) home view are
 *  dropped, and a home-current tab activates the wiki browse view instead. */
function migrateWikiTabs(): {
  editors: EditorRef[];
  activeId: EditorId | null;
  browseActive: boolean;
} | null {
  try {
    const raw = localStorage.getItem(WIKI_TABS_KEY);
    if (!raw) return null;
    localStorage.removeItem(WIKI_TABS_KEY);
    const parsed = JSON.parse(raw) as {
      tabs?: Array<{
        id?: unknown;
        stack?: Array<{ kind?: unknown; entryId?: unknown; title?: unknown }>;
        cursor?: unknown;
        mode?: unknown;
      }>;
      activeId?: unknown;
    };
    if (!Array.isArray(parsed.tabs)) return null;
    const editors: EditorRef[] = [];
    let activeId: EditorId | null = null;
    let browseActive = false;
    for (const tab of parsed.tabs) {
      if (!Array.isArray(tab.stack) || tab.stack.length === 0) continue;
      const stack = tab.stack.filter(
        (loc): loc is { kind: "entry"; entryId: string; title: string } =>
          loc?.kind === "entry" && typeof loc.entryId === "string",
      );
      const cursorIndex = typeof tab.cursor === "number" ? tab.cursor : 0;
      if (!stack.length) {
        if (tab.id === parsed.activeId) browseActive = true;
        continue;
      }
      const cursor = Math.min(Math.max(0, cursorIndex), stack.length - 1);
      const current = stack[cursor];
      const id = `wiki-entry:${editorKey({ entryId: current.entryId })}`;
      const existing = editors.find((editor) => editor.id === id);
      if (!existing) {
        editors.push({
          id,
          kind: "wiki-entry",
          params: { entryId: current.entryId },
          state: { stack, cursor, mode: tab.mode === "edit" ? "edit" : "read", title: current.title ?? "" },
          pinned: false,
        });
      }
      if (tab.id === parsed.activeId) activeId = id;
    }
    if (!editors.length && !browseActive) return null;
    return { editors, activeId, browseActive };
  } catch {
    return null;
  }
}

function isEditorGroup(value: unknown): value is EditorGroup {
  return Boolean(value) && typeof value === "object"
    && Array.isArray((value as EditorGroup).editors)
    && (typeof (value as EditorGroup).activeId === "string" || (value as EditorGroup).activeId === null);
}

function reviveState(raw: unknown): WorkbenchState | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Partial<WorkbenchState> & { version?: number };
  if (source.version !== 2) return null;
  const base = defaultState();
  const state: WorkbenchState = {
    ...base,
    groups: {
      active: typeof source.groups?.active === "string" ? source.groups.active : "main",
      main: isEditorGroup(source.groups?.main) ? source.groups.main : base.groups.main,
      secondary: isEditorGroup(source.groups?.secondary) ? source.groups.secondary : null,
      extra: Object.fromEntries(Object.entries(source.groups?.extra ?? {}).filter(([id, group]) => id !== "main" && id !== "secondary" && isEditorGroup(group))),
    },
    editorLayout: { group: "main" },
    lastWikiEditorId: typeof source.lastWikiEditorId === "string" ? source.lastWikiEditorId : null,
    lastContextEditorId: typeof source.lastContextEditorId === "string" ? source.lastContextEditorId : null,
    splitRatio: clampPercent(source.splitRatio ?? NaN, 25, 75, 50),
  };
  for (const [, group] of allGroups(state.groups)) {
    const editors = group.editors.filter(editor => editor.kind !== "agent" && editor.kind !== "agents");
    if (editors.length === group.editors.length) continue;
    group.editors = editors;
    if (!group.editors.some(editor => editor.id === group.activeId)) {
      group.activeId = group.editors.at(-1)?.id ?? null;
    }
  }
  const ids = new Set(allGroups(state.groups).map(([id]) => id));
  state.editorLayout = validLayout(source.editorLayout, ids) ? source.editorLayout : [...ids].slice(1).reduce<EditorLayout>((layout, id) => ({ axis: "horizontal", ratio: state.splitRatio, first: layout, second: { group: id } }), { group: "main" });
  if (!getGroup(state.groups, state.groups.active)) state.groups.active = "main";
  return state;
}

function storageKey(projectId: string) {
  return projectId === GLOBAL_PROJECT ? STORAGE_KEY : `${STORAGE_KEY}.${projectId}`;
}

function loadState(projectId: string): WorkbenchState {
  let loaded: WorkbenchState | null = null;
  try {
    const stored = localStorage.getItem(storageKey(projectId));
    if (stored) {
      loaded = reviveState(JSON.parse(stored));
    }
  } catch {
    /* corrupt or unavailable storage: fall through to defaults */
  }
  let state = loaded ?? defaultState();
  // The legacy wiki tab strip folds in whenever it is still present —
  // covers upgrades from the panel era AND from the M1 transitional shell.
  const wiki = projectId === GLOBAL_PROJECT ? migrateWikiTabs() : null;
  if (wiki) {
    state = {
      ...state,
      groups: {
        ...state.groups,
        main: {
          editors: [...wiki.editors, ...state.groups.main.editors],
          activeId: wiki.activeId ?? state.groups.main.activeId,
        },
      },
    };
    if (wiki.activeId) state.groups.active = "main";
  }
  return state;
}

const listeners = new Set<() => void>();
let index = readProjectIndex();
let state = loadState(index.active);
// Lazily load visited projects. Their keep-alive editors retain in-memory drafts.
const parked = new Map<string, WorkbenchState>();

export function useProjectIndex() {
  return useSyncExternalStore(subscribeWorkbench, () => index);
}

export function activeProjectId() {
  return index.active;
}

export function useActiveProject() {
  const { active, projects } = useProjectIndex();
  return projects.find(project => project.id === active);
}

export function setProjectWorkLink(projectId: string, key: "goalIds" | "taskIds", id: string, linked: boolean) {
  const project = index.projects.find(item => item.id === projectId);
  const ids = project?.[key] ?? [];
  if (!project || ids.includes(id) === linked) return;
  const next = linked ? [...ids, id] : ids.filter(value => value !== id);
  updateIndex({
    ...index,
    projects: index.projects.map(item => item === project ? { ...item, [key]: next } : item),
  });
}

export function projectLayout(id: string) {
  return id === index.active ? state : parked.get(id);
}

export function loadedEditors() {
  return [state, ...parked.values()].flatMap(layout =>
    allGroups(layout.groups).flatMap(([, group]) => group.editors));
}

export function parkedWorkbenches() {
  return parked.values();
}

let syncing = false;
// Only reuse a revision obtained in this session. A reload always reads the
// gateway first, even when the browser has pending edits.
let baseRevision: number | undefined;

async function syncProjects() {
  if (syncing) return;
  syncing = true;
  let available: Set<string> | undefined;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const remote = baseRevision !== undefined && index.base !== index.projects
        ? { revision: baseRevision, projects: index.base }
        : await gatewayRequest("GET", "/projects", undefined, { signal: AbortSignal.timeout(15000) });
      if (!Array.isArray(remote?.projects) || !Number.isSafeInteger(remote.revision)) {
        throw new Error("Invalid project catalog");
      }
      baseRevision = remote.revision;
      const local = index.projects;
      const snapshot = parseProjects(remote.projects);
      let projects = mergeProjects(index.base, local, snapshot, available);
      if (projects !== snapshot && JSON.stringify(projects) !== JSON.stringify(snapshot)) {
        try {
          const deleteArchivedIds = snapshot.filter(p => p.archived && !projects.some(next => next.id === p.id)).map(p => p.id);
          const body = { revision: remote.revision, projects, deleteArchivedIds };
          const saved = await gatewayRequest("PUT", "/projects", body, {
            signal: AbortSignal.timeout(15000),
            // Small saves can finish even when the user immediately closes the tab.
            keepalive: new Blob([JSON.stringify(body)]).size < 64000,
          });
          baseRevision = saved.revision;
          projects = parseProjects(saved.projects);
        } catch (error) {
          baseRevision = undefined;
          if (error instanceof GatewayHttpError && error.status === 409) continue;
          // A legacy browser import or offline edit can reference a deleted
          // workspace. Reconcile against the gateway before retrying once.
          if (error instanceof GatewayHttpError && error.status === 400 && !available) {
            const workspaces: { id: string; archived?: boolean }[] = await gatewayRequest("GET", "/acp/workspaces");
            available = new Set(workspaces.filter(w => !w.archived).map(w => w.id));
            continue;
          }
          throw error;
        }
      }
      // More edits can arrive during PUT. Rebase them on the acknowledged save.
      const pending = index.projects !== local;
      const visible = pending ? mergeProjects(local, index.projects, projects) : projects;
      const active = visible.some(p => p.id === index.active && !p.archived) ? index.active : GLOBAL_PROJECT;
      if (pending || index.syncError || index.base !== local || JSON.stringify(visible) !== JSON.stringify(local)) {
        updateIndex({ ...index, active, projects: visible, base: projects, syncError: false }, true);
      }
      if (!pending) return;
    }
    throw new Error("Project catalog changed during save");
  } catch {
    if (!index.syncError) updateIndex({ ...index, syncError: true }, true);
  } finally {
    syncing = false;
  }
}

export function watchProjects() {
  const refresh = () => { if (!document.hidden) void syncProjects(); };
  refresh();
  const timer = window.setInterval(refresh, 10000);
  window.addEventListener("focus", refresh);
  window.addEventListener("online", refresh);
  document.addEventListener("visibilitychange", refresh);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", refresh);
    window.removeEventListener("online", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}

function updateIndex(next: ProjectIndex, fromGateway = false) {
  const changed = next.projects !== index.projects;
  const switching = next.active !== index.active;
  if (switching) {
    parked.set(index.active, state);
    const restored = parked.get(next.active) ?? loadState(next.active);
    parked.delete(next.active);
    state = { ...restored, revision: state.revision + 1 };
  }
  index = next;
  saveProjectIndex(index);
  if (changed && !fromGateway) void syncProjects();
  if (switching) pruneUnknownEditors();
  for (const listener of listeners) listener();
}

export function switchProject(id: string) {
  if (id === index.active) return;
  if (id !== GLOBAL_PROJECT && !index.projects.some(p => p.id === id && !p.archived)) return;
  updateIndex({ ...index, active: id });
}

/** Keep ordinary navigation global when browsing all workspaces. */
export function focusWorkspaceProject(workspaceId: string | null, fromActivity = false) {
  if (!fromActivity && index.active === GLOBAL_PROJECT) return;
  const owner = index.projects.find(project => !project.archived && project.workspaceId === workspaceId);
  switchProject(owner?.id ?? GLOBAL_PROJECT);
}

export function currentProject() {
  return index.projects.find(project => project.id === index.active);
}

export function cycleProject(direction: number) {
  const ids = [GLOBAL_PROJECT, ...index.projects.filter(p => !p.archived).map(p => p.id)];
  switchProject(ids[(ids.indexOf(index.active) + direction + ids.length) % ids.length]);
}

export function toggleProjectSidebar() {
  updateIndex({ ...index, collapsed: !index.collapsed });
}

export function saveProject(name: string, workspaceId: string, id?: string) {
  name = name.trim();
  if (!name || !workspaceId || index.projects.some(p => p.id !== id &&
    (p.name.toLowerCase() === name.toLowerCase() || p.workspaceId === workspaceId))) return false;
  if (id) {
    const current = index.projects.find(p => p.id === id);
    if (!current || (current.workspaceId && current.workspaceId !== workspaceId)) return false;
    const next = { ...current, name, workspaceId };
    delete next.pendingWorkspaceIds;
    updateIndex({ ...index, projects: index.projects.map(p => p.id === id ? next : p) });
  } else {
    const project = { id: newId(), name, workspaceId };
    updateIndex({ ...index, active: project.id, projects: [...index.projects, project] });
  }
  return true;
}

export function deleteArchivedProject(id: string) {
  if (!index.projects.some(p => p.id === id && p.archived)) return;
  updateIndex({ ...index, projects: index.projects.filter(p => p.id !== id) });
}

export function archiveProject(id: string, archived: boolean) {
  updateIndex({
    ...index,
    active: id === index.active && archived ? GLOBAL_PROJECT : index.active,
    projects: index.projects.map(p => p.id === id ? { ...p, archived } : p),
  });
}

function persist(projectId = index.active, layout = state) {
  try {
    localStorage.setItem(storageKey(projectId), JSON.stringify({
      version: 2,
      groups: layout.groups,
      editorLayout: layout.editorLayout,
      lastWikiEditorId: layout.lastWikiEditorId,
      lastContextEditorId: layout.lastContextEditorId,
      splitRatio: layout.splitRatio,
    }));
  } catch {
    /* storage unavailable — keep the in-memory layout */
  }
}

function commit(next: WorkbenchState) {
  const activeGroup = getGroup(next.groups, next.groups.active);
  const activeEditor = activeGroup?.editors.find(editor => editor.id === activeGroup.activeId);
  const editors = allGroups(next.groups).flatMap(([, group]) => group.editors);
  const lastWikiEditorId = activeEditor?.kind === "wiki-entry" ? activeEditor.id
    : editors.some(editor => editor.kind === "wiki-entry" && editor.id === next.lastWikiEditorId) ? next.lastWikiEditorId : null;
  const lastContextEditorId = activeEditor && editorKind(activeEditor.kind)?.agentContext ? activeEditor.id
    : editors.some(editor => editor.id === next.lastContextEditorId && editorKind(editor.kind)?.agentContext) ? next.lastContextEditorId : null;
  state = { ...next, lastWikiEditorId, lastContextEditorId, revision: next.revision + 1 };
  persist();
  for (const listener of listeners) listener();
}

export function subscribeWorkbench(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getWorkbenchState(): WorkbenchState {
  return state;
}

export function useWorkbenchState(): WorkbenchState {
  return useSyncExternalStore(subscribeWorkbench, getWorkbenchState);
}

/** Drop restored tabs whose editor kind is no longer registered. */
export function pruneUnknownEditors(): void {
  let groups = state.groups;
  let changed = false;
  for (const [groupId, group] of allGroups(groups)) {
    const editors = group.editors.filter(editor => Boolean(editorKind(editor.kind)));
    if (editors.length === group.editors.length) continue;
    changed = true;
    const activeId = editors.some(editor => editor.id === group.activeId) ? group.activeId : editors[0]?.id ?? null;
    groups = putGroup(groups, groupId, { editors, activeId });
  }
  if (changed) commit({ ...state, groups });
}

export function allGroups(groups: WorkbenchState["groups"]): Array<[GroupId, EditorGroup]> {
  return [["main", groups.main], ...(groups.secondary ? [["secondary", groups.secondary] as [string, EditorGroup]] : []), ...Object.entries(groups.extra ?? {})];
}
export function getGroup(groups: WorkbenchState["groups"], id: GroupId): EditorGroup | null {
  return id === "main" ? groups.main : id === "secondary" ? groups.secondary : groups.extra[id] ?? null;
}
function putGroup(groups: WorkbenchState["groups"], id: GroupId, group: EditorGroup | null): WorkbenchState["groups"] {
  if (id === "main") return { ...groups, main: group ?? { editors: [], activeId: null } };
  if (id === "secondary") return { ...groups, secondary: group };
  const extra = { ...groups.extra }; if (group) extra[id] = group; else delete extra[id];
  return { ...groups, extra };
}

// ---------------------------------------------------------------------------
// Editors
// ---------------------------------------------------------------------------

export type OpenEditorOptions = {
  kind: string;
  /** Create another view instead of focusing the existing resource tab. */
  forceNew?: boolean;
  params?: Record<string, unknown>;
  state?: unknown;
  /** Defaults to the active group. */
  group?: GroupId;
  /** Open to the right of the group containing this editor. */
  besideEditorId?: EditorId;
  /** Insert directly after this editor when it exists in the target group. */
  afterId?: EditorId;
  /** Defaults to true; false keeps the tab in the background. */
  activate?: boolean;
};

const EMPTY_PARAMS: Record<string, unknown> = {};

export function resourceEditorId(kind: string, params: Record<string, unknown>) {
  const scope = index.active === GLOBAL_PROJECT ? "" : `${index.active}:`;
  return `${kind}:${scope}${editorKey(params)}`;
}

export function openEditor(options: OpenEditorOptions): EditorId {
  const params = options.params ?? EMPTY_PARAMS;
  const id = options.forceNew ? `${options.kind}:view-${newId()}` : resourceEditorId(options.kind, params);
  const groupsInLayout = allGroups(state.groups);
  const existingGroup = groupsInLayout.find(([, group]) => group.editors.some(editor => editor.id === id));
  const source = options.besideEditorId
    ? groupsInLayout.find(([, group]) => group.editors.some(editor => editor.id === options.besideEditorId))
    : undefined;
  let { groups, editorLayout } = state;
  let groupId = existingGroup?.[0] ?? options.group ?? groups.active;
  if (source) {
    const adjacent = rightLayoutGroup(editorLayout, source[0]);
    groupId = adjacent ?? (groups.secondary ? `group-${newId()}` : "secondary");
    if (!adjacent) editorLayout = splitLayout(editorLayout, source[0], groupId, "right");
  } else if (!getGroup(groups, groupId)) {
    groupId = "main";
  }

  const group = getGroup(groups, groupId) ?? { editors: [], activeId: null };
  const previous = existingGroup?.[1].editors.find(editor => editor.id === id);
  const editor: EditorRef = previous
    ? { ...previous, params: { ...previous.params, ...params } }
    : { id, kind: options.kind, params, state: options.state ?? null, pinned: false };
  const editors = [...group.editors];
  const index = editors.findIndex(item => item.id === id);
  const afterIndex = options.afterId ? editors.findIndex(item => item.id === options.afterId) : -1;
  if (index >= 0) editors[index] = editor;
  else editors.splice(afterIndex < 0 ? editors.length : afterIndex + 1, 0, editor);

  groups = putGroup(groups, groupId, { editors, activeId: options.activate === false ? group.activeId : id });
  if (options.activate !== false) groups = { ...groups, active: groupId };
  if (existingGroup && existingGroup[0] !== groupId) {
    const [oldId, oldGroup] = existingGroup;
    const remaining = oldGroup.editors.filter(item => item.id !== id);
    groups = putGroup(groups, oldId, {
      editors: remaining,
      activeId: oldGroup.activeId === id ? remaining[0]?.id ?? null : oldGroup.activeId,
    });
    const result = removeEmptyGroup(groups, editorLayout, oldId);
    groups = result.groups;
    editorLayout = result.layout;
  }
  commit({ ...state, groups, editorLayout });
  return id;
}
export function activateEditor(groupId: GroupId, id: EditorId): void {
  const group = getGroup(state.groups, groupId);
  if (!group?.editors.some(editor => editor.id === id)) return;
  commit({ ...state, groups: { ...putGroup(state.groups, groupId, { ...group, activeId: id }), active: groupId } });
}
export function activateEditorById(id: EditorId): void {
  const found = allGroups(state.groups).find(([, group]) => group.editors.some(editor => editor.id === id));
  if (found) activateEditor(found[0], id);
}

/** Editor id helpers for the kind-keyed tabs the shell syncs. */

export function wikiEntryEditorId(entryId: string): EditorId {
  return resourceEditorId("wiki-entry", { entryId });
}

export function findEditor(id: EditorId): EditorRef | undefined {
  return allGroups(state.groups).flatMap(([, group]) => group.editors).find(editor => editor.id === id);
}


export function openConfigEditor(tab?: string): EditorId {
  const id = openEditor({ kind: "config" });
  if (tab) {
    const previous = findEditor(id)?.state as { tabNonce?: number } | null | undefined;
    patchEditorState(id, { tab, tabNonce: (previous?.tabNonce ?? 0) + 1 });
  }
  return id;
}

export function browserTabId(editor: Pick<EditorRef, "id" | "params">): string {
  return typeof editor.params.tabId === "string" && editor.params.tabId ? editor.params.tabId : editor.id;
}

export function findBrowserEditorByTabId(tabId: string): [GroupId, EditorRef] | null {
  for (const [groupId, group] of allGroups(state.groups)) {
    const found = group.editors.find(editor => editor.kind === "browser" && browserTabId(editor) === tabId);
    if (found) return [groupId, found];
  }
  return null;
}

export function openBrowserTab(options: {
  tabId?: string;
  url?: string;
  profileId?: string;
  activate?: boolean;
  sourceTabId?: string | null;
  group?: GroupId;
} = {}): EditorId {
  const tabId = options.tabId || newId();
  const existing = findBrowserEditorByTabId(tabId);
  if (existing) {
    if (options.activate !== false) activateEditor(existing[0], existing[1].id);
    return existing[1].id;
  }
  const source = options.sourceTabId ? findBrowserEditorByTabId(options.sourceTabId) : null;
  const profileId = options.profileId ?? (source?.[1].state as BrowserEditorState | null)?.profileId;
  return openEditor({
    kind: "browser",
    params: { tabId },
    state: options.url || profileId ? { url: options.url, profileId } : null,
    group: options.group ?? source?.[0],
    afterId: source?.[1].id,
    activate: options.activate ?? true,
  });
}

export function openOrFocusBrowserTab(): EditorId {
  const activeGroup = getGroup(state.groups, state.groups.active);
  const activeEditor = activeGroup?.editors.find(editor => editor.id === activeGroup.activeId);
  if (activeEditor?.kind === "browser") return activeEditor.id;
  const inActiveGroup = activeGroup?.editors.find(editor => editor.kind === "browser");
  if (inActiveGroup) {
    activateEditor(state.groups.active, inActiveGroup.id);
    return inActiveGroup.id;
  }
  for (const [groupId, group] of allGroups(state.groups)) {
    const existing = group.editors.find(editor => editor.kind === "browser");
    if (existing) {
      activateEditor(groupId, existing.id);
      return existing.id;
    }
  }
  return openBrowserTab();
}

export function syncBrowserEditorState(tabId: string, next: BrowserEditorState): void {
  const editor = loadedEditors().find(item => item.kind === "browser" && browserTabId(item) === tabId);
  if (!editor) return;
  const prev = editor.state as BrowserEditorState | null;
  const nextTitle = next.title?.trim() ?? "";
  const nextUrl = next.url ?? "";
  const urlChanged = Boolean(nextUrl && nextUrl !== prev?.url);
  const title = nextTitle || (urlChanged ? "" : prev?.title ?? "");
  const url = nextUrl || prev?.url || "";
  const profileId = next.profileId ?? prev?.profileId;
  if (title === (prev?.title ?? "") && url === (prev?.url ?? "") && profileId === prev?.profileId) return;
  patchEditorState(editor.id, { title, url, profileId });
}

export function openWikiEntryEditor(entryId: string, options: { title?: string; mode?: "read" | "edit"; forceNew?: boolean } = {}): EditorId {
  const matches = (editor: EditorRef) => {
    if (editor.kind !== "wiki-entry") return false;
    const wiki = editor.state as WikiEntryEditorState | null;
    return (wiki?.stack[wiki.cursor]?.entryId ?? String(editor.params.entryId ?? "")) === entryId;
  };
  const existing = getGroup(state.groups, state.groups.active)?.editors.find(matches)
    ?? allGroups(state.groups).flatMap(([, group]) => group.editors).find(matches);
  const id = existing?.id ?? wikiEntryEditorId(entryId);
  if (existing && !options.forceNew) {
    if (options.mode || options.title) {
      const state = (existing.state as WikiEntryEditorState | null) ?? { stack: [{ kind: "entry", entryId, title: options.title ?? "" }], cursor: 0, mode: "read", title: options.title ?? "" };
      patchEditorState(id, {
        ...state,
        mode: options.mode ?? state.mode,
        title: options.title ?? state.title,
      });
    }
    activateEditorById(id);
    return id;
  }
  const stack = [{ kind: "entry" as const, entryId, title: options.title ?? "" }];
  return openEditor({
    kind: "wiki-entry",
    params: { entryId },
    forceNew: options.forceNew || Boolean(findEditor(wikiEntryEditorId(entryId)) && !existing),
    state: { stack, cursor: 0, mode: options.mode ?? "read", title: options.title ?? "" },
    activate: true,
  });
}

export function setActiveGroup(groupId: GroupId): void {
  if (state.groups.active !== groupId && getGroup(state.groups, groupId)) commit({ ...state, groups: { ...state.groups, active: groupId } });
}
function removeEmptyGroup(groups: WorkbenchState["groups"], layout: EditorLayout, id: GroupId): { groups: WorkbenchState["groups"]; layout: EditorLayout } {
  if (allGroups(groups).length <= 1 || getGroup(groups, id)?.editors.length) return { groups, layout };
  // Keep the stable main group as an empty target; it is removed only by
  // promoting another group into it when no editor remains in main.
  if (id === "main") {
    const other = layoutGroups(layout).find(key => key !== "main");
    if (!other) return { groups, layout };
    const promoted = getGroup(groups, other)!;
    let next = putGroup(putGroup(groups, "main", promoted), other, null);
    if (next.active === other || next.active === "main") next = { ...next, active: "main" };
    const withoutMain = removeLayoutGroup(layout, "main")!;
    const rename = (node: EditorLayout): EditorLayout => "group" in node ? { group: node.group === other ? "main" : node.group } : { ...node, first: rename(node.first), second: rename(node.second) };
    return { groups: next, layout: rename(withoutMain) };
  }
  const nextLayout = removeLayoutGroup(layout, id) ?? { group: "main" };
  const next = putGroup(groups, id, null);
  return { groups: { ...next, active: next.active === id ? layoutGroups(nextLayout)[0] : next.active }, layout: nextLayout };
}
export function closeEditor(id: EditorId): boolean {
  const found = allGroups(state.groups).find(([, group]) => group.editors.some(editor => editor.id === id));
  if (!found) return false;
  const [groupId, group] = found, index = group.editors.findIndex(editor => editor.id === id);
  const editor = group.editors[index];
  const kind = editorKind(editor.kind);
  if (kind?.confirmLeave?.(editor)) return false;
  kind?.onClose?.(editor);
  const editors = group.editors.filter(editor => editor.id !== id);
  const updated = { editors, activeId: group.activeId === id ? editors[Math.min(index, editors.length - 1)]?.id ?? null : group.activeId };
  const result = removeEmptyGroup(putGroup(state.groups, groupId, updated), state.editorLayout, groupId);
  commit({ ...state, groups: result.groups, editorLayout: result.layout }); return true;
}
export function closeOthers(groupId: GroupId, id: EditorId): void {
  const group = getGroup(state.groups, groupId), kept = group?.editors.find(editor => editor.id === id);
  if (kept) for (const editor of group!.editors) {
    if (editor.id !== id) closeEditor(editor.id);
  }
}
function patchEditor(id: EditorId, update: (editor: EditorRef) => EditorRef): void {
  // Async loads and saves may finish after the user switched projects.
  for (const [projectId, layout] of [[index.active, state] as const, ...parked]) {
    const found = allGroups(layout.groups).find(([, group]) => group.editors.some(editor => editor.id === id));
    if (!found) continue;
    const [groupId, group] = found;
    const editors = group.editors.map(editor => editor.id === id ? update(editor) : editor);
    const next = { ...layout, groups: putGroup(layout.groups, groupId, { ...group, editors }) };
    if (projectId === index.active) commit(next);
    else {
      parked.set(projectId, next);
      persist(projectId, next);
      state = { ...state, revision: state.revision + 1 };
      for (const listener of listeners) listener();
    }
    return;
  }
}
export function setEditorPinned(id: EditorId, pinned: boolean): void { patchEditor(id, editor => ({ ...editor, pinned })); }
export function patchEditorParams(id: EditorId, patch: Record<string, unknown>): void { patchEditor(id, editor => ({ ...editor, params: { ...editor.params, ...patch } })); }
export function patchEditorState(id: EditorId, editorState: unknown): void { patchEditor(id, editor => ({ ...editor, state: editorState })); }
export function moveEditor(from: GroupId, id: EditorId, to: GroupId, index: number): void {
  const source = getGroup(state.groups, from), target = getGroup(state.groups, to);
  if (!source || !target) return;
  const sourceIndex = source.editors.findIndex(editor => editor.id === id);
  if (sourceIndex < 0) return;
  const editor = source.editors[sourceIndex], remaining = source.editors.filter(item => item.id !== id);
  const destination = from === to ? remaining : target.editors;
  const insertion = Math.max(0, Math.min(destination.length, index - (from === to && sourceIndex < index ? 1 : 0)));
  const editors = [...destination.slice(0, insertion), editor, ...destination.slice(insertion)];
  const sourceActive = source.activeId === id ? remaining[Math.min(sourceIndex, remaining.length - 1)]?.id ?? null : source.activeId;
  let groups = putGroup(state.groups, from, { editors: remaining, activeId: sourceActive });
  groups = { ...putGroup(groups, to, { editors, activeId: id }), active: to };
  const result = from !== to ? removeEmptyGroup(groups, state.editorLayout, from) : { groups, layout: state.editorLayout };
  commit({ ...state, groups: result.groups, editorLayout: result.layout });
}
export function splitEditorAt(from: GroupId, id: EditorId, target: GroupId, direction: DropDirection): void {
  const source = getGroup(state.groups, from), destination = getGroup(state.groups, target);
  if (!source || !destination) return;
  const index = source.editors.findIndex(editor => editor.id === id);
  if (index < 0 || (from === target && source.editors.length === 1)) return;
  const newGroupId = !state.groups.secondary ? "secondary" : `group-${newId()}`;
  const editor = source.editors[index], rest = source.editors.filter(item => item.id !== id);
  let groups = putGroup(state.groups, from, { editors: rest, activeId: source.activeId === id ? rest[Math.min(index, rest.length - 1)]?.id ?? null : source.activeId });
  groups = { ...putGroup(groups, newGroupId, { editors: [editor], activeId: id }), active: newGroupId };
  let layout = splitLayout(state.editorLayout, target, newGroupId, direction);
  if (from !== target) { const result = removeEmptyGroup(groups, layout, from); groups = result.groups; layout = result.layout; }
  commit({ ...state, groups, editorLayout: layout });
}
export function splitEditor(groupId: GroupId = state.groups.active): void {
  const group = getGroup(state.groups, groupId);
  const editor = group?.editors.find(item => item.id === group.activeId);
  if (editor && editorKind(editor.kind)?.supportsMultipleViews) {
    const newGroupId = !state.groups.secondary ? "secondary" : `group-${newId()}`;
    const copy: EditorRef = { ...editor, id: `${editor.kind}:view-${newId()}`, params: { ...editor.params }, state: structuredClone(editor.state), pinned: false };
    const groups = { ...putGroup(state.groups, newGroupId, { editors: [copy], activeId: copy.id }), active: newGroupId };
    commit({ ...state, groups, editorLayout: splitLayout(state.editorLayout, groupId, newGroupId, "right") });
    return;
  }
  if (group?.activeId) splitEditorAt(groupId, group.activeId, groupId, "right");
}
export function closeSplit(groupId: GroupId = state.groups.active): void {
  const ids = layoutGroups(state.editorLayout);
  if (ids.length < 2) return;
  const sourceId = ids.includes(groupId) ? groupId : ids.at(-1)!;
  const targetId = ids.find(id => id !== sourceId)!;
  const source = getGroup(state.groups, sourceId), target = getGroup(state.groups, targetId);
  if (!source || !target) return;
  const groups = { ...putGroup(putGroup(state.groups, sourceId, { editors: [], activeId: null }), targetId, { editors: [...target.editors, ...source.editors], activeId: target.activeId ?? source.activeId }), active: targetId };
  const result = removeEmptyGroup(groups, state.editorLayout, sourceId);
  commit({ ...state, groups: result.groups, editorLayout: result.layout });
}
export function setEditorLayoutRatio(path: string, ratio: number): void {
  if (!Number.isFinite(ratio) || ratio < 15 || ratio > 85) return;
  commit({ ...state, editorLayout: resizeLayout(state.editorLayout, path, ratio), splitRatio: path === "" ? ratio : state.splitRatio });
}
export function setEditorSplitRatio(percentMain: number): void { setEditorLayoutRatio("", percentMain); }

export function stepWikiHistory(editor: EditorRef, delta: -1 | 1) {
  const state = editor.state as WikiEntryEditorState | null;
  if (editor.kind !== "wiki-entry" || !state) return;
  const cursor = state.cursor + delta;
  if (!state.stack[cursor] || editorKind(editor.kind)?.confirmLeave?.(editor)) return;
  patchEditorState(editor.id, { ...state, cursor, mode: "read" });
}

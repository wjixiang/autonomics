import { useMemo, useSyncExternalStore } from "react";
import { gatewayRequest } from "@/gateway";
import type { Data, Item, Task } from "./model";

export type Snapshot = Pick<Data, "goals" | "tasks" | "inbox">;

function createFeed(projectId: string) {
  const scope = "?project_id=" + encodeURIComponent(projectId);
  let state: { snapshot?: Snapshot; loadError: string } = { loadError: "" };
  const listeners = new Set<() => void>();
  let loading: AbortController | undefined;
  let timer: number | undefined;

  async function refresh(force = false) {
    if (loading && !force) return;
    loading?.abort();
    const controller = new AbortController();
    loading = controller;
    try {
      const [goals, tasks, inbox] = await Promise.all(["/goals", "/tasks", "/inbox"].map(path =>
        gatewayRequest("GET", path + scope, undefined, { signal: controller.signal })));
      if (controller.signal.aborted) return;
      // The lists are separate reads. Never present a decision against a different attempt.
      const owned = (goals as Data["goals"]).filter(g => (g.original.project_id ?? "global") === projectId);
      const ids = new Set(owned.map(g => g.id));
      const children = (tasks as Task[]).filter(t => t.input.goal_id ? ids.has(t.input.goal_id) : projectId === "global");
      const current = new Map(children.map(task => [task.id, task]));
      const valid = inbox.filter((entry: Item) => {
        const task = current.get(entry.task_id);
        return task?.current.id === entry.run_id && task.version === entry.version;
      });
      state = { snapshot: { goals: owned, tasks: children, inbox: valid }, loadError: "" };
    } catch (cause) {
      if (controller.signal.aborted) return;
      state = { ...state, loadError: cause instanceof Error ? cause.message : String(cause) };
    } finally {
      if (loading === controller) loading = undefined;
    }
    for (const notify of listeners) notify();
  }

  function poll() {
    if (!document.hidden) void refresh();
  }

  // The sidebar and all visible task centers share one poller.
  function subscribe(notify: () => void) {
    listeners.add(notify);
    if (listeners.size === 1) {
      poll();
      timer = window.setInterval(poll, 5000);
      document.addEventListener("visibilitychange", poll);
    }
    return () => {
      listeners.delete(notify);
      if (listeners.size) return;
      loading?.abort();
      loading = undefined;
      state = { loadError: "" };
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }

  const read = () => state;
  return { subscribe, read, refresh };
}

const feeds = new Map<string, ReturnType<typeof createFeed>>();
const inactive = () => () => {};
export function useWorkSnapshot(projectId: string, active: boolean) {
  const feed = useMemo(() => {
    const existing = feeds.get(projectId);
    if (existing) return existing;
    const created = createFeed(projectId);
    feeds.set(projectId, created);
    return created;
  }, [projectId]);
  return { ...useSyncExternalStore(active ? feed.subscribe : inactive, feed.read), refresh: feed.refresh };
}

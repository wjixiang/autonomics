import { useSyncExternalStore } from "react";
import { gatewayRequest } from "@/gateway";
import type { Data, Item, Task } from "./model";

export type Snapshot = Pick<Data, "goals" | "tasks" | "inbox">;

let state: { snapshot?: Snapshot; loadError: string } = { loadError: "" };
const listeners = new Set<() => void>();
let loading: AbortController | undefined;
let timer: number | undefined;

export async function refreshWork(force = false) {
  if (loading && !force) return;
  loading?.abort();
  const controller = new AbortController();
  loading = controller;
  try {
    const [goals, tasks, inbox] = await Promise.all(["/goals", "/tasks", "/inbox"].map(path =>
      gatewayRequest("GET", path, undefined, { signal: controller.signal })));
    if (controller.signal.aborted) return;
    // The lists are separate reads. Never present a decision against a different attempt.
    const current = new Map((tasks as Task[]).map(task => [task.id, task]));
    const valid = inbox.filter((entry: Item) => {
      const task = current.get(entry.task_id);
      return task?.current.id === entry.run_id && task.version === entry.version;
    });
    state = { snapshot: { goals, tasks, inbox: valid }, loadError: "" };
  } catch (cause) {
    if (controller.signal.aborted) return;
    state = { ...state, loadError: cause instanceof Error ? cause.message : String(cause) };
  } finally {
    if (loading === controller) loading = undefined;
  }
  for (const notify of listeners) notify();
}

function poll() {
  if (!document.hidden) void refreshWork();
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
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", poll);
  };
}

const inactive = () => () => {};
const read = () => state;
export function useWorkSnapshot(active: boolean) {
  return useSyncExternalStore(active ? subscribe : inactive, read);
}

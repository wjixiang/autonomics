import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { gatewayRequest, GatewayHttpError } from "@/gateway";
import type { Data, Task } from "./model";

export type Snapshot = Pick<Data, "tasks">;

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
      const tasks: Task[] = await gatewayRequest("GET", "/tasks" + scope + "&include_archived=true", undefined, { signal: controller.signal });
      if (controller.signal.aborted) return;
      state = { snapshot: { tasks: tasks.filter(task => task.project_id === projectId) }, loadError: "" };
    } catch (cause) {
      if (controller.signal.aborted) return;
      state = { ...state, loadError: cause instanceof Error ? cause.message : String(cause) };
    } finally {
      if (loading === controller) loading = undefined;
    }
    for (const notify of listeners) notify();
  }

  // The ACP event precedes the outcome transaction. Coalesce adjacent end/start
  // events and retain polling as a fallback for slow writes and reconnects.
  let pending: number | undefined;
  function changed() {
    if (!listeners.size) return;
    window.clearTimeout(pending);
    pending = window.setTimeout(() => void refresh(true), 180);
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
      window.clearTimeout(pending);
      document.removeEventListener("visibilitychange", poll);
    };
  }

  const read = () => state;
  return { subscribe, read, refresh, changed };
}

const feeds = new Map<string, ReturnType<typeof createFeed>>();
export function notifyTaskTurn(projectId: string) {
  feeds.get(projectId)?.changed();
}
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

/** Refresh the shared project snapshot even when a write lost a version race. */
export function useTaskWriter(refresh: (force: boolean) => Promise<void>) {
  const { t } = useTranslation("work");
  const [writing, setWriting] = useState(false);
  const writingRef = useRef(false);
  async function write(method: string, path: string, body?: unknown) {
    if (writingRef.current) throw new Error(t("saving"));
    writingRef.current = true;
    setWriting(true);
    try {
      return await gatewayRequest(method, path, body);
    } catch (cause) {
      if (cause instanceof GatewayHttpError && cause.status === 409) {
        throw new Error(t("conflict") + " " + cause.message);
      }
      throw cause;
    } finally {
      await refresh(true);
      setWriting(false);
      writingRef.current = false;
    }
  }
  return { write, writing };
}

import { useState, useSyncExternalStore } from "react";
import { Globe } from "lucide-react";

const favicons = new Map<string, string>();
let version = 0;
const listeners = new Set<() => void>();

function emit() {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setBrowserTabFavicon(tabId: string, favicon: string | null | undefined): void {
  const next = favicon?.trim() ?? "";
  if (!next) {
    if (favicons.delete(tabId)) emit();
    return;
  }
  if (favicons.get(tabId) === next) return;
  favicons.set(tabId, next);
  emit();
}

export function clearBrowserTabFavicon(tabId: string): void {
  if (favicons.delete(tabId)) emit();
}

function useBrowserTabFavicon(tabId: string): string | undefined {
  useSyncExternalStore(subscribe, () => version, () => version);
  return favicons.get(tabId);
}

/** Reactive favicon for a `browser` workbench editor tab, with Globe fallback. */
export function BrowserTabIcon({ tabId }: { tabId: string }) {
  const favicon = useBrowserTabFavicon(tabId);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!favicon || failedSrc === favicon) {
    return <Globe className="size-3.5 shrink-0" aria-hidden />;
  }
  return (
    <img
      src={favicon}
      alt=""
      aria-hidden
      onError={() => setFailedSrc(favicon)}
      className="size-3.5 shrink-0 rounded-[2px] object-contain"
    />
  );
}

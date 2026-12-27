import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { gatewayRequest } from "@/gateway";
import { SearchDialog } from "./search-dialog";

const endpoint = "/bib/search/semantic/v2";
type Pin = { id: string; version: string };
type Slot = {
  id: string;
  selection: { profile: Pin; include_annotations: boolean; include_fulltext: boolean };
};
type Status = {
  revision: number;
  phase: string;
  enabled: boolean;
  authorized: boolean;
  using_legacy: boolean;
  active: Slot | null;
  target: Slot | null;
  rollback: Slot | null;
  rollback_origin: string | null;
  indexed_chunks: number;
  generation: string | null;
  last_error: string | null;
  progress: { processed_articles: number; target_articles: number | null } | null;
};
type Plan = {
  plan_id: string;
  revision: number;
  target: Slot;
  documents: number;
  estimated_chunks: number;
  vector_bytes: number;
  available_bytes: number;
  legacy_origin: string | null;
};

function Settings({ status, onClose, onChange }: {
  status: Status;
  onClose: () => void;
  onChange: () => void;
}) {
  const { t } = useTranslation("bibliography");
  const current = (status.target ?? status.active)?.selection;
  const [annotations, setAnnotations] = useState(current?.include_annotations ?? false);
  const [fulltext, setFulltext] = useState(current?.include_fulltext ?? false);
  const [keep, setKeep] = useState(false);
  const [plan, setPlan] = useState<Plan>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (action: string) => {
    setBusy(true);
    setError("");
    try {
      if (action === "plan") {
        const profiles = await gatewayRequest("GET", "/embedding/profiles");
        const preview = await gatewayRequest("POST", endpoint + "/plan", {
          profile: profiles.default_profile, include_annotations: annotations,
          include_fulltext: fulltext, keep_legacy: keep,
        });
        setPlan(preview);
        return;
      }
      if (action === "commit" && plan) {
        await gatewayRequest("PUT", endpoint, { plan_id: plan.plan_id }, { ifMatch: plan.revision });
      } else {
        const origin = action === "rollback" && !status.rollback ? status.rollback_origin : null;
        if (origin && !window.confirm(t("managed.confirmOrigin", { origin }))) return;
        if (action === "rollback" && status.rollback) {
          const scope = status.rollback.selection;
          const fields = [scope.include_annotations && t("managed.annotations"), scope.include_fulltext && t("managed.fulltext")].filter(Boolean);
          if (fields.length && !window.confirm(t("managed.confirmScope", { fields: fields.join(", ") }))) return;
        }
        if (action === "purge" && !window.confirm(t("managed.confirmPurge"))) return;
        await gatewayRequest("POST", endpoint + "/maintenance", {
          action, confirm_legacy_origin: origin,
        }, { ifMatch: status.revision });
      }
      onChange();
      onClose();
    } catch (e) {
      setError(String(e));
      setPlan(undefined);
    } finally { setBusy(false); }
  };
  const action = (key: string) => (
    <Button key={key} size="sm" variant="outline" disabled={busy} onClick={() => void run(key)}>
      {t(`managed.${key}`)}
    </Button>
  );
  return <SearchDialog title={t("managed.title")} onClose={onClose}>
    <div className="space-y-4 text-sm">
      <p>{t("managed.hint")}</p>
      <fieldset disabled={busy || !!plan} className="space-y-2">
        <label className="flex items-center gap-2"><input type="checkbox" checked={annotations} onChange={e => setAnnotations(e.target.checked)} />{t("managed.annotations")}</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={fulltext} onChange={e => setFulltext(e.target.checked)} />{t("managed.fulltext")}</label>
      </fieldset>
      {plan ? <div className="space-y-2 rounded-md bg-muted p-3">
        <p>{plan.target.selection.profile.id} · {plan.target.selection.profile.version.slice(0, 12)}</p>
        <p>{t("managed.estimate", { docs: plan.documents, chunks: plan.estimated_chunks, mb: (plan.vector_bytes / 1048576).toFixed(2), free: Math.floor(plan.available_bytes / 1048576).toLocaleString() })}</p>
        {plan.legacy_origin && <p>{t(keep ? "managed.retained" : "managed.stopped", { origin: plan.legacy_origin })}</p>}
        <div className="flex flex-wrap gap-2">
          {action("commit")}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPlan(undefined)}>{t("managed.edit")}</Button>
          {plan.legacy_origin && !status.revision && <Button size="sm" variant="outline" disabled={busy} onClick={() => { setKeep(!keep); setPlan(undefined); }}>{t(keep ? "managed.stop" : "managed.keep")}</Button>}
        </div>
      </div> : action("plan")}
      {status.authorized && status.enabled && !plan && <div className="flex flex-wrap gap-2 border-t pt-3">
        {action(status.phase === "paused" ? "resume" : "pause")}
        {status.phase === "failed" && action("retry")}
        {status.target ? action("cancel_build") : action("rebuild")}
        {(status.rollback || status.rollback_origin) && action("rollback")}
        {action("disable")}
      </div>}
      {status.revision > 0 && !status.enabled && !plan && <div className="flex gap-2">{action("resume")}{action("purge")}</div>}
      {error && <p role="alert" className="break-words text-destructive">{error}</p>}
    </div>
  </SearchDialog>;
}

export function ManagedSemantic({ children, onReady, onInvalidate, onKeyword }: {
  children: ReactNode; onReady: () => void; onInvalidate: () => void; onKeyword: () => void;
}) {
  const { t } = useTranslation("bibliography");
  const [status, setStatus] = useState<Status>();
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const previous = useRef<Status | undefined>(undefined);
  const callbacks = useRef({ onReady, onInvalidate });
  callbacks.current = { onReady, onInvalidate };
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function poll() {
      try {
        const next: Status = await gatewayRequest("GET", endpoint, undefined, { signal: controller.signal });
        if (controller.signal.aborted || typeof next?.revision !== "number") return;
        const old = previous.current;
        previous.current = next;
        setStatus(next);
        if (old && old.revision !== next.revision) callbacks.current.onInvalidate();
        if (old && next.phase === "ready" && (old.phase !== "ready" || old.generation !== next.generation)) callbacks.current.onReady();
      } catch {
        // Older gateways and the legacy search engine expose only v1.
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(poll, 2000);
      }
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [refresh]);
  if (!status) return children;
  return <>
    <section className="space-y-1 border-b p-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="xs" variant="secondary" onClick={() => setOpen(true)}>{t("managed.title")}</Button>
        <span role="status">{t(`managed.${status.phase}`)}</span>
        {!!status.revision && <Button size="xs" variant="ghost" onClick={onKeyword}>{t("semantic.useKeywordSearch")}</Button>}
      </div>
      {status.active && <p>{status.active.selection.profile.id} · {t("semantic.indexedChunks", { count: status.indexed_chunks.toLocaleString() })}</p>}
      {status.using_legacy && <p>{t("managed.retained", { origin: status.rollback_origin })}</p>}
      {status.progress?.target_articles && <progress className="w-full" value={status.progress.processed_articles} max={status.progress.target_articles} />}
      {status.last_error && <p role="alert" className="text-destructive">{status.last_error}</p>}
    </section>
    {open && <Settings status={status} onClose={() => setOpen(false)} onChange={() => setRefresh(n => n + 1)} />}
    {!status.revision && children}
  </>;
}

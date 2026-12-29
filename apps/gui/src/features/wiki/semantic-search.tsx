import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openConfigEditor } from "@/app/workbench/workbench-store";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { IndexProgress } from "@/features/embedding";
import { gatewayRequest } from "@/gateway";
import { getCells, getEntry } from "./wiki-api";
import { openWikiCell, openWikiEntry } from "./wiki-state";

const endpoint = "/wiki/search/semantic/v2";
type Selection = { include_md: boolean; include_notes: boolean; profile: { id: string; version: string } };
type Slot = { generation: string; selection: Selection };
export type WikiIndexStatus = {
  phase: string; enabled: boolean; authorized: boolean; revision: number;
  target?: Slot; active?: Slot; rollback?: Slot; pending_entries: number;
  indexed_chunks: number; total_entries: number; last_error?: string;
};
type Plan = { revision: number; plan_id: string; entries: number; estimated_chunks: number; vector_bytes: number; target: Slot };
export type WikiHit = {
  entry_id: string;
  lexical_rank?: number;
  semantic_rank?: number;
  evidence?: { cell_id: string | null; source_hash: string; snippet: string };
};
export async function hybridSearch(query: string, signal: AbortSignal): Promise<{
  hits: WikiHit[]; effective_mode: string; reason?: string;
}> {
  return gatewayRequest("POST", "/wiki/search/v2", {
    query, mode: "hybrid", fallback: "lexical", limit: 50,
  }, { signal });
}

export async function revealHit(hit: WikiHit, title: string, stale: string) {
  const e = hit.evidence;
  if (!e) return openWikiEntry(hit.entry_id, { title });
  const entry = await getEntry(hit.entry_id);
  const cell = e.cell_id && e.cell_id !== "@body"
    ? (await getCells(hit.entry_id)).cells.find(c => c.id === e.cell_id && !c.stored) : undefined;
  const source = !e.cell_id ? [entry.title, ...entry.alias].join("\n")
    : e.cell_id === "@body" ? entry.content : cell?.body;
  if (typeof source !== "string") throw new Error(stale);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  const hash = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
  if (hash !== e.source_hash) throw new Error(stale);
  if (cell) openWikiCell(cell.id, cell.title || entry.title);
  else openWikiEntry(entry.id, { title: entry.title });
}

export function WikiIndexSettings({ status, close }: { status: WikiIndexStatus; close: () => void }) {
  const { t } = useTranslation("wiki");
  const selection = (status.target ?? status.active)?.selection;
  const [md, setMd] = useState(selection?.include_md ?? true);
  const [notes, setNotes] = useState(selection?.include_notes ?? true);
  const [plan, setPlan] = useState<Plan>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(action: string) {
    setBusy(true);
    setError("");
    try {
      if (action === "plan") {
        const profiles = await gatewayRequest("GET", "/embedding/profiles");
        const preview = await gatewayRequest("POST", endpoint + "/plan", {
          profile: profiles.default_profile, include_md: md, include_notes: notes,
        });
        setPlan(preview);
        return;
      }
      if (plan && action === "commit") {
        await gatewayRequest("PUT", endpoint, { plan_id: plan.plan_id }, { ifMatch: plan.revision });
      } else {
        if (action === "purge" && !window.confirm(t("semantic.confirmPurge"))) return;
        if (action === "rollback" && status.rollback) {
          const previous = status.rollback.selection;
          const fields = ["Markdown", t("semantic.notes")].filter((_, i) => i ? previous.include_notes : previous.include_md);
          if (!window.confirm(t("semantic.confirmRollback", { fields: [t("semantic.titles"), ...fields].join(", ") }))) return;
        }
        await gatewayRequest("POST", endpoint + "/maintenance", { action }, { ifMatch: status.revision });
      }
      close();
    } catch (e) {
      setError(String(e));
      setPlan(undefined);
    } finally { setBusy(false); }
  }
  const action = (key: string) => <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(key)}>{t("semantic." + key)}</Button>;
  return <Dialog open onOpenChange={value => { if (!value) close(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t("semantic.settings")}</DialogTitle>
        <DialogDescription>{t("semantic.hint")}</DialogDescription>
      </DialogHeader>
      <fieldset className="space-y-2 text-sm" disabled={busy || !!plan}>
        <label className="flex items-center gap-2"><input type="checkbox" checked={md} onChange={e => setMd(e.target.checked)} />Markdown</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={notes} onChange={e => setNotes(e.target.checked)} />{t("semantic.notes")}</label>
      </fieldset>
      {plan ? <div className="space-y-2 rounded-md bg-muted p-3 text-sm">
        <p>{plan.target.selection.profile.id} · {plan.target.selection.profile.version.slice(0, 12)}</p>
        <p>{t("semantic.estimate", { count: plan.entries, chunks: plan.estimated_chunks, size: (plan.vector_bytes / 1048576).toFixed(2) })}</p>
        {action("commit")} <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPlan(undefined)}>{t("semantic.edit")}</Button>
      </div> : <div className="flex flex-wrap gap-2">
        {action("plan")}
        {status.authorized && (status.enabled ? <>
          {action(status.phase === "paused" ? "resume" : "pause")}
          {status.phase === "failed" && action("retry")}
          {action(status.target ? "cancel_build" : "rebuild")}
          {status.rollback && action("rollback")}
        </> : action("purge"))}
      </div>}
      {status.last_error && <p className="text-sm text-destructive">{status.last_error}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </DialogContent>
  </Dialog>;
}

export function WikiSemanticControls({ hybrid, change, refresh }: {
  hybrid: boolean; change: (enabled: boolean) => void; refresh: (key: string) => void;
}) {
  const { t } = useTranslation("wiki");
  const [status, setStatus] = useState<WikiIndexStatus>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function poll() {
      try {
        const s: WikiIndexStatus = await gatewayRequest("GET", endpoint, undefined, { signal: controller.signal });
        if (controller.signal.aborted || !s?.phase) return;
        setStatus(s);
        if (!s.enabled || !s.authorized) change(false);
        refresh([s.phase, s.revision, s.active?.generation].join("/"));
      } catch {
        if (!controller.signal.aborted) { setStatus(undefined); change(false); }
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(poll, 3000);
      }
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [change, refresh]);
  if (!status) return null;
  return <div className="mt-1 space-y-1 text-xs">
    <div className="flex flex-wrap items-center gap-1">
      <Button size="xs" variant="secondary" onClick={() => openConfigEditor("embedding")} title={t("system:indexStatus.open")}>{t("semantic.settings")}</Button>
      {status.enabled && status.authorized && <label className="flex items-center gap-1">
        <input type="checkbox" checked={hybrid} onChange={e => change(e.target.checked)} />{t("semantic.hybrid")}
      </label>}
    </div>
    <p role="status" className="text-muted-foreground">{t("semantic." + status.phase)}
      {status.enabled && " · " + t("semantic.progress", { chunks: status.indexed_chunks, pending: status.pending_entries })}</p>
    <IndexProgress status={status} />
  </div>;
}

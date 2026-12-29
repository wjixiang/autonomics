import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { gatewayRequest } from "@/gateway";

type Chunk = {
  cell_id: string | null;
  position: number;
  start: number;
  end: number;
  text: string | null;
  valid_vector: boolean;
};
type EntryIndex = {
  revision: number;
  phase: string;
  pending: boolean;
  last_error: string | null;
  slot: { selection: { profile: { id: string }; include_md: boolean; include_notes: boolean } } | null;
  chunks: Chunk[];
};

export function EntryIndexPanel({ entryId }: { entryId: string }) {
  const { t } = useTranslation("wiki");
  const path = "/wiki/search/semantic/v2/entries/" + encodeURIComponent(entryId);
  const [index, setIndex] = useState<EntryIndex>();
  const [epoch, setEpoch] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [queued, setQueued] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function load() {
      try {
        const data: EntryIndex = await gatewayRequest("GET", path, undefined, { signal });
        if (signal.aborted) return;
        setIndex(data);
        if (data.pending && ["indexing", "catching_up"].includes(data.phase)) {
          timer = window.setTimeout(load, 2000);
        }
      } catch (e) {
        if (!signal.aborted) setError(String(e));
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [path, epoch]);

  function refresh() {
    setError("");
    setIndex(undefined);
    setEpoch(n => n + 1);
  }

  async function reindex() {
    if (!index) return;
    setBusy(true);
    setQueued(false);
    try {
      await gatewayRequest("POST", path, undefined, { ifMatch: index.revision });
      setQueued(true);
      refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const selection = index?.slot?.selection;
  const chunks = index?.chunks ?? [];
  const valid = chunks.filter(c => c.valid_vector).length;
  const healthy = valid === chunks.length && chunks.every(c => c.text !== null);
  const blocked = !selection || index?.pending || busy || !!error || ["paused", "failed"].includes(index?.phase ?? "");
  const status = !index ? "loading" : index.pending ? "pending" : !chunks.length ? "empty" : !healthy ? "incomplete" : "indexed";

  return <div className="space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      <span role="status" className="font-medium">
        {index && !selection ? t("semantic." + index.phase) : !error && t("entryIndex." + status)}
      </span>
      {selection && <Button size="xs" variant="outline" disabled={blocked} onClick={() => void reindex()}>
        {t("entryIndex.reindex")}
      </Button>}
      <Button size="xs" variant="ghost" disabled={busy} onClick={() => { setQueued(false); refresh(); }}>
        {t("entryIndex.refresh")}
      </Button>
    </div>
    {error && <p role="alert" className="break-words text-destructive">{error}</p>}
    {index && !selection && <p className="text-muted-foreground">{t("entryIndex.setup")}</p>}
    {index && selection && <>
      <p className="break-words text-xs text-muted-foreground">
        {selection.profile.id} · {[t("semantic.titles"), selection.include_md && "Markdown", selection.include_notes && t("semantic.notes")].filter(Boolean).join(" / ")}
      </p>
      {["paused", "failed", "indexing"].includes(index.phase) &&
        <p>{t("entryIndex.library")} · {t("semantic." + index.phase)} {index.last_error}</p>}
      {queued && !error && !index.pending && healthy && chunks.length > 0 &&
        <p role="status">{t("entryIndex.done")}</p>}
      {!index.pending && chunks.length > 0 && <details>
        <summary className="cursor-pointer font-medium">{t("entryIndex.view", { total: chunks.length, valid })}</summary>
        <ol className="mt-2 max-h-96 space-y-2 overflow-y-auto">
          {chunks.map((chunk, i) => <li key={i} className="rounded-md border p-3">
            <div className="mb-1 flex flex-wrap gap-2 text-xs text-muted-foreground">
              <span>#{i + 1}</span>
              <span>{!chunk.cell_id ? t("semantic.titles") : chunk.cell_id === "@body" ? "Markdown" : t("entryIndex.cell", { number: chunk.position + 1 })}</span>
              <span>{t("entryIndex.bytes", { start: chunk.start, end: chunk.end })}</span>
              {!chunk.valid_vector && <span className="text-destructive">{t("entryIndex.invalid")}</span>}
            </div>
            <p className="whitespace-pre-wrap break-words">{chunk.text ?? t("semantic.stale")}</p>
          </li>)}
        </ol>
      </details>}
      <p className="text-xs text-muted-foreground">{t("entryIndex.hint")}</p>
    </>}
  </div>;
}

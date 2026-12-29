import { useEffect, useState } from "react";
import { BookOpen, Library, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { gatewayRequest } from "@/gateway";
import { Switch } from "@/components/ui/switch";
import { WikiIndexSettings, type WikiIndexStatus } from "@/features/wiki";
import { BibIndexSettings, type BibIndexStatus } from "@/features/bibliography";
import { SettingsCard, SettingsSection } from "./settings-layout";

type IndexStatus = WikiIndexStatus | BibIndexStatus;
type LibraryId = "wiki" | "bib";

function useIndexStatus(path: string, refresh: number) {
  const [data, setData] = useState<IndexStatus>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [epoch, setEpoch] = useState(0);

  useEffect(() => { setActionError(""); }, [refresh]);

  function reload() {
    setActionError("");
    setEpoch(n => n + 1);
  }

  async function toggle(enabled: boolean) {
    if (!data || busy) return;
    setBusy(true);
    setActionError("");
    try {
      const next = await gatewayRequest("POST", path + "/maintenance", {
        action: enabled ? "resume" : "disable",
      }, { ifMatch: data.revision });
      setData(next);
    } catch (cause) {
      setActionError(String(cause));
    } finally {
      setBusy(false);
      setEpoch(n => n + 1);
    }
  }

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function load() {
      try {
        const result: IndexStatus = await gatewayRequest("GET", path, undefined, { signal });
        if (signal.aborted) return;
        if (!result?.phase) throw new Error(path);
        setData(result);
        setError("");
        if (result.phase === "indexing" || result.phase === "catching_up") {
          timer = window.setTimeout(load, 3000);
        }
      } catch (cause) {
        if (!signal.aborted) {
          setData(undefined);
          setError(String(cause));
        }
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [path, refresh, epoch, busy]);
  return { data, error: error || actionError, busy, toggle, reload };
}

function LibraryStatus({ library, refresh }: { library: LibraryId; refresh: number }) {
  const wiki = library === "wiki";
  const { data, error, busy, toggle, reload } = useIndexStatus(`/${library}/search/semantic/v2`, refresh);
  const [open, setOpen] = useState(false);
  function close() {
    setOpen(false);
    reload();
  }
  const { t } = useTranslation("system");
  const Icon = wiki ? BookOpen : Library;
  const phase = data?.phase;
  const label = !phase ? t(error ? "indexStatus.unavailable" : "indexStatus.loading")
    : phase === "unbound" ? t("indexStatus.unbound")
    : t(wiki ? "wiki:semantic." + phase : "bibliography:managed." + phase, { defaultValue: phase });
  const stats: [string, number | string][] = [];
  const progress = data && "progress" in data ? data.progress : null;
  if (data && phase !== "unbound") {
    if ("total_entries" in data) {
      stats.push(["entries", data.total_entries], ["pending", data.pending_entries],
        [data.target ? "targetChunks" : "chunks", data.indexed_chunks]);
    } else {
      stats.push(["activeChunks", data.generation ? data.indexed_chunks : "—"]);
      if (progress && phase !== "ready") {
        stats.push(["processed", progress.processed_articles], ["target", progress.target_articles ?? "—"]);
      }
    }
  }
  return <div data-index-library={library} className="min-w-0 space-y-3 px-4 py-4 sm:px-5">
    <div className="flex flex-wrap items-center gap-2">
      <Icon className="size-4 text-muted-foreground" aria-hidden />
      <h3 className="text-sm font-medium">{t(wiki ? "indexStatus.wiki" : "indexStatus.bib")}</h3>
      <Badge role="status" variant="outline" className="ml-auto gap-1.5">
        <span aria-hidden className={`size-1.5 rounded-full ${error || phase === "failed" ? "bg-destructive"
          : phase === "ready" ? "bg-emerald-500" : phase === "indexing" || phase === "catching_up" ? "bg-blue-500"
          : "bg-muted-foreground"}`} />
        {label}
      </Badge>
    </div>
    {data && <div className="flex flex-wrap items-center justify-between gap-2">
      <label className="flex items-center gap-2 text-sm">
        <Switch checked={data.authorized && data.enabled} disabled={busy}
          aria-label={t(wiki ? "indexStatus.wikiSwitch" : "indexStatus.bibSwitch")}
          onCheckedChange={enabled => {
            if (!data.authorized || !data.revision) setOpen(true);
            else void toggle(enabled);
          }} />
        {t("indexStatus.enable")}
      </label>
      <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => setOpen(true)}>
        {t("indexStatus.configure")}
      </Button>
    </div>}
    {open && data && ("total_entries" in data
      ? <WikiIndexSettings status={data} close={close} />
      : <BibIndexSettings status={data} onClose={() => setOpen(false)} onChange={reload} />)}
    {stats.length > 0 && <dl className="flex flex-wrap gap-x-6 gap-y-2">
      {stats.map(([key, value]) => <div key={key}>
        <dt className="text-xs text-muted-foreground">{t("indexStatus." + key)}</dt>
        <dd className="mt-0.5 text-lg font-semibold tabular-nums">{value.toLocaleString()}</dd>
      </div>)}
    </dl>}
    {phase === "indexing" && !!progress?.target_articles &&
      <progress aria-label={t("indexStatus.processed")} className="block h-1.5 w-full accent-primary"
        value={progress.processed_articles} max={progress.target_articles} />}
    <div className="space-y-1 break-words text-xs leading-relaxed text-muted-foreground">
      {(phase === "unbound" || phase === "confirmation_required") && <p>{t("indexStatus.setup")}</p>}
      {phase === "disabled" && <p>{t("indexStatus.retained")}</p>}
      {data?.active && <p>{t("indexStatus.model")} · {data.active.selection.profile.id}</p>}
      {data?.target && <p>{t("indexStatus.targetModel")} · {data.target.selection.profile.id}</p>}
      {data && "using_legacy" in data && data.using_legacy && <p>{t("indexStatus.legacy")}</p>}
      {(error || data?.last_error) && <p role="alert" className="text-destructive">{error || data?.last_error}</p>}
    </div>
  </div>;
}

export function EmbeddingIndexStatus({ highlighted = false }: { highlighted?: boolean }) {
  const { t } = useTranslation("system");
  const [refresh, setRefresh] = useState(0);
  return <div data-setting-id="embedding-index" className="@container">
    <SettingsSection heading={t("indexStatus.title")}
      description={t("indexStatus.description")}
      action={<Button type="button" size="sm" variant="outline" onClick={() => setRefresh(n => n + 1)}>
        <RefreshCw className="size-3.5" aria-hidden />{t("indexStatus.refresh")}
      </Button>}>
      <SettingsCard divided={false} className={highlighted ? "ring-2 ring-primary/40" : undefined}>
        <div className="grid divide-y divide-border/60 @xl:grid-cols-2 @xl:divide-x @xl:divide-y-0">
          <LibraryStatus library="wiki" refresh={refresh} />
          <LibraryStatus library="bib" refresh={refresh} />
        </div>
      </SettingsCard>
    </SettingsSection>
  </div>;
}

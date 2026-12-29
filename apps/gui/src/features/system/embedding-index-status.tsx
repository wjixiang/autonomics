import { useEffect, useState } from "react";
import { BookOpen, Library, RefreshCw, Settings2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { gatewayRequest } from "@/gateway";
import { Switch } from "@/components/ui/switch";
import { IndexProgress } from "@/features/embedding";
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
    let polling = false;
    async function load() {
      try {
        const result: IndexStatus = await gatewayRequest("GET", path, undefined, { signal });
        if (signal.aborted) return;
        if (!result?.phase) throw new Error(path);
        setData(result);
        setError("");
        polling = result.phase === "indexing" || result.phase === "catching_up";
      } catch (cause) {
        if (signal.aborted) return;
        // Keep the last snapshot while an automatic refresh retries.
        if (!polling) setData(undefined);
        setError(String(cause));
      }
      if (polling) timer = window.setTimeout(load, 3000);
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
  const { t, i18n } = useTranslation("system");
  const Icon = wiki ? BookOpen : Library;
  const phase = data?.phase;
  const indexing = phase === "indexing" || phase === "catching_up";
  const label = error ? t("indexStatus.unavailable") : !phase ? t("indexStatus.loading")
    : phase === "unbound" ? t("indexStatus.unbound")
    : phase === "indexing" ? t("indexStatus.indexing")
    : t(wiki ? "wiki:semantic." + phase : "bibliography:managed." + phase, { defaultValue: phase });
  const stats: [string, number][] = [];
  if (data && phase !== "unbound") {
    if ("total_entries" in data) {
      if (!indexing) stats.push(["entries", data.total_entries]);
      if (data.pending_entries || indexing) stats.push(["pending", data.pending_entries]);
      stats.push([data.target ? "targetChunks" : "chunks", data.indexed_chunks]);
    } else {
      const progress = data.progress;
      if (indexing && progress) {
        if (progress.embedded_chunks != null) stats.push(["embeddedChunks", progress.embedded_chunks]);
        if (progress.cached_chunks != null) stats.push(["cachedChunks", progress.cached_chunks]);
      }
      if (data.generation) stats.push(["activeChunks", data.indexed_chunks]);
    }
  }
  const switchLabel = t(wiki ? "indexStatus.wikiSwitch" : "indexStatus.bibSwitch");
  return <div data-index-library={library} className="@container/library min-w-0 space-y-3 px-4 py-4 sm:px-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Icon className="size-4 text-muted-foreground" aria-hidden />
        <h3 className="text-sm font-medium">{t(wiki ? "indexStatus.wiki" : "indexStatus.bib")}</h3>
        <Badge role="status" variant="outline" className="gap-1.5">
          <span aria-hidden className={`size-1.5 rounded-full ${error || phase === "failed" ? "bg-destructive"
            : phase === "ready" ? "bg-emerald-500" : indexing ? "bg-primary" : "bg-muted-foreground"}`} />
          {label}
        </Badge>
      </div>
      {data && <div className="ml-auto flex items-center gap-4">
        <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => setOpen(true)}
          aria-label={t("indexStatus.configure")} title={t("indexStatus.configure")}
          className="px-1.5 @sm/library:px-2">
          <Settings2 className="size-3.5 @sm/library:hidden" aria-hidden />
          <span className="hidden @sm/library:inline">{t("indexStatus.configure")}</span>
        </Button>
        <label className="flex items-center gap-2 text-xs" title={switchLabel}>
          <span className="hidden @md/library:inline">{t("indexStatus.enable")}</span>
          <Switch checked={data.authorized && data.enabled} disabled={busy}
            aria-label={switchLabel}
            onCheckedChange={enabled => {
              if (!data.authorized || !data.revision) setOpen(true);
              else void toggle(enabled);
            }} />
        </label>
      </div>}
    </div>
    {open && data && ("total_entries" in data
      ? <WikiIndexSettings status={data} close={close} />
      : <BibIndexSettings status={data} onClose={() => setOpen(false)} onChange={reload} />)}
    {data && <IndexProgress status={data} />}
    {stats.length > 0 && <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs">
      {stats.map(([key, value]) => <div key={key} className="flex items-baseline gap-1.5">
        <dt className="text-muted-foreground">{t("indexStatus." + key)}</dt>
        <dd className="font-medium tabular-nums">{value.toLocaleString(i18n.resolvedLanguage)}</dd>
      </div>)}
    </dl>}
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
        <div className="grid divide-y divide-border/60 @2xl:grid-cols-2 @2xl:divide-x @2xl:divide-y-0">
          <LibraryStatus library="wiki" refresh={refresh} />
          <LibraryStatus library="bib" refresh={refresh} />
        </div>
      </SettingsCard>
    </SettingsSection>
  </div>;
}

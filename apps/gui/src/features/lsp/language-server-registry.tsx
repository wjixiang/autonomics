import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { gatewayRequest } from "@/gateway";
import type { InstallStatus } from "./language-server-control";

type Entry = {
  languages: string[];
  command: string;
  package: string | null;
  status: InstallStatus;
};

export function LanguageServerRegistry({ workspaceId }: { workspaceId: string }) {
  const { t } = useTranslation("acp");
  const base = `/acp/workspaces/${encodeURIComponent(workspaceId)}/lsp`;
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    setError("");
    void gatewayRequest("GET", `${base}/servers`, undefined, { signal: abort.signal })
      .then((data: Entry[]) => { if (!abort.signal.aborted) setEntries(data); })
      .catch((e: Error) => { if (!abort.signal.aborted) setError(e.message); });
    return () => abort.abort();
  }, [base, open, revision]);

  return (
    <details className="text-xs" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer py-2 font-medium">{t("workspace.lspRegistry")}</summary>
      <div className="flex items-center gap-2 text-muted-foreground">
        <p className="flex-1">{t("workspace.lspShared")}</p>
        <Button size="sm" variant="ghost" aria-label={t("workspace.lspRefresh")} onClick={() => setRevision((n) => n + 1)}>
          <RefreshCw />
        </Button>
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="max-h-96 divide-y overflow-auto">
        {entries.map((entry) => (
          <ServerRow key={entry.status.analysis.server} entry={entry} base={base} refresh={() => setRevision((n) => n + 1)} />
        ))}
      </div>
    </details>
  );
}

function ServerRow({ entry, base, refresh }: { entry: Entry; base: string; refresh: () => void }) {
  const { t } = useTranslation("acp");
  const { analysis, releases, previous, revision, selected } = entry.status;
  const { server, source } = analysis;
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { setVerified(false); }, [source, analysis.version, revision]);

  async function run(action: "check" | "install" | "restore") {
    setBusy(true);
    setError("");
    setVerified(false);
    try {
      if (action === "check") {
        await gatewayRequest("POST", `${base}/servers/${encodeURIComponent(server)}/check`);
        setVerified(true);
      } else {
        await gatewayRequest("POST", `${base}/server`, {
          server, revision, version: action === "install" ? releases[0] : undefined,
        });
        refresh();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 py-2">
      <div className="min-w-0 flex-auto break-words">
        <div className="font-medium">{server}</div>
        <p className="text-muted-foreground">{entry.languages.join(", ")} · {source
          ? t(`workspace.lspSource_${source}`) : t("workspace.lspNotInstalled")} {analysis.version}</p>
        {!source && !releases.length && <p className="text-muted-foreground">
          {t("workspace.lspExternal", { command: entry.command })} {entry.package}
        </p>}
      </div>
      {busy && <Loader2 className="size-4 animate-spin" />}
      {source && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run("check")}>
        {verified ? t("workspace.lspVerified") : t("workspace.lspCheck")}
      </Button>}
      {releases.length > 0 && releases[0] !== selected && (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void run("install")}>
          {t("workspace.lspInstallVersion")} {releases[0]}
        </Button>
      )}
      {previous && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run("restore")}>
        {t("workspace.lspRollback", { version: previous })}
      </Button>}
      {error && <p role="alert" className="w-full break-words text-destructive">{error}</p>}
    </div>
  );
}

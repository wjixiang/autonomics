import { useEffect, useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { gatewayRequest } from "@/gateway";

type ServerSource = "configured" | "managed" | "system";

export type InstallStatus = {
  analysis: { server: string; installed: boolean; source: ServerSource | null; version: string | null };
  revision: number;
  selected: string | null;
  previous: string | null;
  releases: string[];
};

export function LanguageServerControl({ workspaceId, path, visible, onChange }: {
  workspaceId: string;
  path: string;
  visible: boolean;
  onChange: () => void;
}) {
  const { t } = useTranslation("acp");
  const [status, setStatus] = useState<InstallStatus>();
  const [version, setVersion] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const url = `/acp/workspaces/${encodeURIComponent(workspaceId)}/lsp/server`;
  const statusUrl = `${url}?${new URLSearchParams({ path })}`;

  function update(next: InstallStatus) {
    setStatus(next);
    setVersion((current) => next.releases.includes(current) ? current : next.releases[0] ?? "");
  }

  useEffect(() => {
    if (!visible) return;
    const abort = new AbortController();
    void gatewayRequest("GET", statusUrl, undefined, { signal: abort.signal })
      .then((next: InstallStatus) => { if (!abort.signal.aborted) update(next); })
      .catch(() => { if (!abort.signal.aborted) setStatus(undefined); });
    return () => abort.abort();
  }, [statusUrl, visible]);

  async function change(status: InstallStatus, version?: string) {
    setWorking(true);
    setError("");
    try {
      update(await gatewayRequest("POST", url, { path, revision: status.revision, version }));
      onChange();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setError(message);
      if (!status.analysis.installed) toast.error(message);
      void gatewayRequest("GET", statusUrl).then(update).catch(() => undefined);
    } finally {
      setWorking(false);
    }
  }

  if (!status) return null;
  if (!status.analysis.installed && status.releases.length === 0) {
    return <span className="truncate text-xs text-muted-foreground">
      {status.analysis.server} · {t("workspace.lspNotInstalled")}
    </span>;
  }
  const { analysis } = status;
  const installLabel = t("workspace.lspInstall", { server: analysis.server });
  const installing = t("workspace.lspInstalling", { server: analysis.server });

  if (!analysis.installed) {
    return (
      <Button size="sm" variant="outline" disabled={working} title={error || status.releases[0]}
        onClick={() => void change(status, status.releases[0])}>
        {working ? <Loader2 className="animate-spin" /> : <Download />}
        {working ? installing : installLabel}
      </Button>
    );
  }

  return (
    <Popover>
      <PopoverTrigger render={<Button size="sm" variant="ghost" aria-label={t("workspace.lspManage", { server: analysis.server })} />}>
        {working && <Loader2 className="animate-spin" />}
        {working ? installing : analysis.server}
      </PopoverTrigger>
      <PopoverContent align="end">
        <PopoverTitle>{analysis.server}</PopoverTitle>
        <p className="text-xs text-muted-foreground">
          {analysis.source ? t(`workspace.lspSource_${analysis.source}`) : t("workspace.lspNotInstalled")}
          {analysis.version && ` · ${analysis.version}`}
        </p>
        {status.selected && status.selected !== analysis.version && (
          <p className="text-xs text-muted-foreground">{t("workspace.lspManagedVersion", { version: status.selected })}</p>
        )}
        {status.releases.length > 0 && (
          <label className="grid gap-1">
            <span>{t("workspace.lspVersion")}</span>
            <select className="rounded-md border bg-background px-2 py-1" value={version}
              onChange={(event) => setVersion(event.target.value)} disabled={working}>
              {status.releases.map((release) => <option key={release} value={release}>{release}</option>)}
            </select>
          </label>
        )}
        <div className="flex flex-wrap gap-2">
          {version && (
            <Button size="sm" disabled={working || version === status.selected} onClick={() => void change(status, version)}>
              {t("workspace.lspInstallVersion")}
            </Button>
          )}
          {status.previous && (
            <Button size="sm" variant="outline" disabled={working} onClick={() => void change(status)}>
              {t("workspace.lspRollback", { version: status.previous })}
            </Button>
          )}
        </div>
        {working && <p role="status">{installing}</p>}
        {error && <p className="break-words text-destructive" role="alert">{error}</p>}
      </PopoverContent>
    </Popover>
  );
}

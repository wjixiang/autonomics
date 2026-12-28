import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { gatewayRequest } from "@/gateway";

type Pin = { id: string; version: string };
type Status = {
  installed: boolean;
  install_allowed?: boolean;
  worker_available: boolean;
  download_configured: boolean;
  pid: number | null;
  last_error: string | null;
  job: { job_id: string; phase: string; bytes: number; total: number; error: string | null } | null;
};

export function ManagedEmbedding() {
  const { t } = useTranslation("system");
  const [pin, setPin] = useState<Pin>();
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = useCallback(async () => {
    try {
      setStatus(await gatewayRequest("GET", "/embedding/runtime"));
      setError("");
    } catch (e) { setError(String(e)); }
  }, []);
  useEffect(() => {
    void gatewayRequest("GET", "/embedding/catalog")
      .then((c) => setPin(c.builtin_default))
      .catch((e) => setError(String(e)));
    void refresh();
  }, [refresh]);
  const job = status?.job;
  const pending = job && !["ready", "failed", "cancelled"].includes(job.phase);
  useEffect(() => {
    if (!pending && !status?.pid) return;
    const timer = window.setInterval(refresh, pending ? 1200 : 5000);
    return () => window.clearInterval(timer);
  }, [pending, status?.pid, refresh]);
  const run = async (path: string, method = "POST") => {
    setBusy(true);
    try {
      const result = await gatewayRequest(method, "/embedding/" + path, pin);
      if (path.endsWith("/probe")) toast.success(t("config.nativeProbeOk", { ms: result.elapsed_ms }));
    } catch (e) { toast.error(String(e)); }
    finally { await refresh(); setBusy(false); }
  };
  const problem = error || job?.error || status?.last_error;
  return (
    <section className="space-y-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">Harrier OSS v1 0.6B</h3>
        <Badge variant="secondary">Q8_0 · CPU · 651 MB</Badge>
        {status && <Badge variant="outline">{t(status.pid ? "config.nativeRunning" : status.installed ? "config.nativeInstalled" : "config.nativeAbsent")}</Badge>}
      </div>
      <p className="text-xs text-muted-foreground">{t("config.nativeHint")}</p>
      {status && !status.worker_available && <p className="text-xs">{t("config.nativeNoWorker")}</p>}
      {status?.worker_available && status.install_allowed === false && <p className="text-xs">{t("config.nativePaused")}</p>}
      {status?.worker_available && status.install_allowed !== false && !status.installed && (
        <p className="text-xs text-muted-foreground">
          {t(status.download_configured ? "config.nativeDownload" : "config.nativeInbox")}
        </p>
      )}
      {pending && <div className="flex items-center gap-2 text-xs">
        <progress className="w-40" value={job.bytes} max={job.total} />
        {job.phase} · {Math.round(100 * job.bytes / job.total)}%
      </div>}
      {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
      <div className="flex flex-wrap gap-2">
        {pin && status && (pending ?
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => run(`jobs/${job.job_id}/cancel`)}>{t("config.nativeCancel")}</Button>
          : <>
            {!status.installed && <Button type="button" size="sm" disabled={busy || !status.worker_available || status.install_allowed === false} onClick={() => run("installations")}>{t("config.nativeInstall")}</Button>}
            {status.installed && <Button type="button" size="sm" disabled={busy || !status.worker_available} onClick={() => run(`profiles/${pin.id}/probe`)}>{t("config.nativeProbe")}</Button>}
            {status.pid && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => run("runtime/unload")}>{t("config.nativeUnload")}</Button>}
            {status.installed && !status.pid && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => {
              if (window.confirm(t("config.nativeConfirm"))) void run(`installations/${pin.id}`, "DELETE");
            }}>{t("config.nativeRemove")}</Button>}
          </>)}
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={refresh}>{t("config.nativeRefresh")}</Button>
      </div>
    </section>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Loader2,
  Play,
  PowerOff,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { gatewayRequest } from "@/gateway";
import { cn } from "@/lib/utils";
import { SettingsCard, SettingsCardFooter, SettingsRow } from "./settings-layout";

type Pin = { id: string; version: string };
type Probe = { ms: number; device?: string };
type Preset = {
  dimensions?: number;
  max_input_tokens?: number;
  model_bytes?: number;
  license?: string;
  quantization?: string;
};
type Job = {
  job_id: string;
  phase: string;
  bytes: number;
  total: number;
  error: string | null;
};
type Status = {
  device_preference?: "auto" | "cpu";
  gpu_worker_available?: boolean;
  active_device?: "gpu" | "cpu" | null;
  gpu_fallback?: string | null;
  installed: boolean;
  install_allowed?: boolean;
  platform?: string;
  worker_available: boolean;
  download_configured?: boolean;
  pid: number | null;
  batches?: number;
  failures?: number;
  last_error: string | null;
  job: Job | null;
};

const PENDING_PHASES = new Set([
  "queued",
  "copying",
  "downloading",
  "verifying",
  "testing",
  "publishing",
  "cancelling",
]);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 100) return `${mb.toFixed(0)} MB`;
  if (mb >= 10) return `${mb.toFixed(1)} MB`;
  return `${mb.toFixed(2)} MB`;
}

function phaseStepIndex(phase: string): number {
  switch (phase) {
    case "queued":
    case "copying":
    case "downloading":
      return 0;
    case "verifying":
      return 1;
    case "testing":
      return 2;
    case "publishing":
      return 3;
    case "ready":
      return 4;
    default:
      return -1;
  }
}

function extractErrorCode(raw: string): string | null {
  const known = [
    "worker_missing",
    "worker_unavailable",
    "installation_paused",
    "offline_package_missing",
    "file_missing",
    "download_failed",
    "download_interrupted",
    "download_changed",
    "invalid_mirror",
    "size_mismatch",
    "digest_mismatch",
    "verification_failed",
    "disk_full",
    "load_timeout",
    "probe_failed",
    "model_referenced",
    "model_busy",
    "remove_failed",
    "storage_unavailable",
    "write_failed",
    "read_failed",
  ];
  for (const code of known) {
    if (raw.includes(code)) return code;
  }
  return null;
}

export function ManagedEmbedding() {
  const { t } = useTranslation("system");
  const [pin, setPin] = useState<Pin>();
  const [preset, setPreset] = useState<Preset>();
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [lastProbe, setLastProbe] = useState<Probe | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(null);
  const [speedBps, setSpeedBps] = useState<number | null>(null);
  const lastSampleRef = useRef<{ jobId: string; bytes: number; at: number } | null>(null);

  const formatError = useCallback(
    (raw: string) => {
      const code = extractErrorCode(raw);
      if (!code) return raw;
      const key = `config.nativeErrors.${code}`;
      const translated = t(key, { defaultValue: "" });
      return translated ? `${translated} (${code})` : raw;
    },
    [t],
  );

  const refresh = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const next: Status = await gatewayRequest("GET", "/embedding/runtime");
      setStatus(next);
      setError("");
      const nextJob = next.job;
      if (
        nextJob &&
        (nextJob.phase === "downloading" || nextJob.phase === "copying") &&
        nextJob.bytes > 0
      ) {
        const now = Date.now();
        const prev = lastSampleRef.current;
        if (prev && prev.jobId === nextJob.job_id && nextJob.bytes > prev.bytes) {
          const dt = (now - prev.at) / 1000;
          if (dt >= 0.25) {
            setSpeedBps((nextJob.bytes - prev.bytes) / dt);
            lastSampleRef.current = { jobId: nextJob.job_id, bytes: nextJob.bytes, at: now };
          }
        } else if (!prev || prev.jobId !== nextJob.job_id) {
          lastSampleRef.current = { jobId: nextJob.job_id, bytes: nextJob.bytes, at: now };
          setSpeedBps(null);
        }
      } else {
        lastSampleRef.current = null;
        setSpeedBps(null);
      }
      if (!next.installed) {
        setConfirmRemove(false);
        setLastProbe(null);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      if (manual) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void gatewayRequest("GET", "/embedding/catalog")
      .then((c) => {
        setPin(c.builtin_default);
        if (Array.isArray(c.presets) && c.presets[0]) {
          setPreset(c.presets[0]);
        }
      })
      .catch((e) => setError(String(e)));
    void refresh();
  }, [refresh]);

  const job = status?.job ?? null;
  const pending = Boolean(job && PENDING_PHASES.has(job.phase));

  useEffect(() => {
    if (!pending && !status?.installed) return;
    const timer = window.setInterval(() => void refresh(), pending ? 600 : 5000);
    return () => window.clearInterval(timer);
  }, [pending, status?.installed, refresh]);

  const formatProbe = ({ ms, device }: Probe) => {
    const message = t("config.nativeProbeOk", { ms });
    return device === "cpu" || device === "gpu" ? `${device.toUpperCase()} · ${message}` : message;
  };

  const run = async (path: string, method = "POST", body: unknown = pin) => {
    setBusy(true);
    setError("");
    try {
      const result = await gatewayRequest(method, "/embedding/" + path, body);
      if (path === "runtime") {
        setStatus(result);
        setLastProbe(null);
      } else if (path === "installations") {
        setDismissedJobId(null);
        setConfirmRemove(false);
      } else if (path.endsWith("/probe")) {
        const probe = { ms: result.elapsed_ms, device: result.device };
        setLastProbe(probe);
        toast.success(formatProbe(probe));
      } else if (path === "runtime/unload") {
        toast.success(t("config.nativeUnloaded"));
      }
    } catch (e) {
      const msg = formatError(String(e));
      setError(msg);
      toast.error(msg);
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  const handleUninstall = async () => {
    if (!pin) return;
    setBusy(true);
    setError("");
    try {
      if (status?.pid) {
        await gatewayRequest("POST", "/embedding/runtime/unload", pin);
      }
      await gatewayRequest("DELETE", `/embedding/installations/${pin.id}`, pin);
      setConfirmRemove(false);
      setLastProbe(null);
      setDismissedJobId(null);
      toast.success(t("config.nativeRemoved"));
    } catch (e) {
      const msg = formatError(String(e));
      setError(msg);
      toast.error(msg);
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  const pct =
    job && job.total > 0 ? Math.min(100, Math.round((100 * job.bytes) / job.total)) : 0;
  const phaseLabel = job
    ? t(`config.nativePhases.${job.phase}`, { defaultValue: job.phase })
    : "";
  const activeStep = job ? phaseStepIndex(job.phase) : -1;
  const showJobPanel = Boolean(job && (pending || dismissedJobId !== job.job_id));
  const rawProblem = error || (!showJobPanel ? job?.error : null) || status?.last_error;
  const problem = rawProblem ? formatError(rawProblem) : null;
  const gpuWarning = (() => {
    if (status?.device_preference !== "auto" || !status.worker_available || status.active_device === "gpu") return null;
    if (status.gpu_worker_available === false) return t("indexStatus.noGpuWorker");
    if (status.gpu_fallback && status.gpu_fallback !== "gpu_worker_missing") {
      return t("indexStatus.fallback", { reason: status.gpu_fallback });
    }
    return null;
  })();

  const guidance = (() => {
    if (!status) return null;
    if (!status.worker_available) return t("config.nativeNoWorker");
    if (status.install_allowed === false) return t("config.nativePaused");
    if (!status.installed) {
      return t(status.download_configured ? "config.nativeDownload" : "config.nativeInbox");
    }
    return null;
  })();

  const steps = [
    t("config.nativeSteps.transfer"),
    t("config.nativeSteps.verify"),
    t("config.nativeSteps.test"),
    t("config.nativeSteps.publish"),
  ];

  return (
    <SettingsCard>
      <SettingsRow
        align="start"
        title="Harrier OSS v1 0.6B"
        badge={
          <>
            <Badge variant="secondary">
              {preset?.quantization ?? "Q8_0"} · 651 MB
            </Badge>
            {status && (
              <Badge
                variant={pending || status.pid ? "secondary" : "outline"}
                className="gap-1.5"
              >
                {pending ? (
                  <>
                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                    {phaseLabel}
                  </>
                ) : status.pid ? (
                  <>
                    <span
                      className="size-1.5 rounded-full bg-emerald-500"
                      aria-hidden="true"
                    />
                    {t("config.nativeRunning")}
                  </>
                ) : status.installed ? (
                  t("config.nativeInstalled")
                ) : (
                  t("config.nativeAbsent")
                )}
              </Badge>
            )}
          </>
        }
        description={
          <div className="space-y-1">
            <p>{t("config.nativeHint")}</p>
            {guidance && (
              <p
                className={cn(
                  !status?.worker_available && "text-amber-600 dark:text-amber-400",
                )}
              >
                {guidance}
              </p>
            )}
          </div>
        }
      >
        {pin && status && (
          <>
            {pending ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || job?.phase === "cancelling" || job?.phase === "publishing"}
                onClick={() => job && void run(`jobs/${job.job_id}/cancel`)}
              >
                <X className="size-3.5" />
                {t("config.nativeCancel")}
              </Button>
            ) : !status.installed ? (
              <Button
                type="button"
                size="sm"
                disabled={busy || !status.worker_available || status.install_allowed === false}
                onClick={() => void run("installations")}
              >
                <Download className="size-3.5" />
                {t("config.nativeInstall")}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy || !status.worker_available}
                onClick={() => void run(`profiles/${pin.id}/probe`)}
              >
                <Play className="size-3.5" />
                {t("config.nativeProbe")}
              </Button>
            )}
          </>
        )}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy || refreshing}
          onClick={() => void refresh(true)}
        >
          <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
          {t("config.nativeRefresh")}
        </Button>
      </SettingsRow>

      {status?.device_preference && (
        <SettingsRow
          id="embedding-device"
          title={t("indexStatus.device")}
          badge={status.active_device && <Badge variant="secondary">
            {t("indexStatus.activeDevice", { device: status.active_device.toUpperCase() })}
          </Badge>}
          description={gpuWarning ? (
            <span role="status" className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              {gpuWarning}
            </span>
          ) : t("indexStatus.deviceHint")}
        >
          <Select value={status.device_preference} disabled={busy || pending}
            onValueChange={value => {
              if (value && value !== status.device_preference) void run("runtime", "PUT", { device_preference: value });
            }}>
            <SelectTrigger className="w-full sm:w-48" aria-label={t("indexStatus.device")}>
              <SelectValue>{t(status.device_preference === "auto" ? "indexStatus.auto" : "indexStatus.cpu")}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t("indexStatus.auto")}</SelectItem>
              <SelectItem value="cpu">{t("indexStatus.cpu")}</SelectItem>
            </SelectContent>
          </Select>
        </SettingsRow>
      )}

      {showJobPanel && job && (
        <div className="space-y-3 bg-muted/20 px-4 py-3.5 sm:px-5" role="status" aria-live="polite">
          {pending ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-medium text-foreground">
                  {phaseLabel} · {pct}%
                </span>
                <span className="tabular-nums text-muted-foreground">
                  {formatBytes(job.bytes)} / {formatBytes(job.total)}
                  {speedBps && speedBps > 0 ? ` · ${formatBytes(speedBps)}/s` : ""}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={phaseLabel}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct}
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className={cn(
                    "h-full rounded-full bg-primary transition-all duration-300",
                    (job.phase === "verifying" ||
                      job.phase === "testing" ||
                      job.phase === "publishing") &&
                      "animate-pulse",
                  )}
                  style={{ width: `${Math.max(pct, job.phase === "queued" ? 4 : pct)}%` }}
                />
              </div>
              <div className="grid grid-cols-4 gap-1.5 pt-0.5 text-[11px]">
                {steps.map((label, idx) => {
                  const done = activeStep > idx;
                  const current = activeStep === idx;
                  return (
                    <div
                      key={label}
                      className={cn(
                        "flex items-center gap-1 truncate",
                        done
                          ? "text-emerald-600 dark:text-emerald-400"
                          : current
                            ? "font-medium text-foreground"
                            : "text-muted-foreground/70",
                      )}
                    >
                      {done ? (
                        <CheckCircle2 className="size-3 shrink-0" aria-hidden="true" />
                      ) : current ? (
                        <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
                      ) : (
                        <span
                          className="size-1.5 shrink-0 rounded-full bg-current opacity-50"
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">{label}</span>
                    </div>
                  );
                })}
              </div>
            </>
          ) : job.phase === "ready" ? (
            <div className="flex items-center justify-between gap-2 text-xs text-emerald-600 dark:text-emerald-400">
              <span className="flex items-center gap-1.5">
                <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                {t("config.nativeJobReady")}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-xs text-muted-foreground"
                onClick={() => setDismissedJobId(job.job_id)}
              >
                {t("config.nativeDismiss")}
              </Button>
            </div>
          ) : job.phase === "cancelled" ? (
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{t("config.nativeJobCancelled")}</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-xs"
                onClick={() => setDismissedJobId(job.job_id)}
              >
                {t("config.nativeDismiss")}
              </Button>
            </div>
          ) : (
            <div
              role="alert"
              className="flex items-start justify-between gap-2 text-xs text-destructive"
            >
              <span className="flex items-start gap-1.5">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {t("config.nativeJobFailed", {
                    reason: job.error ? formatError(job.error) : t("config.nativeUnknownError"),
                  })}
                </span>
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 shrink-0 px-2 text-xs text-muted-foreground"
                onClick={() => setDismissedJobId(job.job_id)}
              >
                {t("config.nativeDismiss")}
              </Button>
            </div>
          )}
        </div>
      )}

      {status && (
        <div className="grid grid-cols-2 gap-3 px-4 py-3 text-xs sm:grid-cols-4 sm:px-5">
          <div className="space-y-0.5">
            <div className="text-[11px] text-muted-foreground">{t("config.nativeInfoWorker")}</div>
            <div className="font-medium text-foreground">
              {status.worker_available
                ? t("config.nativeWorkerReady")
                : t("config.nativeWorkerMissing")}
            </div>
            {status.platform && (
              <div className="text-[11px] text-muted-foreground">{status.platform}</div>
            )}
          </div>

          <div className="space-y-0.5">
            <div className="text-[11px] text-muted-foreground">{t("config.nativeInfoSource")}</div>
            <div className="font-medium text-foreground">
              {status.download_configured
                ? t("config.nativeSourceHub")
                : t("config.nativeSourceInbox")}
            </div>
            <div className="text-[11px] text-muted-foreground">
              {status.installed ? t("config.nativeSourceVerified") : t("config.nativeSourceSha")}
            </div>
          </div>

          <div className="space-y-0.5">
            <div className="text-[11px] text-muted-foreground">
              {t("config.nativeInfoRuntime")}
            </div>
            <div className="font-medium text-foreground">
              {status.pid
                ? t("config.nativeRuntimePid", { pid: status.pid })
                : status.installed
                  ? t("config.nativeRuntimeIdle")
                  : t("config.nativeAbsent")}
            </div>
            <div className="text-[11px] tabular-nums text-muted-foreground">
              {t("config.nativeRuntimeStats", {
                batches: status.batches ?? 0,
                failures: status.failures ?? 0,
              })}
            </div>
          </div>

          <div className="space-y-0.5">
            <div className="text-[11px] text-muted-foreground">{t("config.nativeInfoSpecs")}</div>
            <div className="font-medium text-foreground">
              {t("config.nativeSpecsDim", {
                dim: preset?.dimensions ?? 1024,
                tokens: preset?.max_input_tokens ?? 512,
              })}
            </div>
            <div className="text-[11px] text-muted-foreground">
              {lastProbe
                ? formatProbe(lastProbe)
                : `${preset?.license ?? "MIT"} · cosine`}
            </div>
          </div>
        </div>
      )}

      {problem && (
        <div
          role="alert"
          className="flex items-start gap-2 bg-destructive/5 px-4 py-3 text-xs text-destructive sm:px-5"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{problem}</span>
        </div>
      )}

      {pin && status && !pending && (status.installed || status.pid) && (
        <SettingsCardFooter className="justify-between">
          {confirmRemove ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                {status.pid ? t("config.nativeConfirmRunning") : t("config.nativeConfirm")}
              </p>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmRemove(false)}
                >
                  {t("config.cancel")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => void handleUninstall()}
                >
                  {t("config.nativeConfirmRemove")}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <span className="text-xs text-muted-foreground">
                {status.pid ? t("config.nativeFooterRunning") : t("config.nativeFooterReady")}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {status.pid && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void run("runtime/unload")}
                  >
                    <PowerOff className="size-3.5" />
                    {t("config.nativeUnload")}
                  </Button>
                )}
                {status.installed && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="text-destructive hover:text-destructive"
                    disabled={busy}
                    onClick={() => setConfirmRemove(true)}
                  >
                    <Trash2 className="size-3.5" />
                    {t("config.nativeRemove")}
                  </Button>
                )}
              </div>
            </>
          )}
        </SettingsCardFooter>
      )}
    </SettingsCard>
  );
}

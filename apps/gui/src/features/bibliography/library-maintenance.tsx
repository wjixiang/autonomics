import { AttachmentCare } from "./attachment-care";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { gatewayRequest } from "@/gateway";
import { SearchDialog } from "./search-dialog";

type Snapshot = {
  id: string;
  created: string;
  articles: number;
  files: number;
  bytes: number;
  directory: string;
  manifest_sha256: string;
};

export function LibraryMaintenance({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation("bibliography");
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [unavailable, setUnavailable] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [verified, setVerified] = useState<Snapshot | null>(null);
  const [restored, setRestored] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState<"listing" | "creating" | "verifying" | "restoring" | null>("listing");
  const [schedule, setSchedule] = useState<{ hours: number | null; keep: number; error: string | null; last_success: string | null } | null>(null);
  const [hours, setHours] = useState(0);
  const [keep, setKeep] = useState(7);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [error, setError] = useState("");

  const load = async () => {
    const { snapshots, unavailable } = (await gatewayRequest("GET", "/bib/maintenance/snapshots")) as {
      snapshots: Snapshot[];
      unavailable: number;
    };
    setSnapshots(snapshots);
    setUnavailable(unavailable);
  };

  useEffect(() => {
    void load()
      .catch((failure) => setError(String(failure)))
      .finally(() => setBusy(null));
  }, []);

  const loadSchedule = async () => {
    setSavingSchedule(true);
    setError("");
    try {
      const result = await gatewayRequest("GET", "/bib/maintenance/snapshot-schedule");
      setSchedule(result);
      setHours(result.hours ?? 0);
      setKeep(result.keep);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setSavingSchedule(false);
    }
  };

  const saveSchedule = async () => {
    setSavingSchedule(true);
    setError("");
    try {
      setSchedule(await gatewayRequest("PUT", "/bib/maintenance/snapshot-schedule", { hours: hours || null, keep }));
    } catch (failure) {
      setError(String(failure));
    } finally {
      setSavingSchedule(false);
    }
  };

  const run = async (step: "creating" | "verifying" | "restoring") => {
    if (busy) return;
    setBusy(step);
    setError("");
    try {
      if (step === "creating") {
        const snapshot = (await gatewayRequest("POST", "/bib/maintenance/snapshots")) as Snapshot;
        setSnapshots((current) => [snapshot, ...current]);
        setSelected(snapshot.id);
        setVerified(null);
        setRestored(null);
      } else if (step === "verifying" && selected) {
        setVerified(null);
        setRestored(null);
        setVerified(await gatewayRequest("POST", `/bib/maintenance/snapshots/${selected}/verify`));
      } else if (step === "restoring" && verified?.id === selected) {
        const result = await gatewayRequest("POST", `/bib/maintenance/snapshots/${verified.id}/restore`, {
          manifest_sha256: verified.manifest_sha256,
        });
        setRestored(result);
        setVerified(null);
      }
    } catch (failure) {
      setError(String(failure));
      if (step === "restoring") setVerified(null);
    } finally {
      setBusy(null);
    }
  };

  return (
    <SearchDialog
      title={t("maintenance.title")}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <Button variant="outline" disabled={!!busy} onClick={onClose}>
          {t("maintenance.close")}
        </Button>
      }
    >
      <div className="space-y-4 text-sm">
        <AttachmentCare />
        <p>{t("maintenance.scope")}</p>
        <Button disabled={!!busy} onClick={() => void run("creating")}>
          {t("maintenance.create")}
        </Button>
        <Button variant="outline" disabled={!!busy || savingSchedule} onClick={() => void loadSchedule()}>
          {t("maintenance.schedule")}
        </Button>
        {schedule && (
          <div className="space-y-2 rounded border p-2">
            <label className="block">
              {t("maintenance.intervalHours")}
              <input className="ml-2 w-20 rounded border p-1" type="number" min={0} max={168} value={hours} onChange={(e) => setHours(Number(e.target.value))} />
            </label>
            <label className="block">
              {t("maintenance.keep")}
              <input className="ml-2 w-20 rounded border p-1" type="number" min={1} max={90} value={keep} onChange={(e) => setKeep(Number(e.target.value))} />
            </label>
            <Button size="sm" disabled={savingSchedule || hours < 0 || hours > 168 || keep < 1 || keep > 90}
              onClick={() => void saveSchedule()}>
              {t("maintenance.saveSchedule")}
            </Button>
            {schedule.last_success && <p>{t("maintenance.lastAutomatic", { time: new Date(schedule.last_success).toLocaleString() })}</p>}
            {schedule.error && <p role="alert">{schedule.error}</p>}
          </div>
        )}
        {busy && <p role="status">{t(`maintenance.${busy}`)}</p>}
        {error && (
          <p role="alert" className="break-words text-destructive">
            {error}
          </p>
        )}
        {unavailable > 0 && <p>{t("maintenance.unavailable", { count: unavailable })}</p>}
        {snapshots.length ? (
          <fieldset className="space-y-2" disabled={!!busy}>
            <legend className="font-medium">{t("maintenance.choose")}</legend>
            {snapshots.map((snapshot) => (
              <label key={snapshot.id} className="flex gap-2 rounded-md border p-2">
                <input
                  type="radio"
                  name="bibliography-snapshot"
                  checked={selected === snapshot.id}
                  onChange={() => {
                    setSelected(snapshot.id);
                    setVerified(null);
                    setRestored(null);
                  }}
                />
                <span className="min-w-0">
                  <span className="block">{new Date(snapshot.created).toLocaleString()}</span>
                  <span className="block">
                    {t("maintenance.counts", { ...snapshot, mib: (snapshot.bytes / 1048576).toFixed(1) })}
                  </span>
                  <code className="break-all">{snapshot.directory}</code>
                </span>
              </label>
            ))}
          </fieldset>
        ) : (
          !busy && <p>{t("maintenance.empty")}</p>
        )}
        {selected && !verified && !restored && (
          <Button variant="outline" disabled={!!busy} onClick={() => void run("verifying")}>
            {t("maintenance.verify")}
          </Button>
        )}
        {verified && (
          <section className="space-y-2 rounded-md border p-3">
            <p role="status">{t("maintenance.verified")}</p>
            <p>{t("maintenance.restoreScope")}</p>
            <Button disabled={!!busy} onClick={() => void run("restoring")}>
              {t("maintenance.restore")}
            </Button>
          </section>
        )}
        {restored && (
          <section role="status" className="space-y-2 rounded-md border p-3">
            <p>{t("maintenance.restored")}</p>
            <code className="block break-all">{restored.directory}</code>
            <p>{t("maintenance.openCopy")}</p>
          </section>
        )}
      </div>
    </SearchDialog>
  );
}

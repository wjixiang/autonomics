import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

export type BrowserProfile = { id: string; name: string };
export type BrowserDownload = {
  id: string;
  filename: string;
  profileId: string;
  state: "progressing" | "interrupted" | "completed" | "cancelled" | "failed";
  received: number;
  total: number;
};

const buttonClass = "shrink-0 rounded border px-2 py-1 hover:bg-accent disabled:opacity-40";

export function BrowserProfiles({ profileId, onSwitch }: { profileId: string; onSwitch: (id: string) => void }) {
  const { t } = useTranslation("context");
  const bridge = window.autonomicsBrowser;
  const [profiles, setProfiles] = useState<BrowserProfile[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void bridge?.profiles("list").then(entries => {
      if (active) setProfiles(entries);
    }, (cause: Error) => {
      if (active) setError(cause.message);
    });
    return () => { active = false; };
  }, [bridge]);

  async function manage(action: "create" | "clear", value: string) {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      setProfiles(await bridge.profiles(action, value));
      if (action === "create") setName("");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label={t("browser.profiles")} className="space-y-2 border-b px-2 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="shrink-0">{t("browser.currentProfile")}</span>
        <select aria-label={t("browser.currentProfile")}
          value={profileId} disabled={busy || !profiles.length}
          onChange={event => onSwitch(event.target.value)}
          className="min-w-0 rounded border bg-background px-2 py-1">
          {profiles.map(profile => (
            <option key={profile.id} value={profile.id}>{profile.name || t("browser.temporaryProfile")}</option>
          ))}
        </select>
        <button type="button" disabled={busy || !profiles.length}
          onClick={() => void manage("clear", profileId)} className={buttonClass}>{t("browser.clearProfileData")}</button>
      </div>
      <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
        event.preventDefault();
        if (!busy && name.trim()) void manage("create", name);
      }}>
        <input aria-label={t("browser.profileName")} placeholder={t("browser.profileName")}
          value={name} maxLength={48} onChange={event => setName(event.target.value)}
          className="min-w-0 rounded border bg-muted px-2 py-1" />
        <button type="submit" disabled={busy || !name.trim()} className={buttonClass}>{t("browser.createProfile")}</button>
      </form>
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </section>
  );
}

export function BrowserDownloads({ entries }: { entries: BrowserDownload[] }) {
  const { t } = useTranslation("context");
  const [error, setError] = useState("");
  function manage(action: "cancel" | "dismiss" | "reveal", id: string) {
    setError("");
    void window.autonomicsBrowser?.downloads(action, id).catch((cause: Error) => setError(cause.message));
  }

  return (
    <section aria-label={t("browser.downloads")} className="max-h-40 overflow-auto border-b px-2 py-2 text-xs">
      {!entries.length && <p className="text-muted-foreground">{t("browser.noDownloads")}</p>}
      <ul className="space-y-2">
        {entries.map(entry => {
          const active = entry.state === "progressing" || entry.state === "interrupted";
          return (
            <li key={entry.id} className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate" title={entry.filename}>{entry.filename}</span>
              <span>{t(`browser.downloadState.${entry.state}`)}</span>
              {entry.state === "progressing" && (
                <progress aria-label={entry.filename} value={entry.total > 0 ? entry.received : undefined}
                  max={entry.total > 0 ? entry.total : undefined} className="w-16" />
              )}
              {active ? (
                <button type="button" onClick={() => manage("cancel", entry.id)} className={buttonClass}>{t("browser.cancelDownload")}</button>
              ) : (
                <>
                  {entry.state === "completed" && <button type="button" onClick={() => manage("reveal", entry.id)}
                    className={buttonClass}>{t("browser.revealDownload")}</button>}
                  <button type="button" onClick={() => manage("dismiss", entry.id)} className={buttonClass}>{t("browser.dismissDownload")}</button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
    </section>
  );
}

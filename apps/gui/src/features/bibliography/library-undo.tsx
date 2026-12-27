import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { GatewayHttpError, gatewayRequest } from "@/gateway";

type Operation = {
  id: string;
  label: string;
  created_at: string;
  article_ids: string[];
};
type Preview = { operation: Operation; revision: string; citation_keys: string[] };

export function LibraryUndo({
  kind,
  onUndone,
  disabled,
}: {
  kind: "import_batch" | "merge";
  onUndone: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("bibliography");
  const [entries, setEntries] = useState<Operation[] | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [finished, setFinished] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const [copy, setCopy] = useState<string | null>(null);
  const path = `/bib/undo/${kind}`;
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  const list = () =>
    run(async () => {
      setPreview(null);
      setFinished(false);
      setConflict(null);
      setCopy(null);
      const result = await gatewayRequest("GET", path);
      setEntries(result.operations);
    });
  const inspect = (id: string) =>
    run(async () => {
      setPreview(null);
      setFinished(false);
      setConflict(null);
      setCopy(null);
      try {
        setPreview(await gatewayRequest("GET", `${path}/${encodeURIComponent(id)}`));
      } catch (failure) {
        if (kind === "merge" && failure instanceof GatewayHttpError && failure.status === 409) setConflict(id);
        throw failure;
      }
    });
  const undo = () => {
    if (!preview) return;
    void run(async () => {
      try {
        await gatewayRequest("POST", `${path}/${encodeURIComponent(preview.operation.id)}`, {
          revision: preview.revision,
        });
      } catch (failure) {
        if (kind === "merge" && failure instanceof GatewayHttpError && failure.status === 409) {
          setConflict(preview.operation.id);
          setPreview(null);
        }
        throw failure;
      }
      setEntries((current) => current?.filter((entry) => entry.id !== preview.operation.id) ?? null);
      setPreview(null);
      setFinished(true);
      onUndone();
    });
  };

  const recoverCopy = () => {
    if (!conflict || !window.confirm(t("undo.recoverConfirm"))) return;
    void run(async () => {
      const result = await gatewayRequest("POST", `${path}/${encodeURIComponent(conflict)}/recover-copy`);
      setCopy(result.directory);
      setConflict(null);
    });
  };

  return (
    <section className="space-y-2">
      <Button variant="outline" size="sm" disabled={busy || disabled} onClick={() => void list()}>
        {t(kind === "merge" ? "undo.mergeHistory" : "undo.importHistory")}
      </Button>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {conflict && (
        <Button variant="outline" size="sm" disabled={busy || disabled} onClick={recoverCopy}>
          {t("undo.recoverCopy")}
        </Button>
      )}
      {copy && <p role="status" className="break-all">{t("undo.copyCreated", { directory: copy })}</p>}
      {finished && <p role="status">{t("undo.finished")}</p>}
      {entries && entries.length === 0 && <p>{t("undo.empty")}</p>}
      {entries?.map((entry) => (
        <div key={entry.id} className="flex items-center justify-between gap-2 rounded border p-2">
          <span className="min-w-0 break-words text-xs">
            {entry.label} · {new Date(entry.created_at).toLocaleString()} ·{" "}
            {t("undo.count", { count: entry.article_ids.length })}
          </span>
          <Button variant="outline" size="sm" disabled={busy || disabled} onClick={() => void inspect(entry.id)}>
            {t("undo.preview")}
          </Button>
        </div>
      ))}
      {preview && (
        <div className="space-y-2 rounded border p-2">
          <p className="text-xs">{t(kind === "merge" ? "undo.mergeDescription" : "undo.importDescription")}</p>
          <ul className="max-h-32 overflow-auto break-all text-xs">
            {preview.operation.article_ids.map((id) => (
              <li key={id}>{id}</li>
            ))}
          </ul>
          <Button size="sm" disabled={busy || disabled} onClick={undo}>
            {t("undo.confirm")}
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setPreview(null)}>
            {t("undo.cancel")}
          </Button>
        </div>
      )}
    </section>
  );
}

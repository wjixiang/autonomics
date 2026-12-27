import { exportZoteroLibrary } from "./zotero-export";
import { scanZoteroFile, streamBatches, sourceDigest } from "./zotero-stream";
import { useRef, useState } from "react";
import { FolderInput } from "lucide-react";
import DOMPurify from "dompurify";
import { useTranslation } from "react-i18next";
import {
  fetchBibFulltextRaw,
  saveBinaryFile,
  gatewayRequest,
  saveTextFile,
  uploadBibAttachment,
  webApiPath,
} from "@/gateway";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { uploadMigrationChunks } from "./zotero-chunk-upload";
import { LibraryUndo } from "./library-undo";
import { SearchDialog } from "./search-dialog";
import {
  matchBundleFile,
  repairZoteroParent,
  zoteroMetadataWarnings,
  type ZoteroBundle,
} from "./zotero-bundle-model";
import { migrationCsv, migrateZoteroBundle, type BundleReport } from "./zotero-bundle-runner";

function zoteroReferenceKey(uri: string) {
  return /^(?:zotero:\/\/select\/(?:library|groups\/\d+)|https?:\/\/(?:www\.)?zotero\.org\/(?:users|groups)\/[^/]+)\/items\/([A-Za-z0-9_-]+)\/?$/.exec(
    uri,
  )?.[1];
}

function prepareNote(html: string) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const links = new Map<string, string>();
  for (const link of template.content.querySelectorAll("a[href]")) {
    const key = zoteroReferenceKey(link.getAttribute("href") ?? "");
    if (key) links.set(key, link.textContent?.trim() || key);
  }
  for (const citation of template.content.querySelectorAll("[data-citation]")) {
    try {
      const payload = JSON.parse(decodeURIComponent(citation.getAttribute("data-citation") ?? ""));
      for (const item of payload.citationItems ?? []) {
        for (const uri of item.uris ?? []) {
          const key = typeof uri === "string" ? zoteroReferenceKey(uri) : undefined;
          if (key) links.set(key, citation.textContent?.trim() || key);
        }
      }
    } catch {
      // Keep the visible citation text when its source payload is unfamiliar.
    }
  }
  return {
    html: DOMPurify.sanitize(html, {
      ALLOWED_TAGS: [
        "p",
        "br",
        "div",
        "span",
        "em",
        "i",
        "strong",
        "b",
        "u",
        "s",
        "code",
        "pre",
        "blockquote",
        "ul",
        "ol",
        "li",
        "h1",
        "h2",
        "h3",
        "table",
        "thead",
        "tbody",
        "tr",
        "td",
        "th",
      ],
      ALLOWED_ATTR: [],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    }),
    links: [...links],
  };
}

function notePlainText(html: string) {
  const template = document.createElement("template");
  template.innerHTML = html.replace(/<\/(?:p|div|li|h[1-6])\s*>|<br\s*\/?>/gi, "\n");
  template.content.querySelectorAll("script,style").forEach((node) => node.remove());
  return template.content.textContent || "";
}

export function ZoteroBundleImport({
  onImported,
  onOpenArticle,
  trigger = true,
  open: controlledOpen,
  onOpenChange,
}: {
  onImported: () => void;
  onOpenArticle?: (id: string) => void;
  trigger?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation("bibliography");
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = onOpenChange ?? setUncontrolledOpen;
  const [contents, setContents] = useState<File>();
  const [files, setFiles] = useState<File[]>([]);
  const [sourceLabel, setSourceLabel] = useState(t("zoteroImport.defaultSourceLabel"));
  const [plan, setPlan] = useState<ZoteroBundle | null>(null);
  const [preview, setPreview] = useState<{ count: number; existing: number; matched: number } | null>(null);
  const [repairChild, setRepairChild] = useState("");
  const [repairParent, setRepairParent] = useState("");
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<Array<{ key: string; title: string; plain: string }>>();
  const [notesAfter, setNotesAfter] = useState<string | null>(null);
  const [notePreview, setNotePreview] = useState<
    ({ key: string; revision: string; markup: string } & ReturnType<typeof prepareNote>) | null
  >(null);
  const [draftNote, setDraftNote] = useState<string | null>(null);
  const [rollback, setRollback] = useState<{ generation: number; revision: number; writes: number } | null>(null);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");
  const [report, setReport] = useState<BundleReport | null>(null);

  const pause = useRef(false);
  const invalidate = () => {
    setPlan(null);
    setPreview(null);
    setRollback(null);
    setNotes(undefined);
    setNotesAfter(null);
    setNotePreview(null);
    setDraftNote(null);
    setRepairChild("");
    setRepairParent("");
    setReport(null);
    setError("");
  };
  const load = async () => {
    setBusy(true);
    setError("");
    setReport(null);
    try {
      if (!sourceLabel.trim()) throw new Error(t("zoteroImport.sourceLabelRequired"));
      if (!contents) return;
      const parsed = await scanZoteroFile(contents);
      const response = { records: [] as { duplicate_id?: string; warnings?: string[] }[] };
      for await (const batch of streamBatches(parsed, contents)) {
        const page = await gatewayRequest("POST", "/bib/import/preview", {
          format: "zotero_json",
          source_library: sourceLabel.trim(),
          contents: batch.contents,
        });
        if (page.records.length !== batch.count) throw new Error(t("zoteroImport.mappingMismatch"));
        response.records.push(
          ...page.records.map(
            ({
              duplicate_id,
              warnings,
              article,
            }: {
              duplicate_id?: string;
              warnings?: string[];
              article?: { title?: string };
            }) => ({ duplicate_id, warnings, article: { title: article?.title } }),
          ),
        );
      }
      if (response.records.length !== parsed.records.length) throw new Error(t("zoteroImport.mappingMismatch"));
      parsed.warnings = [...new Set([...parsed.warnings, ...zoteroMetadataWarnings(response.records)])];
      let matched = 0;
      for (const record of parsed.records)
        for (const attachment of record.attachments) {
          if (typeof attachment.data.path === "string" && matchBundleFile(attachment.data.path, files)) matched++;
        }
      setPlan(parsed);
      setPreview({
        count: response.records.length,
        existing: response.records.filter((row: { duplicate_id?: string }) => row.duplicate_id).length,
        matched,
      });
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  const downloadSavedProgress = async () => {
    setBusy(true);
    setError("");
    try {
      const query = new URLSearchParams({ source_library: sourceLabel.trim() });
      const checkpoints = [];
      let generation: number | undefined;
      let journal;
      do {
        journal = await gatewayRequest("GET", `/bib/import/zotero-migration?${query}`);
        if (generation === undefined) generation = journal.generation;
        if (generation !== journal.generation) throw new Error(t("zoteroImport.progressChanged"));
        checkpoints.push(...journal.checkpoints);
        query.set("after", String(journal.next_after));
      } while (journal.next_after !== null);
      await saveTextFile(
        "zotero-migration-progress.json",
        JSON.stringify(
          {
            sourceLibrary: sourceLabel.trim(),
            sourceHash: journal.source_hash,
            state: journal.state,
            generation,
            checkpoints,
          },
          null,
          2,
        ),
        "application/json",
      );
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  const applyParentRepair = () => {
    if (!plan) return;
    const repaired = repairZoteroParent(plan, repairChild, repairParent.trim());
    if (!repaired) {
      setError(t("zoteroImport.repairTargetMissing"));
      return;
    }
    try {
      let matched = 0;
      for (const record of repaired.records) {
        for (const attachment of record.attachments) {
          if (typeof attachment.data.path === "string" && matchBundleFile(attachment.data.path, files)) matched++;
        }
      }
      setPreview((current) => current && { ...current, matched });
      setPlan(repaired);
      setRepairChild("");
      setRepairParent("");
      setError("");
    } catch (failure) {
      setError(String(failure));
    }
  };

  const loadNotes = async (after?: string) => {
    setBusy(true);
    setError("");
    try {
      const query = new URLSearchParams({ source_library: sourceLabel.trim() });
      if (after) query.set("after", after);
      const page = await gatewayRequest("GET", `/bib/import/zotero-notes?${query}`);
      setNotes((current) => (after ? [...(current ?? []), ...page.notes] : page.notes));
      setNotesAfter(page.next_after);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  const notePath = (key: string) => `/bib/import/zotero-notes/${encodeURIComponent(key)}/view`;
  const displayNote = (key: string, view: { html: string; revision: string }) => {
    setNotePreview({ key, revision: view.revision, markup: view.html, ...prepareNote(view.html) });
    setDraftNote(null);
  };
  const readNote = async (key: string) => {
    displayNote(key, await gatewayRequest("GET", notePath(key)));
  };

  const saveNote = async () => {
    if (!notePreview || draftNote === null) return;
    setBusy(true);
    setError("");
    try {
      const { key, revision } = notePreview;
      const view = await gatewayRequest("PUT", notePath(key), {
        html: draftNote,
        plain: notePlainText(draftNote),
        expected_revision: revision,
      });
      setNotes((current) => current?.map((note) => (note.key === key ? { ...note, plain: view.plain } : note)));
      displayNote(key, view);
      onImported();
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };

  const showNote = async (key: string) => {
    setBusy(true);
    setError("");
    try {
      await readNote(key);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };

  const openNoteReference = async (key: string) => {
    setBusy(true);
    setError("");
    try {
      const query = new URLSearchParams({ source_library: sourceLabel.trim(), source_key: key });
      const target = await gatewayRequest("GET", `/bib/import/zotero-reference?${query}`);
      if (target.kind === "note") await readNote(target.id);
      else if (onOpenArticle) {
        setOpen(false);
        onOpenArticle(target.id);
      }
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  const downloadNote = async (key: string) => {
    setBusy(true);
    setError("");
    try {
      const original = await gatewayRequest("GET", `/bib/import/zotero-notes/${encodeURIComponent(key)}`);
      await saveTextFile(`zotero-note-${key}.json`, JSON.stringify(original, null, 2), "application/json");
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  const undoMigration = async (confirm: boolean) => {
    const query = new URLSearchParams({ source_library: sourceLabel.trim() });
    const path = `/bib/import/zotero-rollback?${query}`;
    setBusy(true);
    setError("");
    try {
      if (confirm && rollback) {
        const { revision, generation } = rollback;
        const result = await gatewayRequest("POST", path, { revision, generation });
        invalidate();
        setProgress(t(result.cleanup_pending ? "zoteroImport.rollbackCleanupPending" : "undo.finished"));
        onImported();
      } else {
        setRollback(await gatewayRequest("GET", path));
      }
    } catch (failure) {
      setRollback(null);
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  const openPdf = async (file: File) => {
    const [pdf, worker] = await Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
    ]);
    pdf.GlobalWorkerOptions.workerSrc = worker.default;
    const task = pdf.getDocument({ data: await file.arrayBuffer() });
    try {
      const doc = await task.promise;
      return { view: async (page: number) => (await doc.getPage(page)).view, close: () => task.destroy() };
    } catch (failure) {
      await task.destroy();
      throw failure;
    }
  };
  const downloadCurrent = async () => {
    setBusy(true);
    setError("");
    try {
      const bytes = await exportZoteroLibrary(
        sourceLabel.trim(),
        (path) => gatewayRequest("GET", path),
        async (id, key, hash) => (await fetchBibFulltextRaw(id, key, hash)).bytes,
        openPdf,
      );
      await saveBinaryFile("zotero-current.zip", bytes, "application/zip");
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  const downloadSource = async () => {
    setBusy(true);
    setError("");
    try {
      const query = new URLSearchParams({ source_library: sourceLabel.trim() });
      const journal = await gatewayRequest("GET", `/bib/import/zotero-migration?${query}`);
      query.set("source_hash", journal.source_hash);
      const chunks: string[] = [];
      let next: number | null = 0;
      while (next !== null) {
        query.set("index", String(next));
        const chunk = await gatewayRequest("GET", `/bib/import/zotero-source?${query}`);
        chunks.push(chunk.contents);
        next = chunk.next;
      }
      const original = new Blob(chunks, { type: "application/json" });
      if ((await sourceDigest(original)) !== journal.source_hash)
        throw new Error(t("zoteroImport.sourceIntegrity"));
      await saveBinaryFile(
        "zotero-original.json",
        new Uint8Array(await original.arrayBuffer()),
        "application/json",
      );
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  const commit = async () => {
    if (!plan || !contents || busy) return;
    setBusy(true);
    setError("");
    setReport(null);
    try {
      pause.current = false;
      const result = await migrateZoteroBundle({
        contents,
        plan,
        files,
        sourceLabel,
        request: gatewayRequest,
        upload: (id, file, options) =>
          options.migrationKey && file.size >= 8 * 1024 * 1024
            ? uploadMigrationChunks(
                webApiPath(`/bib/articles/${encodeURIComponent(id)}/migration-uploads/${options.migrationKey}`),
                file,
                options,
              )
            : uploadBibAttachment(id, file, options),
        progress: setProgress,
        persistProgress: true,
        shouldPause: () => pause.current,
        openPdf,
        noteText: notePlainText,
      });
      setReport(result);
      setProgress("");
      setPlan(null);
      setPreview(null);
      onImported();
    } catch (failure) {
      setError(String(failure));
      setProgress(t("zoteroImport.stopped"));
      onImported();
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {trigger && (
        <Button
          size="icon-sm"
          variant="ghost"
          title={t("zoteroImport.buttonTitle")}
          aria-label={t("zoteroImport.buttonTitle")}
          onClick={() => setOpen(true)}
        >
          <FolderInput />
        </Button>
      )}
      {open && (
        <SearchDialog
          title={t("zoteroImport.title")}
          onClose={() => {
            if (!busy && (draftNote === null || window.confirm(t("metadataEditor.discardConfirm"))))
              setOpen(false);
          }}
          footer={
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                disabled={busy || !sourceLabel.trim()}
                onClick={() => void downloadSavedProgress()}
              >
                {t("zoteroImport.downloadProgress")}
              </Button>
              <Button
                variant="outline"
                disabled={busy || !sourceLabel.trim()}
                onClick={() => void downloadSource()}
              >
                {t("zoteroImport.downloadSource")}
              </Button>
              <Button
                variant="outline"
                disabled={busy || !sourceLabel.trim()}
                onClick={() => void downloadCurrent()}
              >
                {t("zoteroImport.downloadCurrent")}
              </Button>
              {busy && progress && (
                <Button
                  variant="outline"
                  onClick={() => {
                    pause.current = true;
                  }}
                >
                  {t("zoteroImport.pause")}
                </Button>
              )}
              {report && (
                <Button
                  variant="outline"
                  onClick={() =>
                    void saveTextFile("zotero-mapping.csv", migrationCsv(report), "text/csv").catch((failure) =>
                      setError(String(failure)),
                    )
                  }
                >
                  CSV
                </Button>
              )}
              {report && (
                <Button
                  variant="outline"
                  onClick={() =>
                    void saveTextFile(
                      "zotero-migration-report.json",
                      JSON.stringify(report, null, 2),
                      "application/json",
                    ).catch((failure) => setError(String(failure)))
                  }
                >
                  {t("zoteroImport.downloadReport")}
                </Button>
              )}
              <Button variant="outline" disabled={busy || !contents} onClick={() => void load()}>
                {t("zoteroImport.previewMigration")}
              </Button>
              <Button disabled={busy || !plan} onClick={() => void commit()}>
                {t("zoteroImport.importButton")}
              </Button>
            </div>
          }
        >
          <div className="space-y-4 text-sm">
            <p>{t("zoteroImport.intro")}</p>
            <label className="block space-y-1">
              {t("zoteroImport.sourceLabel")}
              <Input
                aria-label={t("zoteroImport.sourceLabel")}
                disabled={busy}
                maxLength={100}
                value={sourceLabel}
                onChange={(event) => {
                  setSourceLabel(event.target.value);
                  invalidate();
                }}
              />
              <span className="text-xs text-muted-foreground">{t("zoteroImport.sourceLabelHint")}</span>
            </label>
            <label className="block space-y-1">
              {t("zoteroImport.jsonExport")}
              <input
                aria-label={t("zoteroImport.jsonExport")}
                type="file"
                accept=".json,application/json"
                disabled={busy}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  invalidate();
                  setContents(undefined);
                  if (file && file.size > 512 * 1024 * 1024) setError(t("zoteroImport.jsonTooLarge"));
                  else setContents(file);
                }}
              />
            </label>
            <label className="block space-y-1">
              {t("zoteroImport.exportFolder")}
              <input
                aria-label={t("zoteroImport.exportFolderAria")}
                ref={(node) => {
                  node?.setAttribute("webkitdirectory", "");
                }}
                type="file"
                multiple
                disabled={busy}
                onChange={(event) => {
                  setFiles(Array.from(event.target.files || []));
                  invalidate();
                }}
              />
              <span className="text-xs text-muted-foreground">
                {t("zoteroImport.exportFolderHint", { count: files.length })}
              </span>
            </label>
            <div className="space-y-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !sourceLabel.trim()}
                onClick={() => void loadNotes()}
              >
                {t("zoteroImport.browseNotes")}
              </Button>
              {notes?.length === 0 && <p className="text-xs">{t("zoteroImport.noNotes")}</p>}
              {notes?.map((note) => (
                <details key={note.key} className="rounded border p-2 text-xs">
                  <summary>{note.title || note.key}</summary>
                  <p className="whitespace-pre-wrap break-words">{note.plain}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || draftNote !== null}
                    onClick={() => void showNote(note.key)}
                  >
                    {t("zoteroImport.readNote")}
                  </Button>
                </details>
              ))}
              {notePreview && (
                <section className="space-y-2 rounded border p-2">
                  <div className="break-words" dangerouslySetInnerHTML={{ __html: notePreview.html }} />
                  {notePreview.links.map(([key, label]) => (
                    <Button
                      key={key}
                      size="sm"
                      variant="ghost"
                      disabled={busy || draftNote !== null}
                      onClick={() => void openNoteReference(key)}
                    >
                      {label} ({key})
                    </Button>
                  ))}
                  {draftNote === null ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setDraftNote(notePreview.markup)}
                    >
                      {t("zoteroImport.editNote")}
                    </Button>
                  ) : (
                    <div className="space-y-2">
                      <textarea
                        className="w-full rounded border bg-background p-2"
                        aria-label={t("zoteroImport.noteMarkup")}
                        value={draftNote}
                        disabled={busy}
                        onChange={(event) => setDraftNote(event.target.value)}
                      />
                      <Button size="sm" disabled={busy} onClick={() => void saveNote()}>
                        {t("zoteroImport.saveNote")}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraftNote(null)}>
                        {t("undo.cancel")}
                      </Button>
                    </div>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void downloadNote(notePreview.key)}
                  >
                    {t("zoteroImport.downloadNote")}
                  </Button>
                </section>
              )}
              {notesAfter && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void loadNotes(notesAfter)}>
                  {t("zoteroImport.moreNotes")}
                </Button>
              )}
            </div>
            <div className="space-y-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !sourceLabel.trim()}
                onClick={() => void undoMigration(false)}
              >
                {t("zoteroImport.previewRollback")}
              </Button>
              {rollback && (
                <div className="space-y-2 rounded border p-2">
                  <p className="text-xs">{t("zoteroImport.rollbackSummary", { count: rollback.writes })}</p>
                  <Button size="sm" disabled={busy} onClick={() => void undoMigration(true)}>
                    {t("zoteroImport.confirmRollback")}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRollback(null)}>
                    {t("undo.cancel")}
                  </Button>
                </div>
              )}
              <LibraryUndo
                kind="import_batch"
                disabled={busy}
                onUndone={() => {
                  invalidate();
                  onImported();
                }}
              />
            </div>
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
            {progress && <p role="status">{progress}</p>}
            {busy && !progress && <p role="status">{t("zoteroImport.readingPreview")}</p>}
            {preview && plan && (
              <div className="space-y-2 rounded border p-3">
                <p>
                  {t("zoteroImport.previewCounts", {
                    records: preview.count,
                    existing: preview.existing,
                    collections: plan.collections.length,
                    notes:
                      plan.standaloneNotes.length +
                      plan.records.reduce((sum, record) => sum + record.notes.length, 0),
                  })}
                </p>
                <p>
                  {t("zoteroImport.annotationCounts", {
                    count: plan.records.reduce(
                      (sum, r) => sum + r.attachments.reduce((n, a) => n + (a.annotations?.length ?? 0), 0),
                      0,
                    ),
                    unmatched: plan.unmatched.length,
                  })}
                </p>
                <p>
                  {t("zoteroImport.matchedFiles", {
                    matched: preview.matched,
                    total: plan.records.reduce((sum, record) => sum + record.attachments.length, 0),
                  })}
                </p>
                {plan.unmatched.some(
                  (item) => item.data.itemType === "attachment" || item.data.itemType === "note",
                ) && (
                  <fieldset className="space-y-2" disabled={busy}>
                    <legend>{t("zoteroImport.repairHeading")}</legend>
                    <select
                      className="w-full rounded border bg-background p-2"
                      aria-label={t("zoteroImport.repairChild")}
                      value={repairChild}
                      onChange={(e) => setRepairChild(e.target.value)}
                    >
                      <option value="">{t("zoteroImport.repairChild")}</option>
                      {plan.unmatched
                        .filter((item) => item.data.itemType === "attachment" || item.data.itemType === "note")
                        .map((item) => (
                          <option key={item.key} value={item.key}>
                            {String(item.data.title || item.key)} ({item.key})
                          </option>
                        ))}
                    </select>
                    <Input
                      aria-label={t("zoteroImport.repairParent")}
                      placeholder={t("zoteroImport.repairParent")}
                      value={repairParent}
                      onChange={(e) => setRepairParent(e.target.value)}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!repairChild || !repairParent.trim()}
                      onClick={applyParentRepair}
                    >
                      {t("zoteroImport.repairApply")}
                    </Button>
                  </fieldset>
                )}
                <p className="text-xs">{t("zoteroImport.transferNote")}</p>
                {plan.warnings.map((warning, index) => (
                  <p key={index} className="text-xs text-muted-foreground">
                    {warning}
                  </p>
                ))}
              </div>
            )}
            {report && (
              <div role="status" className="space-y-2 rounded border p-3">
                {report.mappings.some((row) => row.type === "standalone-note" && row.target) && (
                  <Button
                    variant="outline"
                    onClick={async () => {
                      try {
                        const items = [];
                        for (const row of report.mappings) {
                          if (row.type === "standalone-note" && row.target) {
                            const note = await gatewayRequest(
                              "GET",
                              `/bib/import/zotero-notes/${encodeURIComponent(row.target)}`,
                            );
                            items.push({ key: row.key, data: note });
                          }
                        }
                        await saveTextFile(
                          "standalone-notes.json",
                          JSON.stringify({ items }, null, 2),
                          "application/json",
                        );
                      } catch (error) {
                        setError(String(error));
                      }
                    }}
                  >
                    {t("zoteroImport.exportStandalone")}
                  </Button>
                )}
                {report.paused && <p>{t("zoteroImport.paused")}</p>}
                <p>
                  {t("zoteroImport.reportSummary", {
                    records: report.articles,
                    collections: report.collections,
                    notes: report.notes,
                    files: report.attachments,
                    skipped: report.skipped,
                  })}
                </p>
                {report.errors.length > 0 && (
                  <p className="text-destructive">
                    {t("zoteroImport.reportErrors", { count: report.errors.length })}
                  </p>
                )}
                {[...report.errors, ...report.warnings].slice(0, 50).map((message, index) => (
                  <p key={index} className="break-words text-xs">
                    {message}
                  </p>
                ))}
                {report.errors.length + report.warnings.length > 50 && (
                  <p>{t("zoteroImport.reportDownloadAll")}</p>
                )}
              </div>
            )}
          </div>
        </SearchDialog>
      )}
    </>
  );
}

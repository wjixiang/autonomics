import { FileText } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useSelectionAssistantSource } from "@/features/context";
import { saveTextFile } from "@/gateway";
import { openContentLink, resourceLinkHref } from "../external-links";
import { formatTime, getCells, getEntry } from "../wiki-api";
import { useWikiRevision } from "../wiki-state";
import type { WikiEntry } from "../wiki-types";
import {
  anchorIsCurrent, loadManuscript, manuscriptBibliography, manuscriptCells, manuscriptMarkdown,
  recordManuscript, selectClaim, validEvidenceLink, type ClaimAnchor, type EvidenceBinding, type FrozenManuscript,
} from "./manuscript-data";

type EditorSelection = { cellId: string; from: number; to: number; text: string };

export function ManuscriptButton({ entry }: { entry: WikiEntry }) {
  const { t } = useTranslation("wiki");
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<EditorSelection | null>(null);
  const { source } = useSelectionAssistantSource();

  function show() {
    const location = source?.resource.location;
    const ranges = location?.sourceRanges;
    const text = source?.edit?.currentText();
    const range = Array.isArray(ranges) && ranges.length === 1 ? ranges[0] : null;
    setSelection(location?.entryId === entry.id && typeof location.cellId === "string" && range && text
      && typeof range.from === "number" && typeof range.to === "number"
      ? { cellId: location.cellId, from: range.from, to: range.to, text }
      : null);
    setOpen(true);
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" onClick={show}>
        <FileText className="size-3.5" />
        {t("manuscript.title")}
      </Button>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("manuscript.title")}</DialogTitle>
          <DialogDescription>{t("manuscript.description", { title: entry.title })}</DialogDescription>
        </DialogHeader>
        {open && <ManuscriptPanel key={entry.id} entryId={entry.id} selection={selection} onClose={() => setOpen(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function ManuscriptPanel({ entryId, selection, onClose }: {
  entryId: string;
  selection: EditorSelection | null;
  onClose: () => void;
}) {
  const { t } = useTranslation("wiki");
  const revision = useWikiRevision();
  const pending = useRef(false);
  const [reload, setReload] = useState(0);
  const [data, setData] = useState<Awaited<ReturnType<typeof loadManuscript>> | null>(null);
  const [wiki, setWiki] = useState<Awaited<ReturnType<typeof getCells>> | null>(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [cellId, setCellId] = useState(selection?.cellId ?? "");
  const [chosen, setChosen] = useState<ClaimAnchor | null>(null);
  const [source, setSource] = useState("");
  const [locator, setLocator] = useState("");
  const [rebind, setRebind] = useState<string | null>(null);
  const [useEditorSelection, setUseEditorSelection] = useState(true);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const ready = useRef(false);

  useEffect(() => {
    let active = true;
    ready.current = false;
    setLoadError("");
    void Promise.all([getCells(entryId), loadManuscript(entryId)]).then(([nextWiki, nextData]) => {
      if (!active) return;
      ready.current = true;
      setWiki(nextWiki);
      setData(nextData);
    }).catch(cause => {
      if (active) setLoadError(String(cause));
    });
    return () => { active = false; };
  }, [entryId, reload, revision]);

  const cells = manuscriptCells(wiki?.cells ?? []);
  const cell = cells.find(candidate => candidate.id === cellId) ?? cells[0];
  const native = useEditorSelection && selection && cell?.id === selection.cellId
    && typeof cell.body === "string" && cell.body.slice(selection.from, selection.to) === selection.text
    ? selectClaim(cell, selection.from, selection.to) : null;
  const anchor = chosen ?? native;
  const claims = data?.claims ?? [];
  const outstanding = claims.filter(binding => !binding.verifiedAt || !anchorIsCurrent(binding.anchor, cells)).length;
  const canBind = anchor && anchorIsCurrent(anchor, cells) && validEvidenceLink(source.trim()) && locator.trim();

  async function run(action: () => Promise<void>) {
    if (pending.current || !ready.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function write(record: Parameters<typeof recordManuscript>[1]) {
    await recordManuscript(entryId, record);
    setReload(value => value + 1);
  }

  function bind() {
    if (!canBind || !anchor) return;
    void run(async () => {
      const latest = manuscriptCells((await getCells(entryId)).cells);
      if (!anchorIsCurrent(anchor, latest)) throw new Error(t("manuscript.changed"));
      await write({ type: "binding", binding: {
        claimId: rebind ?? crypto.randomUUID(), anchor, source: source.trim(), locator: locator.trim(), verifiedAt: null,
      } });
      setChosen(null);
      setUseEditorSelection(false);
      setSource("");
      setLocator("");
      setRebind(null);
    });
  }

  function verify(binding: EvidenceBinding) {
    void run(async () => {
      const [latest, saved] = await Promise.all([getCells(entryId), loadManuscript(entryId)]);
      if (!anchorIsCurrent(binding.anchor, manuscriptCells(latest.cells))
        || JSON.stringify(saved.claims.find(item => item.claimId === binding.claimId)) !== JSON.stringify(binding)) {
        setReload(value => value + 1);
        throw new Error(t("manuscript.changed"));
      }
      await write({ type: "binding", binding: { ...binding, verifiedAt: new Date().toISOString() } });
    });
  }

  function freeze() {
    void run(async () => {
      const [latest, entry, saved] = await Promise.all([getCells(entryId), getEntry(entryId), loadManuscript(entryId)]);
      const latestCells = manuscriptCells(latest.cells);
      if (entry.mtime !== latest.mtime || !latestCells.some(item => String(item.body).trim())
        || saved.claims.some(binding => !binding.verifiedAt || !anchorIsCurrent(binding.anchor, latestCells))
        || manuscriptMarkdown(latest.cells) !== manuscriptMarkdown(wiki?.cells ?? [])
        || JSON.stringify(saved.claims) !== JSON.stringify(claims)) {
        setReload(value => value + 1);
        throw new Error(t("manuscript.changed"));
      }
      const markdown = manuscriptMarkdown(latest.cells);
      const { missing, bibliography } = await manuscriptBibliography(markdown);
      if (missing.length) throw new Error(t("manuscript.missingCitations", { keys: missing.join(", ") }));
      await write({ type: "snapshot", snapshot: { title: entry.title, markdown, bibliography, claims: saved.claims } });
      toast.success(t("manuscript.frozen"));
    });
  }

  async function download(snapshot: FrozenManuscript, format: "md" | "bib") {
    const name = snapshot.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim() || "manuscript";
    await saveTextFile(`${name}-${snapshot.id.slice(0, 8)}.${format}`,
      format === "md" ? snapshot.markdown : snapshot.bibliography,
      format === "md" ? "text/markdown;charset=utf-8" : "application/x-bibtex;charset=utf-8");
  }

  const disabled = busy || !ready.current;
  return (
    <div className="min-h-0 space-y-5 overflow-y-auto px-1 pb-1 text-sm">
      {loadError && <div role="alert" className="flex items-center gap-2 text-destructive">
        {loadError}<Button size="sm" variant="outline" onClick={() => setReload(value => value + 1)}>{t("manuscript.retry")}</Button>
      </div>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {!wiki && !loadError && <p role="status">{t("manuscript.loading")}</p>}
      {wiki && <>
        <section className="space-y-2">
          <h3 className="font-semibold">{t("manuscript.evidence")}</h3>
          {cell ? <>
            <label className="block space-y-1">
              <span>{t("manuscript.cell")}</span>
              <select className="w-full rounded-md border bg-background p-2" value={cell.id} onChange={event => {
                setCellId(event.target.value);
                setChosen(null);
                setUseEditorSelection(false);
              }}>
                {cells.map((item, index) => <option key={item.id} value={item.id}>
                  {item.title || t("manuscript.cellNumber", { number: index + 1 })}
                </option>)}
              </select>
            </label>
            <textarea aria-label={t("manuscript.selectText")} readOnly rows={4} value={String(cell.body)}
              key={cell.id} className="w-full rounded-md border bg-background p-2 font-mono text-xs"
              onSelect={event => {
                setUseEditorSelection(false);
                setChosen(selectClaim(cell, event.currentTarget.selectionStart, event.currentTarget.selectionEnd));
              }} />
            <p className="text-xs text-muted-foreground">{t("manuscript.selectText")}</p>
            {anchor && <blockquote className="break-words border-l-2 pl-2">{anchor.text}</blockquote>}
            {anchor && !anchorIsCurrent(anchor, cells) && <p className="text-destructive">{t("manuscript.ambiguous")}</p>}
            {selection && useEditorSelection && !native && <p className="text-muted-foreground">{t("manuscript.saveFirst")}</p>}
            <div className="grid gap-2 sm:grid-cols-2">
              <label>{t("manuscript.source")}<Input value={source} onChange={event => setSource(event.target.value)}
                placeholder="bib://citekey?page=6" /></label>
              <label>{t("manuscript.locator")}<Input value={locator} onChange={event => setLocator(event.target.value)}
                placeholder={t("manuscript.locatorExample")} /></label>
            </div>
            <div className="flex gap-2">
              <Button size="sm" disabled={disabled || !canBind} onClick={bind}>
                {t(rebind ? "manuscript.replace" : "manuscript.bind")}
              </Button>
              {rebind && <Button size="sm" variant="ghost" onClick={() => {
                setRebind(null);
                setSource("");
                setLocator("");
              }}>{t("common.cancel")}</Button>}
            </div>
          </> : <p className="text-muted-foreground">{t("manuscript.noMarkdown")}</p>}
          <ul className="space-y-2">
            {claims.map(binding => {
              const current = anchorIsCurrent(binding.anchor, cells);
              return <li key={binding.claimId} className="space-y-1 rounded-md border p-2">
                <div className="flex items-start justify-between gap-3">
                  <blockquote className="min-w-0 break-words">{binding.anchor.text}</blockquote>
                  <span className={current && binding.verifiedAt ? "shrink-0 text-muted-foreground" : "shrink-0 text-amber-600 dark:text-amber-400"}>
                    {t(!current ? "manuscript.stale" : binding.verifiedAt ? "manuscript.verified" : "manuscript.unverified")}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <a href={validEvidenceLink(binding.source) ? binding.source : undefined}
                    target="_blank" rel="noopener noreferrer" className="max-w-full break-all underline"
                    onClick={event => {
                      openContentLink(event.nativeEvent);
                      if (validEvidenceLink(binding.source) && resourceLinkHref(binding.source)) onClose();
                    }}>{t("manuscript.openEvidence")}</a>
                  <span className="break-all text-muted-foreground">{binding.locator}</span>
                  {current && binding.verifiedAt && <time dateTime={binding.verifiedAt} className="text-muted-foreground">
                    {new Date(binding.verifiedAt).toLocaleString()}
                  </time>}
                </div>
                <div className="flex flex-wrap gap-2">
                  {current && !binding.verifiedAt && <Button size="sm" variant="outline" disabled={disabled}
                    onClick={() => verify(binding)}>{t("manuscript.confirm")}</Button>}
                  <Button size="sm" variant="ghost" disabled={disabled} onClick={() => {
                    setRebind(binding.claimId);
                    setCellId(binding.anchor.cellId);
                    setSource(binding.source);
                    setLocator(binding.locator);
                    if (anchor?.cellId !== binding.anchor.cellId) setChosen(null);
                  }}>{t("manuscript.rebind")}</Button>
                  {removeId === binding.claimId ? <>
                    <Button size="sm" variant="outline" disabled={disabled} onClick={() => void run(async () => {
                      await write({ type: "remove", claimId: binding.claimId });
                      setRemoveId(null);
                      if (rebind === binding.claimId) setRebind(null);
                    })}>{t("manuscript.confirmRemove")}</Button>
                    <Button size="sm" variant="ghost" onClick={() => setRemoveId(null)}>{t("common.cancel")}</Button>
                  </> : <Button size="sm" variant="ghost" disabled={disabled}
                    onClick={() => setRemoveId(binding.claimId)}>{t("manuscript.remove")}</Button>}
                </div>
              </li>;
            })}
          </ul>
        </section>
        <section className="space-y-2 border-t pt-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold">{t("manuscript.versions")}</h3>
            <Button size="sm" disabled={disabled || !cells.some(item => String(item.body).trim()) || outstanding > 0}
              onClick={freeze}>{t("manuscript.freeze")}</Button>
          </div>
          {outstanding > 0 && <p className="text-muted-foreground">{t("manuscript.finishReview", { count: outstanding })}</p>}
          {(data?.snapshots ?? []).map(snapshot => <div key={snapshot.id} className="flex flex-wrap items-center gap-2 rounded-md border p-2">
            <span className="mr-auto">{formatTime(snapshot.createdAt)} · {snapshot.id.slice(0, 8)}</span>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => void run(() => download(snapshot, "md"))}>Markdown</Button>
            {snapshot.bibliography && <Button size="sm" variant="outline" disabled={disabled}
              onClick={() => void run(() => download(snapshot, "bib"))}>BibTeX</Button>}
          </div>)}
        </section>
      </>}
    </div>
  );
}

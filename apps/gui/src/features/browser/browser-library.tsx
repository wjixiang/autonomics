import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { notifyLibraryChange, searchLibraryForPalette, type PaletteLiteratureResult } from "@/features/bibliography";
import { gatewayRequest, uploadBibAttachment } from "@/gateway";
import type { BibArticle } from "@/types";

type Resource = { url: string; title: string; pdf: boolean };
export type LibraryPage = {
  title: string;
  doi?: string;
  journal?: string;
  year?: number;
  authors: string[];
  pdf: boolean;
  links: Resource[];
};

const field = "h-8 min-w-0 rounded-md border bg-background px-2 text-xs";

export function BrowserLibrary({ tabId, url, close }: { tabId: string; url: string; close: () => void }) {
  const { t } = useTranslation("context");
  const [page, setPage] = useState<LibraryPage>();
  const [title, setTitle] = useState("");
  const [source, setSource] = useState(url);
  const [pdf, setPdf] = useState("");
  const [existing, setExisting] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PaletteLiteratureResult[]>();
  const [target, setTarget] = useState("");
  const [created, setCreated] = useState<BibArticle>();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState("");

  const reportError = useCallback((failure: unknown) => {
    const message = (failure instanceof Error ? failure.message : String(failure))
      .replace(/^Error invoking remote method 'browser:library': (?:Error: )?/, "");
    const description = message.includes("No handler registered for 'browser:library'") ? t("browser.restartLibrary")
      : message.includes("Invalid PDF") ? t("browser.invalidPdf")
      : message.includes("PDF exceeds") ? t("browser.largePdf") : message;
    toast.error(t("browser.library"), { description, className: "browser-library-toast", id: `library-${tabId}` });
  }, [t, tabId]);

  useEffect(() => {
    let active = true;
    async function inspect() {
      try {
        if (!window.autonomicsBrowser?.library) throw new Error(t("browser.restartLibrary"));
        const data = await window.autonomicsBrowser.library(tabId, url);
        if (!active) return;
        setPage(data);
        setTitle(data.title || url);
        if (data.pdf) setPdf(url);
      } catch (failure) {
        if (!active) return;
        reportError(failure);
        close();
      }
    }
    void inspect();
    return () => { active = false; };
  }, [tabId, url, close, reportError, t]);

  useEffect(() => {
    if (!existing) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      searchLibraryForPalette(query.trim().split(/\s+/).filter(Boolean), { fulltext: false }, controller.signal)
        .then(items => { if (!controller.signal.aborted) setResults(items); })
        .catch(failure => { if (!controller.signal.aborted) reportError(failure); });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [existing, query, reportError]);

  const resources = page ? [{ url, title: page.title || url, pdf: page.pdf }, ...page.links] : [];
  const options = resources.map(item => (
    <option key={item.url} value={item.url}>{item.pdf ? "PDF · " : ""}{item.title.slice(0, 80)} — {item.url}</option>
  ));
  const match = results?.find(item => item.hit.article_id === target);
  const save = async () => {
    if (!page || busy) return;
    setBusy(true);
    let newId: string | undefined;
    try {
      const bytes = pdf ? await window.autonomicsBrowser!.library(tabId, url, pdf) : null;
      let article = created;
      if (!existing && !article) {
        const metadata = source === url ? page : undefined;
        const now = new Date();
        article = (await gatewayRequest("POST", "/bib/articles/manual", {
          id: "", source: "manual", title: title.trim(),
          identifiers: metadata?.doi ? [{ kind: "doi", value: metadata.doi }] : [],
          authors: metadata?.authors.map(last_name => ({ last_name })),
          journal: metadata?.journal, year: metadata?.year,
          pub_types: [metadata?.journal || metadata?.doi ? "Journal Article" : "Web Page"],
          extra_fields: {
            url: source, website_title: new URL(source).hostname,
            access_date: new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10),
          },
        })).article as BibArticle;
        newId = article.id;
        setCreated(article);
      }
      const id = article?.id || target;
      if (bytes) {
        const detail = await gatewayRequest("GET", `/bib/articles/${encodeURIComponent(id)}`);
        const name = (new URL(pdf).pathname.split("/").pop() || "fulltext").replace(/[^\w.-]/g, "_").slice(0, 120);
        const file = new File([bytes], /\.pdf$/i.test(name) ? name : name + ".pdf", { type: "application/pdf" });
        await uploadBibAttachment(id, file, { preferred: !detail.fulltext });
      }
      notifyLibraryChange(id, !!bytes);
      setDone(article?.title || match?.hit.title || id);
    } catch (failure) {
      if (newId) notifyLibraryChange(newId, false);
      reportError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-h-[50%] shrink-0 overflow-auto border-b px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <strong>{t("browser.library")}</strong>
        <Button variant="ghost" size="icon-xs" className="ml-auto" aria-label={t("browser.closeLibrary")} onClick={close}><X /></Button>
      </div>
      {done ? <p role="status">{t(pdf ? "browser.pdfSaved" : "browser.recordSaved", { title: done })}</p>
        : page ? <fieldset disabled={busy} className="grid min-w-0 gap-2 pt-1">
          {created ? <p>{t("browser.recordSaved", { title: created.title })}</p> : <>
            <div className="flex flex-wrap gap-1">
              {[false, true].map(mode => (
                <Button key={String(mode)} size="xs" variant={existing === mode ? "secondary" : "ghost"}
                  aria-pressed={existing === mode} onClick={() => {
                    if (mode === existing) return;
                    setExisting(mode);
                    setTarget("");
                    setResults(undefined);
                    setQuery(page.doi || "");
                    setPdf(page.pdf ? url : mode ? page.links.find(link => link.pdf)?.url || "" : "");
                    setTitle(page.title || url);
                    setSource(url);
                  }}>{t(mode ? "browser.existing" : "browser.newEntry")}</Button>
              ))}
            </div>
            {existing ? <>
              <input className={field} aria-label={t("browser.searchRecords")} placeholder={t("browser.searchRecords")}
                value={query} onChange={event => {
                  setQuery(event.target.value);
                  setResults(undefined);
                  setTarget("");
                }} />
              <select className={field} aria-label={t("browser.record")} value={target} onChange={event => setTarget(event.target.value)}>
                <option value="">{t(results?.length === 0 ? "browser.noRecords" : "browser.record")}</option>
                {results?.map(({ hit, article }) => <option value={hit.article_id} key={hit.article_id}>
                  {hit.title} · {article?.year} {article?.citekey || hit.article_id}
                </option>)}
              </select>
            </> : <>
              <select className={field} aria-label={t("browser.resource")} title={source} value={source} onChange={event => {
                const item = resources[event.target.selectedIndex];
                setSource(item.url);
                setTitle(item.title);
                setPdf(item.pdf ? item.url : "");
              }}>{options}</select>
              <input className={field} aria-label={t("browser.recordTitle")} value={title} onChange={event => setTitle(event.target.value)} />
              {source === url && page.doi && <span className="truncate">DOI {page.doi}</span>}
            </>}
          </>}
          <label className="flex items-center gap-2">PDF
            <select aria-label="PDF" className={field + " flex-1"} title={pdf} value={pdf} onChange={event => setPdf(event.target.value)}>
              <option value="">{t(existing || created ? "browser.choosePdf" : "browser.skipPdf")}</option>
              {options}
            </select>
          </label>
          <Button size="sm" className="justify-self-end" disabled={existing ? !match || !pdf : created ? !pdf : !title.trim()}
            onClick={() => void save()}>{t(busy ? "browser.saving" : existing || created ? "browser.attachPdf" : pdf ? "browser.saveBoth" : "browser.newRecord")}</Button>
        </fieldset> : <p role="status">…</p>}
    </div>
  );
}

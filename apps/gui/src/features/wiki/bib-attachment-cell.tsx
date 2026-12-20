import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  AttachmentViewer, classifyAttachment, hasReaderOpener, openAttachmentViewer,
  openPdfReader, openReaderEditor, openTxtReader, type AttachmentViewerSpec,
} from "@/features/reader";
import { gatewayRequest } from "@/gateway";
import type { BibArticle, BibAttachment } from "@/types";
import type { BibAttachmentBody } from "@/lib/bib-attachment-reference";

const pageSize = 20;

function attachmentPath(articleId: string) {
  return `/bib/articles/${encodeURIComponent(articleId)}/attachments`;
}

function filenameOf(attachment: BibAttachment) {
  const filename = (attachment.path || attachment.vfs_path)?.split(/[\\/]/).pop();
  return attachment.original_filename || filename || attachment.title || attachment.key;
}

type LoadState<T> = { data?: T; error?: string };

function useBibData<T>(path: string | null, delay = 0): LoadState<T> {
  const [result, setResult] = useState<LoadState<T> & { path: string }>({ path: "" });
  useEffect(() => {
    if (!path) return;
    const request = new AbortController();
    const timer = window.setTimeout(() => {
      void gatewayRequest("GET", path, undefined, { signal: request.signal })
        .then((data: T) => {
          if (!request.signal.aborted) setResult({ path, data });
        })
        .catch((cause: unknown) => {
          if (!request.signal.aborted) setResult({ path, error: String(cause) });
        });
    }, delay);
    return () => {
      window.clearTimeout(timer);
      request.abort();
    };
  }, [path, delay]);
  return result.path === path ? result : {};
}

export function BibAttachmentEditor({ body, saving, onCancel, onSave }: {
  body: BibAttachmentBody | null;
  saving: boolean;
  onCancel: () => void;
  onSave: (body: BibAttachmentBody) => Promise<boolean>;
}) {
  const { t } = useTranslation("wiki");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [article, setArticle] = useState(body ? { id: body.article_id, title: body.article_title } : null);
  const [key, setKey] = useState(body?.attachment_key ?? "");
  const { data: page, error: searchError } = useBibData<{ articles: BibArticle[]; total: number }>(
    article ? null : `/bib/articles?query=${encodeURIComponent(query.trim())}&limit=${pageSize}&offset=${offset}`, 180,
  );
  const { data: files, error: fileError } = useBibData<{ attachments: BibAttachment[] }>(
    article ? attachmentPath(article.id) : null,
  );
  const attachment = files?.attachments.find((file) => file.key === key);
  const error = article ? fileError : searchError;

  return (
    <div className="space-y-2 text-sm" data-canvas-interactive="true">
      {article ? (
        <>
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 break-words font-medium">{article.title}</p>
            <Button type="button" size="sm" variant="outline" disabled={saving}
              onClick={() => { setArticle(null); setKey(""); }}>
              {t("bibAttachment.changeArticle")}
            </Button>
          </div>
          {files && files.attachments.length > 0 && (
            <select className="w-full rounded-md border bg-background p-2" aria-label={t("bibAttachment.chooseFile")}
              value={attachment?.key ?? ""} disabled={saving} onChange={(event) => setKey(event.target.value)}>
              <option value="" disabled>{t("bibAttachment.chooseFile")}</option>
              {files.attachments.map((file) => <option key={file.key} value={file.key}>{file.title || filenameOf(file)}</option>)}
            </select>
          )}
        </>
      ) : (
        <>
          <Input autoFocus aria-label={t("bibAttachment.search")} placeholder={t("bibAttachment.search")}
            value={query} onChange={(event) => { setQuery(event.target.value); setOffset(0); }} />
          {page && page.articles.length > 0 && (
            <ul className="max-h-48 space-y-1 overflow-y-auto">
              {page.articles.map((item) => (
                <li key={item.id}>
                  <Button type="button" variant="ghost" className="h-auto w-full justify-start whitespace-normal text-left"
                    onClick={() => setArticle(item)}>
                    {[item.title, item.year, item.citekey].filter(Boolean).join(" · ")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {page && (offset > 0 || offset + pageSize < page.total) && (
            <div className="flex gap-2">
              <Button type="button" size="sm" variant="outline" disabled={offset === 0}
                onClick={() => setOffset(offset - pageSize)}>{t("bibAttachment.previous")}</Button>
              <Button type="button" size="sm" variant="outline" disabled={offset + pageSize >= page.total}
                onClick={() => setOffset(offset + pageSize)}>{t("bibAttachment.next")}</Button>
            </div>
          )}
        </>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {!error && !(article ? files : page) && <p role="status">{t("bibAttachment.loading")}</p>}
      {files?.attachments.length === 0 && <p>{t("bibAttachment.noFiles")}</p>}
      {page?.articles.length === 0 && <p>{t("bibAttachment.noArticles")}</p>}
      <div className="flex gap-2">
        <Button type="button" size="sm" disabled={saving || !article || !attachment} onClick={async () => {
          if (!article || !attachment) return;
          if (await onSave({
            article_id: article.id,
            attachment_key: attachment.key,
            article_title: article.title,
            filename: filenameOf(attachment),
          })) onCancel();
        }}>{t("cellLibrary.saveBody")}</Button>
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onCancel}>
          {t("cellLibrary.cancelEdit")}
        </Button>
      </div>
    </div>
  );
}

export function BibAttachmentCard({ body }: { body: BibAttachmentBody }) {
  const { t } = useTranslation("wiki");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<AttachmentViewerSpec | null>(null);

  const open = async () => {
    setBusy(true);
    setError("");
    try {
      const { attachment }: { attachment: BibAttachment } = await gatewayRequest(
        "GET", `${attachmentPath(body.article_id)}/${encodeURIComponent(body.attachment_key)}`,
      );
      if (attachment.link_mode === 3 && attachment.source_url) {
        const url = new URL(attachment.source_url);
        if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(t("bibAttachment.unsupportedLink"));
        window.open(url.href, "_blank", "noopener,noreferrer");
        return;
      }
      const spec: AttachmentViewerSpec = {
        articleId: body.article_id,
        title: body.article_title,
        attachmentKey: body.attachment_key,
        expectedHash: attachment.storage_hash,
        filename: filenameOf(attachment),
        contentType: attachment.content_type,
        fileFormat: attachment.file_format,
        fileSize: attachment.file_size,
      };
      const { kind } = classifyAttachment(spec);
      if (kind === "pdf" || kind === "text") {
        if (hasReaderOpener()) openReaderEditor(spec);
        else await (kind === "pdf" ? openPdfReader : openTxtReader)({ ...spec, supersede: true });
      } else if (!openAttachmentViewer(spec)) {
        setPreview(spec);
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 text-sm">
      <p className="break-words text-muted-foreground">{body.article_title}</p>
      <Button type="button" size="sm" variant="outline" className="max-w-full"
        data-canvas-interactive="true" disabled={busy} onClick={() => void open()}>
        <span className="truncate">{t("bibAttachment.open", { filename: body.filename })}</span>
      </Button>
      {error && <p role="alert" className="break-words text-destructive">{error}</p>}
      {preview && (
        <Dialog open onOpenChange={(isOpen) => { if (!isOpen) setPreview(null); }}>
          <DialogContent className="flex h-[80vh] max-w-5xl flex-col" data-canvas-interactive="true">
            <DialogTitle>{preview.filename}</DialogTitle>
            <AttachmentViewer spec={preview} />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

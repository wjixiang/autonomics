import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, MessageSquarePlus } from "lucide-react";
import { ImageMarkupDialog } from "@/components/image-markup/image-markup-dialog";
import type { MarkupHistory } from "@/components/image-markup/image-markup-view";
import { gatewayBinaryRequest } from "@/gateway";
import type { BibArticle } from "@/types";
import type { ContextResource } from "./context-model";

const CODE_FILE_EXT = /\.(?:tex|bib|cls|sty|ts|tsx|js|jsx|mjs|cjs|rs|py|json|yaml|yml|toml|css|scss|html|xml|sh|bash|zsh|sql|c|cc|cpp|h|hpp|go|java|r|jl|m)$/i;
const LATEX_COMMAND = /(?:^|[^\\])\\[a-zA-Z]+(?:\[[^\]]*\])?\{/;

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseArticlePreview(resource: ContextResource): BibArticle | null {
  if (resource.kind !== "article") return null;
  const parsed = parseJsonObject(resource.content);
  if (!parsed || typeof parsed.title !== "string") return null;
  return parsed as unknown as BibArticle;
}

function parseEvidenceSnippet(resource: ContextResource): { snippet: string; related?: string } | null {
  if (resource.kind !== "evidence") return null;
  const parsed = parseJsonObject(resource.content);
  if (!parsed || typeof parsed.snippet !== "string" || !parsed.snippet.trim()) return null;
  const semantic = parsed.semantic_evidence;
  const related = semantic && typeof semantic === "object" && typeof (semantic as { snippet?: unknown }).snippet === "string"
    ? (semantic as { snippet: string }).snippet.trim()
    : undefined;
  return {
    snippet: parsed.snippet,
    related: related && related !== parsed.snippet.trim() ? related : undefined,
  };
}

function isCodeLikeContent(resource: ContextResource): boolean {
  if (resource.kind === "editor" || resource.kind === "article") return true;
  if (CODE_FILE_EXT.test(resource.title.trim())) return true;
  const trimmed = resource.content.trim();
  if (!trimmed) return false;
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      // Fall through to LaTeX/code heuristics.
    }
  }
  return LATEX_COMMAND.test(trimmed) || trimmed.includes("```");
}

function formatAuthors(authors: BibArticle["authors"]): string {
  if (!Array.isArray(authors) || !authors.length) return "";
  const names = authors
    .map(author => author.name?.trim() || [author.fore_name?.trim(), author.last_name?.trim()].filter(Boolean).join(" "))
    .filter(Boolean);
  if (!names.length) return "";
  return names.length > 4 ? `${names.slice(0, 4).join(", ")} et al.` : names.join(", ");
}

function ArticleContentPreview({ article }: { article: BibArticle }) {
  const authors = formatAuthors(article.authors);
  const publication = [
    article.journal?.trim(),
    article.year ? String(article.year) : "",
    article.volume ? `${article.volume}${article.issue ? `(${article.issue})` : ""}` : "",
    article.pages?.trim(),
  ].filter(Boolean).join(" · ");
  const chips = [
    article.citekey?.trim() ? `@${article.citekey.trim()}` : "",
    ...(article.identifiers ?? []).slice(0, 3).map(item => `${item.kind.toUpperCase()}: ${item.value}`),
  ].filter(Boolean);

  return (
    <div className="space-y-2 text-xs" data-draft-context-content="">
      {(authors || publication) && (
        <div className="space-y-0.5 text-[11px] leading-relaxed text-muted-foreground">
          {authors && <p className="text-foreground/85">{authors}</p>}
          {publication && <p>{publication}</p>}
        </div>
      )}
      {chips.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {chips.map(chip => (
            <span
              key={chip}
              className="rounded-sm border border-border/60 bg-background/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
            >
              {chip}
            </span>
          ))}
        </div>
      )}
      {article.abstract_text?.trim() && (
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere] border-l-2 border-primary/35 pl-2.5 font-sans text-xs leading-[1.65] text-foreground/90 select-text">
          {article.abstract_text.trim()}
        </p>
      )}
    </div>
  );
}

function AnnotatePreview({ resource, src }: { resource: ContextResource; src: string }) {
  const { t } = useTranslation("acp", { keyPrefix: "image" });
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<MarkupHistory>();
  // A collected image already contains the previous markers as pixels. Keep
  // their descriptions and continue the numbering without painting them twice.
  const previous = resource.location?.marks;
  const offset = Array.isArray(previous) ? previous.reduce((n, mark) =>
    Number.isSafeInteger(mark?.number) ? Math.max(n, mark.number) : n, 0) : 0;
  return (
    <>
      <button type="button" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        onClick={() => setOpen(true)}><MessageSquarePlus aria-hidden size={14} />{t("annotate")}</button>
      {open && <ImageMarkupDialog title={resource.title} src={src} description={t("previewHint")}
        initialMode="annotate" testId="context-image-markup" initialHistory={history} onHistoryChange={setHistory}
        noteOffset={offset} previousDescription={resource.description}
        contextSource={{ source: resource.source, location: resource.location ?? { uri: resource.source } }}
        onClose={() => setOpen(false)} />}
    </>
  );
}

export function ContextPreview({ resource, imagePath }: { resource: ContextResource; imagePath?: string }) {
  const [zoom, setZoom] = useState(false);
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  const { t } = useTranslation("context");

  useEffect(() => {
    if (!imagePath) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void gatewayBinaryRequest("GET", imagePath, undefined, controller.signal)
      .then(response => response.blob())
      .then(blob => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [imagePath]);

  const article = useMemo(() => parseArticlePreview(resource), [resource]);
  const evidence = useMemo(() => parseEvidenceSnippet(resource), [resource]);
  const codeLike = useMemo(() => isCodeLikeContent(resource), [resource]);
  const src = url || (/^data:image\/(png|jpeg|webp|gif);base64,/.test(resource.content) ? resource.content : "");
  const trimmedContent = resource.content.trim();

  return (
    <div className="space-y-2">
      {resource.kind === "image" ? (
        src ? (
          <div className="space-y-1.5">
            <div className="max-h-[65dvh] overflow-auto rounded-md border border-border/50 bg-background/60 p-1.5">
              <button
                type="button"
                aria-label={t(zoom ? "tray.fitImage" : "tray.zoomImage")}
                aria-pressed={zoom}
                className={zoom ? "block cursor-zoom-out" : "block cursor-zoom-in"}
                onClick={() => setZoom(value => !value)}
              >
                <img
                  src={src}
                  alt={resource.title}
                  className={zoom ? "max-w-none rounded-sm" : "max-h-[60dvh] max-w-full rounded-sm object-contain"}
                />
              </button>
            </div>
            <div className="flex items-center gap-3">
              <AnnotatePreview key={resource.id} resource={resource} src={src} />
              <a
                className="inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground hover:underline"
                href={src}
                download={resource.title}
              >
                <Download aria-hidden className="size-3" />
                {t("tray.saveImage")}
              </a>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t(imagePath && !failed ? "tray.loadingImage" : "tray.imageUnavailable")}
          </p>
        )
      ) : article ? (
        <ArticleContentPreview article={article} />
      ) : evidence ? (
        <div className="space-y-2" data-draft-context-content="">
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere] border-l-2 border-primary/35 pl-2.5 font-sans text-xs leading-[1.65] text-foreground/90 select-text">
            {evidence.snippet}
          </div>
          {evidence.related && (
            <div className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-border/40 bg-background/50 px-2.5 py-1.5 font-sans text-xs leading-relaxed text-muted-foreground select-text">
              {evidence.related}
            </div>
          )}
        </div>
      ) : trimmedContent ? (
        <pre
          className={
            codeLike
              ? "m-0 whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[11.5px] leading-[1.65] text-foreground/90 select-text"
              : "m-0 whitespace-pre-wrap [overflow-wrap:anywhere] border-l-2 border-primary/35 pl-2.5 font-sans text-xs leading-[1.65] text-foreground/90 select-text"
          }
          data-draft-context-content=""
        >
          {resource.content}
        </pre>
      ) : null}

      {resource.description && (
        <p className="rounded-md border border-border/40 bg-background/50 px-2.5 py-1.5 whitespace-pre-wrap [overflow-wrap:anywhere] text-xs leading-relaxed text-muted-foreground">
          {resource.description}
        </p>
      )}
    </div>
  );
}

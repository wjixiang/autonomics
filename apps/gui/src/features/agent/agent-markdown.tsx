/**
 * Agent transcript rendering — Comark edition.
 *
 * The agent message pipeline runs on Comark (`comark` + `@comark/html`),
 * decoupling parsing from rendering; the shared math/breaks/code-shell
 * base lives in `lib/comark-markdown`. Output is sanitized through the
 * same DOMPurify profile as `lib/markdown`.
 *
 * Extended with:
 * - Local / relative / `file://` image rendering routed through the session's
 *   authenticated Gateway image endpoint (`AgentMediaContext`).
 * - Automatic inline image preview for standalone local image Markdown links
 *   (`[chart.png](results/chart.png)`), mirroring Orca's `ho()` plugin.
 * - Inline HTML visuals (`::autonomics-visual{file="..." title="..."}` and
 *   `::orca-visual{...}`) mounted as sandboxed `<AgentVisualFrame>` widgets.
 */
import {
  createContext,
  Fragment,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import type { ComarkPlugin } from "comark";
import { renderHtml } from "@comark/html";
import DOMPurify from "dompurify";
import { comarkBasePlugins, comarkBaseComponents } from "@/lib/comark-markdown";
import { isFileLink } from "@/lib/file-links";
import { escapeHtml, RESOURCE_LINK_URI_REGEXP, SANITIZE } from "@/lib/markdown";
import { createCitationPlugin, wikilinkPlugin } from "@/features/wiki/markdown";

import { AgentFileLinks, AgentLinkCard } from "./agent-link-card";
import { AgentVisualFrame } from "./agent-visual-frame";
import {
  isImagePath,
  parseVisualDirectiveLine,
  type VisualDirective,
} from "./turn-media";

export type AgentMediaContextValue = {
  sessionId?: string;
  /** Resolve a raw local/relative/`file://` image path into an `<img src>` URL. */
  resolveImageUrl: (rawPath: string, version?: string) => string | null;
  /** Whether local/relative/`file://` Markdown `<img>` tags hydrate into inline images. */
  enableLocalImages?: boolean;
  /** Whether ordinary Markdown links to local images auto-expand into inline previews. */
  enableImageLinkPreviews?: boolean;
  /** Whether standalone `::autonomics-visual` / `::orca-visual` directives render iframes. */
  enableInlineVisuals?: boolean;
  /** Open the unified Turn Lightbox for a clicked Markdown image. */
  onOpenImage?: (target: {
    src: string;
    path?: string;
    alt?: string;
    turnId?: string;
  }) => void;
  /** Open a local/workspace file path in the workspace viewer. */
  onOpenFile?: (path: string) => void;
};

export const AgentMediaContext = createContext<AgentMediaContextValue | null>(null);

export const fileLinkPlugin: ComarkPlugin = {
  name: "agent-file-links",
  markdownItPlugins: [
    (md: { validateLink: (href: string) => boolean }) => {
      const validateLink = md.validateLink.bind(md);
      md.validateLink = (href) => /^file:\/\//i.test(href) || validateLink(href);
    },
  ],
};

function isRemoteOrDataUri(src: string): boolean {
  return /^(?:https?:|data:|blob:|\/api\/)/i.test(src.trim());
}

/**
 * Append synthetic Markdown image previews right after paragraphs that link to
 * local image files (`[fig.png](path/to/fig.png)`) without already embedding
 * them as `![...](...)`. Skips fenced code blocks and inline code spans.
 */
export function expandLocalImageLinkPreviews(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let fenceMarker: string | null = null;
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const block = paragraphLines.join("\n");
    out.push(...paragraphLines);
    paragraphLines = [];

    const scrubbed = block.replace(/`[^`]*`/g, "");
    const existingImages = new Set<string>();
    const imgRe = /!\[[^\]]*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = imgRe.exec(scrubbed)) !== null) {
      const src = (m[1] ?? m[2] ?? "").trim();
      if (src) existingImages.add(src);
    }

    const toPreview: { src: string; alt: string }[] = [];
    const seen = new Set<string>();
    const linkRe = /(?<!!)\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)/g;
    while ((m = linkRe.exec(scrubbed)) !== null) {
      const alt = (m[1] ?? "").trim();
      const src = (m[2] ?? m[3] ?? "").trim();
      if (!src || /^(?:https?|mailto|wiki|bib|wiki-cell|data|blob):/i.test(src)) continue;
      if (!isImagePath(src) || existingImages.has(src) || seen.has(src)) continue;
      seen.add(src);
      toPreview.push({ src, alt });
    }

    if (toPreview.length > 0) {
      out.push("");
      out.push(
        toPreview
          .map(({ src, alt }) => {
            const safeAlt = alt.replace(/[[\]\r\n]/g, " ");
            const target = /\s/.test(src) ? `<${src}>` : src;
            return `![${safeAlt}](${target})`;
          })
          .join(" "),
      );
    }
  };

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      flushParagraph();
      if (fenceMarker === null) fenceMarker = fence[1][0];
      else if (fence[1][0] === fenceMarker && trimmed.slice(fence[1].length).trim() === "") {
        fenceMarker = null;
      }
      out.push(line);
      continue;
    }
    if (fenceMarker !== null) {
      out.push(line);
      continue;
    }
    if (line.trim() === "") {
      flushParagraph();
      out.push(line);
      continue;
    }
    paragraphLines.push(line);
  }
  flushParagraph();
  return out.join("\n");
}

type MarkdownSegment =
  | { kind: "markdown"; text: string }
  | { kind: "visual"; directive: VisualDirective };

const MAX_VISUALS_PER_MESSAGE = 8;

/** Split assistant text into Markdown chunks and standalone inline visual directives. */
export function splitVisualSegments(text: string): MarkdownSegment[] {
  const lines = text.split(/\r?\n/);
  const segments: MarkdownSegment[] = [];
  let buf: string[] = [];
  let fenceMarker: string | null = null;
  let visualCount = 0;

  const flush = () => {
    if (buf.length === 0) return;
    segments.push({ kind: "markdown", text: buf.join("\n") });
    buf = [];
  };

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      if (fenceMarker === null) fenceMarker = fence[1][0];
      else if (fence[1][0] === fenceMarker && trimmed.slice(fence[1].length).trim() === "") {
        fenceMarker = null;
      }
      buf.push(line);
      continue;
    }
    if (fenceMarker === null && visualCount < MAX_VISUALS_PER_MESSAGE) {
      const directive = parseVisualDirectiveLine(line);
      if (directive) {
        flush();
        segments.push({ kind: "visual", directive });
        visualCount += 1;
        continue;
      }
    }
    buf.push(line);
  }
  flush();
  return segments;
}

const agentSanitizer = DOMPurify();
agentSanitizer.addHook("uponSanitizeAttribute", (node, attribute) => {
  if (node.nodeName === "A" && attribute.attrName === "href") {
    if (isFileLink(attribute.attrValue)) {
      // Route file paths and URLs through the transcript without exposing a browser file navigation.
      node.setAttribute("data-agent-file-link", attribute.attrValue);
      attribute.attrValue = "#";
    }
    return;
  }
  if (node.nodeName === "IMG" && attribute.attrName === "src") {
    const raw = attribute.attrValue.trim();
    if (raw && !isRemoteOrDataUri(raw)) {
      // Preserve local/relative/file:// image paths safely for post-sanitize hydration.
      node.setAttribute("data-agent-image-src", raw);
      attribute.attrValue = "";
    }
  }
});

export function sanitizeAgentHtml(html: string): string {
  return agentSanitizer.sanitize(html, {
    ...SANITIZE,
    ADD_ATTR: ["data-agent-file-link", "data-agent-image-src", "loading", "decoding"],
    // DOMPurify default safe URI rules, extended only for internal resources.
    ALLOWED_URI_REGEXP: RESOURCE_LINK_URI_REGEXP,
  });
}

export function hydrateLocalImagesInHtml(
  sanitizedHtml: string,
  resolveImageUrl?: (rawPath: string, version?: string) => string | null,
  version?: string,
  enableLocalImages = true,
): string {
  if (!sanitizedHtml.includes("data-agent-image-src")) {
    return sanitizedHtml;
  }
  if (typeof DOMParser === "undefined") return sanitizedHtml;
  const doc = new DOMParser().parseFromString(sanitizedHtml, "text/html");
  for (const img of doc.querySelectorAll("img[data-agent-image-src]")) {
    const rawPath = img.getAttribute("data-agent-image-src")?.trim() ?? "";
    const resolved =
      enableLocalImages && rawPath && resolveImageUrl
        ? resolveImageUrl(rawPath, version)
        : null;
    if (resolved) {
      img.setAttribute("src", resolved);
      img.setAttribute("loading", "lazy");
      img.setAttribute("decoding", "async");
      img.classList.add(
        "agent-inline-image",
        "my-2",
        "block",
        "max-h-96",
        "w-auto",
        "max-w-full",
        "cursor-zoom-in",
        "rounded-md",
        "border",
        "border-border/70",
        "object-contain",
      );
    } else {
      const span = doc.createElement("span");
      span.className = "inline-block text-xs text-muted-foreground";
      span.textContent = img.getAttribute("alt") || rawPath;
      img.replaceWith(span);
    }
  }
  return doc.body.innerHTML;
}

/** Render an assistant message to sanitized HTML (async — Comark decouples
 *  parse from render, so the renderer returns a promise). `[@citekey]`
 *  groups become the wiki's library citation marks; the plugin is made per
 *  message so reference numbers start at 1 for each message. */
export async function renderAgentMarkdown(
  text: string,
  options?: {
    resolveImageUrl?: (rawPath: string, version?: string) => string | null;
    version?: string;
    enableLocalImages?: boolean;
    enableImageLinkPreviews?: boolean;
  },
): Promise<string> {
  const enableLocal = options?.enableLocalImages ?? true;
  const expandLinks = (options?.enableImageLinkPreviews ?? true) && enableLocal;
  const expanded = expandLinks ? expandLocalImageLinkPreviews(text) : text;
  const html = await renderHtml(expanded, {
    plugins: [...comarkBasePlugins, fileLinkPlugin, wikilinkPlugin(true), createCitationPlugin()],
    components: comarkBaseComponents,
  });
  const sanitized = sanitizeAgentHtml(html);
  return hydrateLocalImagesInHtml(sanitized, options?.resolveImageUrl, options?.version, enableLocal);
}

/** While `streaming`, re-parse at most this often (ms); each token still
 *  re-runs the effect, but only the latest text gets parsed. Non-streaming
 *  renders (history loads, edits) parse immediately. */
const STREAM_PARSE_INTERVAL = 100;

/**
 * Stream-friendly hook: keeps the last rendered HTML on screen while the
 * next frame renders, so streaming updates never blank the message.
 */
export function useAgentMarkdown(
  text: string,
  streaming = false,
  version?: string,
): string {
  const media = useContext(AgentMediaContext);
  const resolveImageUrl = media?.resolveImageUrl;
  const enableLocalImages = media?.enableLocalImages ?? true;
  const enableImageLinkPreviews = media?.enableImageLinkPreviews ?? true;
  const [html, setHtml] = useState("");
  const lastParse = useRef(0);
  useEffect(() => {
    let cancelled = false;
    const delay = streaming
      ? Math.max(0, STREAM_PARSE_INTERVAL - (Date.now() - lastParse.current))
      : 0;
    const timer = setTimeout(() => {
      if (cancelled) return;
      lastParse.current = Date.now();
      renderAgentMarkdown(text, {
        resolveImageUrl,
        version,
        enableLocalImages,
        enableImageLinkPreviews,
      }).then((next) => {
        if (!cancelled) setHtml(next);
      });
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [text, streaming, resolveImageUrl, version, enableLocalImages, enableImageLinkPreviews]);
  return html;
}

function MarkdownHtmlChunk({
  text,
  streaming,
  turnId,
  className,
}: {
  text: string;
  streaming: boolean;
  turnId?: string;
  className: string;
}) {
  const html = useAgentMarkdown(text, streaming, turnId);
  return (
    <AgentMarkdownBody
      html={html}
      turnId={turnId}
      className={`${className}${streaming && html ? " md-streaming" : ""}`}
    />
  );
}

/**
 * Full assistant Markdown renderer supporting inline local images, auto-previewed
 * image links, and standalone `::autonomics-visual` / `::orca-visual` HTML frames.
 */
export function AgentRichMarkdown({
  text,
  streaming = false,
  turnId,
  className,
}: {
  text: string;
  streaming?: boolean;
  turnId?: string;
  className: string;
}) {
  const media = useContext(AgentMediaContext);
  const segments = useMemo(() => splitVisualSegments(text), [text]);
  const hasVisuals = segments.some((seg) => seg.kind === "visual");

  if (!hasVisuals) {
    return (
      <MarkdownHtmlChunk
        text={text}
        streaming={streaming}
        turnId={turnId}
        className={className}
      />
    );
  }

  const enableInlineVisuals = media?.enableInlineVisuals ?? true;
  return (
    <div className="min-w-0 max-w-full">
      {segments.map((seg, idx) =>
        seg.kind === "visual" ? (
          enableInlineVisuals ? (
            <AgentVisualFrame
              key={`visual:${seg.directive.file}:${idx}`}
              sessionId={media?.sessionId}
              file={seg.directive.file}
              title={seg.directive.title}
              onOpenFile={media?.onOpenFile}
            />
          ) : (
            <p
              key={`visual-disabled:${seg.directive.file}:${idx}`}
              data-agent-visual-disabled={seg.directive.file}
              className="my-2 rounded-md border border-dashed border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs text-muted-foreground"
            >
              {seg.directive.title || seg.directive.file}
            </p>
          )
        ) : (
          <Fragment key={`md:${idx}`}>
            <MarkdownHtmlChunk
              text={seg.text}
              streaming={streaming && idx === segments.length - 1}
              turnId={turnId}
              className={className}
            />
          </Fragment>
        ),
      )}
    </div>
  );
}

/** Memoized individual top-level HTML block used while streaming so completed
 *  paragraphs/code blocks/tables keep their live DOM nodes untouched as new
 *  tokens append to the tail block. */
const MarkdownHtmlBlock = memo(function MarkdownHtmlBlock({
  html,
  resolveImageUrl,
  turnId,
  enableLocalImages,
}: {
  html: string;
  resolveImageUrl?: (rawPath: string, version?: string) => string | null;
  turnId?: string;
  enableLocalImages: boolean;
}) {
  const hydrated = useMemo(
    () => hydrateLocalImagesInHtml(html, resolveImageUrl, turnId, enableLocalImages),
    [html, resolveImageUrl, turnId, enableLocalImages],
  );
  return <div className="md-block" dangerouslySetInnerHTML={{ __html: hydrated }} />;
});

export const AgentMarkdownBody = memo(function AgentMarkdownBody({
  html,
  blocks,
  className,
  turnId,
}: {
  html: string;
  /** Optional per-block sanitized HTML chunks for incremental streaming DOM updates. */
  blocks?: readonly string[];
  className: string;
  turnId?: string;
}) {
  const resolveFileLink = useContext(AgentFileLinks);
  const media = useContext(AgentMediaContext);
  const enableLocalImages = media?.enableLocalImages ?? true;
  const useBlockMode = Boolean(blocks && blocks.length > 1);
  const hydratedHtml = useMemo(
    () =>
      useBlockMode
        ? html
        : hydrateLocalImagesInHtml(html, media?.resolveImageUrl, turnId, enableLocalImages),
    [useBlockMode, html, media?.resolveImageUrl, turnId, enableLocalImages],
  );
  const [selected, setSelected] = useState<{ anchor: HTMLAnchorElement; html: string }>();
  if (selected && selected.html !== hydratedHtml) setSelected(undefined);
  const anchor = selected?.anchor;
  const href = anchor?.dataset.agentFileLink ?? anchor?.getAttribute("href");
  const file = href
    ? resolveFileLink?.(href) ?? (anchor?.dataset.agentFileLink !== undefined ? { address: href } : undefined)
    : undefined;

  function activateTarget(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented) return;

    // 1. Click on an inline image opens the unified Turn Lightbox.
    const img = event.target instanceof Element ? event.target.closest("img") : null;
    if (img instanceof HTMLImageElement && event.currentTarget.contains(img)) {
      const src = img.getAttribute("src") ?? "";
      const rawPath = img.dataset.agentImageSrc ?? undefined;
      if (src && media?.onOpenImage) {
        event.preventDefault();
        media.onOpenImage({
          src,
          path: rawPath,
          alt: img.getAttribute("alt") || undefined,
          turnId,
        });
        return;
      }
    }

    // 2. Click on a link opens AgentLinkCard.
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(link instanceof HTMLAnchorElement) || !event.currentTarget.contains(link)) return;
    event.preventDefault();
    setSelected({ anchor: link, html: hydratedHtml });
  }

  return (
    <>
      {useBlockMode && blocks ? (
        <div
          className={className}
          onClick={activateTarget}
          onAuxClick={(event) => {
            if (event.button === 1) activateTarget(event);
          }}
        >
          {blocks.map((blockHtml, idx) => (
            <MarkdownHtmlBlock
              key={idx}
              html={blockHtml}
              resolveImageUrl={media?.resolveImageUrl}
              turnId={turnId}
              enableLocalImages={enableLocalImages}
            />
          ))}
        </div>
      ) : (
        <div
          className={className}
          onClick={activateTarget}
          onAuxClick={(event) => {
            if (event.button === 1) activateTarget(event);
          }}
          dangerouslySetInnerHTML={{ __html: hydratedHtml }}
        />
      )}
      {anchor && <AgentLinkCard anchor={anchor} file={file} onClose={() => setSelected(undefined)} />}
    </>
  );
});

// Re-export escapeHtml for tests/callers if needed.
export { escapeHtml };

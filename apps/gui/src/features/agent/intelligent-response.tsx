import { useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { createResponseParser, type ResponsePart } from "./intelligent-response-parser";
import { AgentMarkdownBody, AgentMediaContext } from "./agent-markdown";
import { AgentVisualFrame } from "./agent-visual-frame";
import { WikiDemoBlock } from "@/features/wiki/demo-attachment";

export function IntelligentResponse({
  text,
  streaming,
  turnId,
  fallback,
}: {
  text: string;
  streaming: boolean;
  turnId?: string;
  fallback: ReactNode;
}) {
  const { t } = useTranslation("agent");
  const media = useContext(AgentMediaContext);
  const enableLocalImages = media?.enableLocalImages ?? true;
  const expandImageLinks = (media?.enableImageLinkPreviews ?? true) && enableLocalImages;
  const enableInlineVisuals = media?.enableInlineVisuals ?? true;
  const parse = useMemo(createResponseParser, []);
  const [snapshot, setSnapshot] = useState<{
    source: string;
    expandImageLinks: boolean;
    parts: ResponsePart[];
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    // Coalesce token bursts into a frame, including Comark's unfinished fences.
    const frame = requestAnimationFrame(() => {
      void parse(text, streaming, { expandImageLinks }).then(parts => {
        if (!cancelled) setSnapshot({ source: text, expandImageLinks, parts });
      }).catch(error => {
        console.error("Response parsing failed", error);
        if (!cancelled) setSnapshot(null);
      });
    });
    return () => { cancelled = true; cancelAnimationFrame(frame); };
  }, [parse, text, streaming, expandImageLinks]);
  const parts =
    snapshot && snapshot.expandImageLinks === expandImageLinks && text.startsWith(snapshot.source)
      ? snapshot.parts
      : null;
  if (!parts) return fallback;
  return <div className="min-w-0 space-y-3">{parts.map((part, index) => {
    if (part.kind === "markdown") return <AgentMarkdownBody key={index} html={part.content} turnId={turnId} className={`md${streaming ? " md-streaming" : ""}`} />;
    if (part.kind === "visual") {
      if (!enableInlineVisuals) {
        return (
          <p
            key={`visual-disabled:${part.file}:${index}`}
            data-agent-visual-disabled={part.file}
            className="rounded-md border border-dashed border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs text-muted-foreground"
          >
            {t("media.visualDisabled", {
              title: part.title || part.file,
              defaultValue: `Inline visual hidden: ${part.title || part.file}`,
            })}
          </p>
        );
      }
      return (
        <AgentVisualFrame
          key={`visual:${part.file}:${index}`}
          sessionId={media?.sessionId}
          file={part.file}
          title={part.title}
          onOpenFile={media?.onOpenFile}
        />
      );
    }
    if (part.kind === "wiki-demo") return <WikiDemoBlock key={index} source={part.content} />;
    if (part.kind === "wiki-demo-pending") {
      return <p key={index} role="status" className="rounded-md border p-3 text-sm text-muted-foreground">{t("wiki:demo.loading")}</p>;
    }
    return (
      <details key={index} className="min-w-0 space-y-2 rounded-md border p-3 text-sm">
        <summary className="cursor-pointer text-muted-foreground">{t("legacyVisualizationSource.legacySource")}</summary>
        <pre className="whitespace-pre-wrap break-words text-xs">{part.content}</pre>
      </details>
    );
  })}</div>;
}

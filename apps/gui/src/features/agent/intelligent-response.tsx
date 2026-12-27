import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { createResponseParser, type ResponsePart } from "./intelligent-response-parser";
import { AgentMarkdownBody, AgentMediaContext } from "./agent-markdown";
import { AgentVisualFrame } from "./agent-visual-frame";
import { WikiDemoBlock } from "@/features/wiki/demo-attachment";

/** Minimum interval (ms) between streaming Markdown parses; keeps long
 *  responses responsive while non-streaming (settled) renders flush immediately. */
const STREAM_PARSE_INTERVAL_MS = 100;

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

  const latestRef = useRef({ text, streaming, expandImageLinks });
  latestRef.current = { text, streaming, expandImageLinks };
  const lastParseAtRef = useRef(0);
  const inFlightRef = useRef(false);
  const needsRerunRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      timerRef.current = null;
      rafRef.current = null;
    };
  }, []);

  useEffect(() => {
    const cancelScheduled = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    const runParse = () => {
      if (unmountedRef.current) return;
      if (inFlightRef.current) {
        needsRerunRef.current = true;
        return;
      }
      const target = latestRef.current;
      inFlightRef.current = true;
      needsRerunRef.current = false;
      lastParseAtRef.current = Date.now();
      void parse(target.text, target.streaming, { expandImageLinks: target.expandImageLinks })
        .then((parts) => {
          if (unmountedRef.current) return;
          setSnapshot({
            source: target.text,
            expandImageLinks: target.expandImageLinks,
            parts,
          });
        })
        .catch((error) => {
          console.error("Response parsing failed", error);
          if (!unmountedRef.current) setSnapshot(null);
        })
        .finally(() => {
          inFlightRef.current = false;
          if (unmountedRef.current) return;
          const latest = latestRef.current;
          const changed =
            needsRerunRef.current ||
            latest.text !== target.text ||
            latest.streaming !== target.streaming ||
            latest.expandImageLinks !== target.expandImageLinks;
          if (changed) {
            scheduleParse(latest.streaming);
          }
        });
    };

    const scheduleParse = (isStreaming: boolean) => {
      if (unmountedRef.current) return;
      if (inFlightRef.current) {
        needsRerunRef.current = true;
        return;
      }
      cancelScheduled();
      const elapsed = Date.now() - lastParseAtRef.current;
      const delay = isStreaming && lastParseAtRef.current > 0
        ? Math.max(0, STREAM_PARSE_INTERVAL_MS - elapsed)
        : 0;
      if (delay > 0) {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          rafRef.current = requestAnimationFrame(() => {
            rafRef.current = null;
            runParse();
          });
        }, delay);
      } else {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          runParse();
        });
      }
    };

    scheduleParse(streaming);
    return () => {
      // Do not cancel an in-flight parse so completed blocks still commit;
      // only clear pending timers when transitioning to non-streaming.
      if (!streaming) cancelScheduled();
    };
  }, [parse, text, streaming, expandImageLinks]);

  const parts =
    snapshot && snapshot.expandImageLinks === expandImageLinks && text.startsWith(snapshot.source)
      ? snapshot.parts
      : null;
  if (!parts) return fallback;
  return <div className="min-w-0 space-y-3">{parts.map((part, index) => {
    const isLastMarkdown = streaming && index === parts.length - 1;
    if (part.kind === "markdown") {
      return (
        <AgentMarkdownBody
          key={index}
          html={part.content}
          blocks={part.blocks}
          turnId={turnId}
          className={`md${isLastMarkdown ? " md-streaming" : ""}`}
        />
      );
    }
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

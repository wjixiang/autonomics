/**
 * Turn-level image gallery (`TurnMediaStrip`) and unified lightbox (`TurnImageLightbox`).
 *
 * Renders non-inlined images produced during a turn directly in the turn result
 * area (outside collapsed trace/work panels), and opens Autonomics' existing
 * `ImageMarkupDialog` on click so users can inspect, zoom, navigate all images
 * in the turn, or draw annotations directly back into the next prompt.
 */
import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, Eye, ExternalLink, ImageOff, Maximize2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ImageMarkupDialog } from "@/components/image-markup/image-markup-dialog";
import { Button } from "@/components/ui/button";
import { gatewayBinaryRequest, webApiPath } from "@/gateway";
import { cn } from "@/lib/utils";
import type { ChatImageOrigin, ChatImageRef } from "@/types";
import type { TurnMediaSummary } from "./turn-media";

const INITIAL_MAX_TILES = 6;

function toRenderableUrl(src: string): string {
  if (/^(?:https?|data|blob):/i.test(src)) return src;
  if (src.startsWith("/api/")) return src;
  return webApiPath(src);
}

function originLabel(origin: ChatImageOrigin, t: ReturnType<typeof useTranslation<"agent">>["t"]): string {
  switch (origin) {
    case "generated":
      return t("media.originGenerated", { defaultValue: "Generated" });
    case "tool_output":
      return t("media.originToolOutput", { defaultValue: "Tool output" });
    case "workspace_created":
      return t("media.originWorkspaceCreated", { defaultValue: "Output file" });
    case "markdown":
      return t("media.originMarkdown", { defaultValue: "Inline" });
    case "viewed":
      return t("media.originViewed", { defaultValue: "Viewed" });
  }
}

function imageDisplayTitle(img: ChatImageRef): string {
  if (img.alt?.trim()) return img.alt.trim();
  if (img.path?.trim()) return img.path.split(/[\\/]/).pop() ?? img.path;
  return "Image";
}

function MediaTile({
  image,
  single,
  onOpen,
  onOpenFile,
}: {
  image: ChatImageRef;
  single: boolean;
  onOpen: () => void;
  onOpenFile?: (path: string) => void;
}) {
  const { t } = useTranslation("agent");
  const [failed, setFailed] = useState(false);
  const url = toRenderableUrl(image.src);
  const title = imageDisplayTitle(image);
  const badge = originLabel(image.origin, t);

  useEffect(() => {
    setFailed(false);
  }, [url]);

  if (failed) {
    return (
      <div
        data-turn-media-tile={image.key}
        className={cn(
          "flex flex-col items-center justify-center gap-1.5 rounded-lg border border-border/60 bg-muted/25 px-3 py-5 text-center text-xs text-muted-foreground",
          single ? "max-w-sm" : "aspect-[4/3] w-full",
        )}
      >
        <ImageOff className="size-4 opacity-70" aria-hidden />
        <span className="max-w-full truncate font-medium">{title}</span>
        {image.path && onOpenFile && (
          <button
            type="button"
            onClick={() => onOpenFile(image.path!)}
            className="text-[11px] underline hover:text-foreground"
          >
            {t("media.openFile", { defaultValue: "Open file" })}
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      data-turn-media-tile={image.key}
      className={cn(
        "group/tile relative overflow-hidden rounded-lg border border-border/70 bg-muted/20 transition-colors hover:border-ring/70",
        single ? "inline-block max-w-full" : "aspect-[4/3] w-full",
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${t("media.inspectImage", { defaultValue: "Inspect image" })}: ${title}`}
        title={image.path ?? title}
        className={cn(
          "block cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          single ? "max-w-full" : "size-full",
        )}
      >
        <img
          src={url}
          alt={title}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          className={cn(
            "block",
            single
              ? "max-h-96 w-auto max-w-full object-contain"
              : "size-full object-cover object-center",
          )}
        />
      </button>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-1.5 bg-gradient-to-t from-black/65 via-black/30 to-transparent px-2 py-1.5 text-[11px] text-white opacity-0 transition-opacity group-hover/tile:opacity-100 group-focus-within/tile:opacity-100">
        <span className="min-w-0 truncate font-medium">{title}</span>
        <span className="shrink-0 rounded bg-white/15 px-1.5 py-0.5 text-[10px] backdrop-blur-xs">
          {badge}
        </span>
      </div>

      <div className="absolute top-1.5 right-1.5 flex items-center gap-1 opacity-0 transition-opacity group-hover/tile:opacity-100 group-focus-within/tile:opacity-100">
        {image.path && onOpenFile && (
          <Button
            type="button"
            variant="secondary"
            size="icon-xs"
            aria-label={t("media.openFile", { defaultValue: "Open file" })}
            title={t("media.openFile", { defaultValue: "Open file" })}
            onClick={(e) => {
              e.stopPropagation();
              onOpenFile(image.path!);
            }}
            className="size-6 bg-background/85 backdrop-blur-xs hover:bg-background"
          >
            <ExternalLink className="size-3" />
          </Button>
        )}
        <Button
          type="button"
          variant="secondary"
          size="icon-xs"
          aria-label={t("media.inspectImage", { defaultValue: "Inspect image" })}
          title={t("media.inspectImage", { defaultValue: "Inspect image" })}
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
          className="size-6 bg-background/85 backdrop-blur-xs hover:bg-background"
        >
          <Maximize2 className="size-3" />
        </Button>
      </div>
    </div>
  );
}

export function TurnMediaStrip({
  summary,
  onSelectImage,
  onOpenFile,
}: {
  summary: TurnMediaSummary;
  onSelectImage: (images: ChatImageRef[], index: number) => void;
  onOpenFile?: (path: string) => void;
}) {
  const { t } = useTranslation("agent");
  const [showAll, setShowAll] = useState(false);
  const [showViewed, setShowViewed] = useState(false);

  const { surfacedImages, viewedImages, allTurnImages } = summary;
  if (surfacedImages.length === 0 && viewedImages.length === 0) return null;

  const openInTurnGallery = (img: ChatImageRef) => {
    const idx = allTurnImages.findIndex((candidate) => candidate.key === img.key);
    onSelectImage(allTurnImages, idx >= 0 ? idx : 0);
  };

  const single = surfacedImages.length === 1;
  const truncated = !showAll && surfacedImages.length > INITIAL_MAX_TILES;
  const visible = truncated ? surfacedImages.slice(0, INITIAL_MAX_TILES) : surfacedImages;
  const gridClass =
    surfacedImages.length === 1
      ? "flex flex-wrap items-start gap-2"
      : surfacedImages.length === 2
        ? "grid grid-cols-2 gap-2"
        : "grid grid-cols-2 gap-2 sm:grid-cols-3";

  return (
    <div data-turn-media-strip={summary.turnKey} className="mt-2 space-y-2">
      {visible.length > 0 && (
        <div className={gridClass}>
          {visible.map((img) => (
            <MediaTile
              key={img.key}
              image={img}
              single={single}
              onOpen={() => openInTurnGallery(img)}
              onOpenFile={onOpenFile}
            />
          ))}
          {truncated && (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="flex aspect-[4/3] w-full items-center justify-center rounded-lg border border-dashed border-border bg-muted/20 text-xs font-medium text-muted-foreground transition-colors hover:border-ring hover:text-foreground"
            >
              +{surfacedImages.length - INITIAL_MAX_TILES}
            </button>
          )}
        </div>
      )}

      {viewedImages.length > 0 && (
        <div className="w-full rounded-lg border border-border/70 bg-muted/35 text-xs">
          <button
            type="button"
            onClick={() => setShowViewed((open) => !open)}
            aria-expanded={showViewed}
            className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left font-medium text-foreground transition-colors hover:bg-muted/50"
          >
            <Eye className="size-3.5 shrink-0 text-primary" aria-hidden />
            <span>
              {t("media.viewedImagesCount", {
                count: viewedImages.length,
                defaultValue: `Viewed ${viewedImages.length} image${viewedImages.length > 1 ? "s" : ""}`,
              })}
            </span>
            <span className="ml-auto shrink-0 text-[11px] font-normal text-primary">
              {showViewed ? t("media.collapseViewedImages") : t("media.expandViewedImages")}
            </span>
          </button>
          {showViewed && (
            <div className="grid grid-cols-2 gap-2 px-3 pb-2 sm:grid-cols-3">
              {viewedImages.map((img) => (
                <MediaTile
                  key={img.key}
                  image={img}
                  single={false}
                  onOpen={() => openInTurnGallery(img)}
                  onOpenFile={onOpenFile}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Unified Turn Lightbox backed by `ImageMarkupDialog`.
 * Loads raw image bytes through `gatewayBinaryRequest` so zoom, canvas markup,
 * and sending annotated feedback back to the next prompt all work seamlessly.
 */
export function TurnImageLightbox({
  images,
  index,
  onIndexChange,
  onClose,
  onOpenFile,
}: {
  images: ChatImageRef[];
  index: number;
  onIndexChange: (next: number) => void;
  onClose: () => void;
  onOpenFile?: (path: string) => void;
}) {
  const { t } = useTranslation("agent");
  const safeIndex = Math.max(0, Math.min(index, images.length - 1));
  const current = images[safeIndex];
  const [loaded, setLoaded] = useState<{ key: string; bytes: Uint8Array; contentType: string } | null>(null);

  const isGatewayPath = Boolean(
    current && !/^(?:https?|data|blob):/i.test(current.src),
  );

  useEffect(() => {
    if (!current || !isGatewayPath) {
      setLoaded(null);
      return;
    }
    const controller = new AbortController();
    const apiPath = current.src.startsWith("/api/v1/")
      ? current.src.slice("/api/v1".length)
      : current.src;
    void gatewayBinaryRequest("GET", apiPath, undefined, controller.signal)
      .then(async (res) => {
        const contentType = res.headers.get("content-type") ?? current.mimeType ?? "image/png";
        const buf = new Uint8Array(await res.arrayBuffer());
        if (!controller.signal.aborted) {
          setLoaded({ key: current.key, bytes: buf, contentType });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoaded(null);
      });
    return () => controller.abort();
  }, [current, isGatewayPath]);

  // Arrow-key navigation across images in the turn.
  useEffect(() => {
    if (images.length <= 1) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onIndexChange((safeIndex - 1 + images.length) % images.length);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onIndexChange((safeIndex + 1) % images.length);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [images.length, safeIndex, onIndexChange]);

  const description = useMemo(() => {
    if (!current) return "";
    const parts = [originLabel(current.origin, t)];
    if (current.path) parts.push(current.path);
    if (images.length > 1) parts.push(`${safeIndex + 1} / ${images.length}`);
    return parts.join(" · ");
  }, [current, images.length, safeIndex, t]);

  if (!current) return null;

  // Do not copy inline image data or signed URLs into the tray metadata.
  const source = current.path || (current.key.startsWith("media:") ? current.key : imageDisplayTitle(current));
  const activeBytes = loaded?.key === current.key ? loaded.bytes : undefined;
  const activeMime = loaded?.key === current.key ? loaded.contentType : current.mimeType;
  const fallbackSrc = !isGatewayPath ? current.src : activeBytes ? undefined : toRenderableUrl(current.src);

  const footer =
    images.length > 1 || (current.path && onOpenFile) ? (
      <footer className="flex shrink-0 items-center justify-between gap-2 border-t bg-muted/20 px-3 py-2">
        <div className="flex items-center gap-2">
          {images.length > 1 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onIndexChange((safeIndex - 1 + images.length) % images.length)}
            >
              <ChevronLeft className="size-4" />
              {t("media.previous", { defaultValue: "Previous" })}
            </Button>
          )}
        </div>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          {images.length > 1 && (
            <span className="font-medium tabular-nums">
              {safeIndex + 1} / {images.length}
            </span>
          )}
          {current.path && onOpenFile && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenFile(current.path!);
              }}
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
            >
              <ExternalLink className="size-3" />
              {t("media.openFile", { defaultValue: "Open file" })}
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          {images.length > 1 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onIndexChange((safeIndex + 1) % images.length)}
            >
              {t("media.next", { defaultValue: "Next" })}
              <ChevronRight className="size-4" />
            </Button>
          )}
        </div>
      </footer>
    ) : null;

  return (
    <ImageMarkupDialog
      key={current.key}
      onClose={onClose}
      title={imageDisplayTitle(current)}
      alt={imageDisplayTitle(current)}
      description={description}
      contextSource={{ source, location: { uri: source, origin: current.origin, messageId: current.sourceMessageId } }}
      bytes={activeBytes}
      contentType={activeMime}
      src={fallbackSrc}
      wheelZoom
      testId="turn-image-lightbox"
      footer={footer}
    />
  );
}

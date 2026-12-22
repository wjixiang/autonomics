/**
 * Sandboxed inline HTML visual frame (Phase 2, inspired by Orca's `::orca-visual`).
 *
 * Fetches resolved HTML from `GET /acp/sessions/{id}/visual/{file}` (where the Rust
 * backend has already validated and inlined any local images into `data:` URIs),
 * wraps it in a dual-mode Content-Security-Policy (pages referencing local images
 * cannot execute arbitrary scripts or contact CDNs), syncs Autonomics theme tokens
 * live, and auto-fits iframe height via a nonce-authenticated `postMessage` bridge.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { gatewayRequest } from "@/gateway";
import { Button } from "@/components/ui/button";

export type ResolvedSessionVisual = {
  file: string;
  path: string;
  html: string;
  revision: string;
  has_local_images: boolean;
  static_links: string[];
};

const VISUAL_CDN_ORIGINS = [
  "https://cdn.jsdelivr.net",
  "https://unpkg.com",
  "https://cdnjs.cloudflare.com",
  "https://esm.sh",
  "https://fonts.googleapis.com",
  "https://fonts.gstatic.com",
];

const THEME_TOKENS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--border",
  "--input",
  "--ring",
  "--radius",
  "--font-sans",
  "--font-mono",
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
] as const;

const MIN_FRAME_HEIGHT = 80;
const MAX_FRAME_HEIGHT = 2_400;
const RETRY_DELAYS_MS = [1_200, 3_500];

const heightCache = new Map<string, number>();

function randomToken(bytes = 16): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function readHostTheme(): { colorScheme: "dark" | "light"; css: string } {
  const root = document.documentElement;
  const dark =
    root.classList.contains("dark") ||
    getComputedStyle(root).colorScheme.includes("dark");
  const computed = getComputedStyle(root);
  const declarations: string[] = [`color-scheme:${dark ? "dark" : "light"}`];
  for (const token of THEME_TOKENS) {
    const raw = computed.getPropertyValue(token).replace(/[{}<>;\\]/g, "").trim();
    if (raw) declarations.push(`${token}:${raw}`);
  }
  return {
    colorScheme: dark ? "dark" : "light",
    css: `:root{${declarations.join(";")}}`,
  };
}

function buildVisualCsp(allowExternalOrigins: boolean, bridgeNonce: string): string {
  const cdnList = VISUAL_CDN_ORIGINS.join(" ");
  const scriptSrc = allowExternalOrigins
    ? `'unsafe-inline' data: blob: ${cdnList}`
    : `'nonce-${bridgeNonce}'`;
  const styleSrc = allowExternalOrigins
    ? `'unsafe-inline' data: blob: ${cdnList}`
    : `'unsafe-inline' data: blob:`;
  const mediaSrc = allowExternalOrigins
    ? `data: blob: ${cdnList}`
    : `data: blob:`;
  return [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    `style-src ${styleSrc}`,
    `font-src ${mediaSrc}`,
    `img-src ${mediaSrc}`,
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "media-src 'none'",
    "manifest-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

function buildBridgeScript(channel: string): string {
  return `(function(){
'use strict';
var cs=document.currentScript;
if(cs){cs.removeAttribute('nonce');try{cs.nonce='';}catch(_){}}
var C=${JSON.stringify({ channel, size: "autonomics-visual-size", link: "autonomics-visual-link", theme: "autonomics-visual-theme" })};
var host=window.parent;
function send(msg){msg.channel=C.channel;try{host.postMessage(msg,'*');}catch(_){}}
try{window.open=function(){return null;};}catch(_){}
['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection'].forEach(function(n){
  try{Object.defineProperty(window,n,{value:undefined,writable:false,configurable:false});}catch(_){}
});
if(window.navigation&&typeof window.navigation.addEventListener==='function'){
  window.navigation.addEventListener('navigate',function(e){if(!e.hashChange&&e.cancelable)e.preventDefault();});
}
document.addEventListener('click',function(e){
  var el=e.target;
  while(el&&el.nodeType!==1)el=el.parentNode;
  var a=el&&el.closest?el.closest('a[href]'):null;
  if(!a)return;
  var href=a.getAttribute('href')||'';
  if(href.charAt(0)==='#')return;
  e.preventDefault();
  if(!e.isTrusted)return;
  try{
    var u=new URL(href,document.baseURI);
    if(u.protocol==='http:'||u.protocol==='https:')send({type:C.link,url:u.href});
  }catch(_){}
},true);
document.addEventListener('submit',function(e){e.preventDefault();},true);
var themeStyle=document.getElementById('autonomics-visual-theme');
window.addEventListener('message',function(e){
  var d=e.data;
  if(e.source!==host||!d||d.channel!==C.channel)return;
  if(d.type===C.theme&&typeof d.css==='string'&&themeStyle){
    themeStyle.textContent=d.css;
    document.documentElement.classList.toggle('dark',d.colorScheme==='dark');
  }
});
var reported=-1,pending=false,growStreak=0,lastDelta=0,lastGrowAt=0,locked=false;
function measure(){
  pending=false;
  var h=document.documentElement.getBoundingClientRect().height;
  var body=document.body;
  if(body&&body.scrollHeight>body.clientHeight)h+=body.scrollHeight-body.clientHeight;
  h=Math.ceil(h);
  if(h<=0||h===reported)return;
  if(reported>0&&h>reported){
    if(locked)return;
    var delta=h-reported,now=performance.now();
    growStreak=(delta<=64&&Math.abs(delta-lastDelta)<=2&&now-lastGrowAt<500)?growStreak+1:0;
    lastDelta=delta;lastGrowAt=now;
    if(growStreak>=10){locked=true;return;}
  }else{growStreak=0;}
  reported=h;
  send({type:C.size,height:h});
}
function schedule(){if(pending)return;pending=true;requestAnimationFrame(measure);}
if(typeof ResizeObserver==='function'){
  var ro=new ResizeObserver(schedule);
  ro.observe(document.documentElement);
  document.addEventListener('DOMContentLoaded',function(){if(document.body)ro.observe(document.body);schedule();});
}
if(typeof MutationObserver==='function'){
  document.addEventListener('DOMContentLoaded',function(){
    if(!document.body)return;
    new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true,attributes:true});
  });
}
window.addEventListener('load',schedule);
setTimeout(schedule,60);
})();`;
}

function buildSrcDoc(params: {
  html: string;
  channel: string;
  allowExternalOrigins: boolean;
  theme: { colorScheme: "dark" | "light"; css: string };
}): string {
  const bridgeNonce = randomToken(16);
  const csp = buildVisualCsp(params.allowExternalOrigins, bridgeNonce);
  const baseCss =
    "html{background:var(--background,#fff);color:var(--foreground,#171717);font-family:var(--font-sans,system-ui,-apple-system,sans-serif);font-size:14px;line-height:1.5;scrollbar-width:none}" +
    "html::-webkit-scrollbar{display:none}body{margin:0}code,pre,kbd,samp{font-family:var(--font-mono,monospace)}";
  const headInject = [
    `<meta http-equiv="Content-Security-Policy" content="${csp.replaceAll('"', "&quot;")}">`,
    `<style id="autonomics-visual-theme">${params.theme.css}</style>`,
    `<style id="autonomics-visual-base">${baseCss}</style>`,
    `<script nonce="${bridgeNonce}">${buildBridgeScript(params.channel)}</script>`,
  ].join("");

  const raw = params.html;
  const headMatch = /<head[^>]*>/i.exec(raw);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return `${raw.slice(0, idx)}${headInject}${raw.slice(idx)}`;
  }
  const htmlMatch = /<html[^>]*>/i.exec(raw);
  if (htmlMatch) {
    const idx = htmlMatch.index + htmlMatch[0].length;
    return `${raw.slice(0, idx)}<head>${headInject}</head>${raw.slice(idx)}`;
  }
  return `<!doctype html><html class="${params.theme.colorScheme}"><head><meta charset="utf-8">${headInject}</head><body>${raw}</body></html>`;
}

export function AgentVisualFrame({
  sessionId,
  file,
  title,
  onOpenFile,
}: {
  sessionId?: string;
  file: string;
  title?: string | null;
  onOpenFile?: (path: string) => void;
}) {
  const { t } = useTranslation("agent");
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; visual: ResolvedSessionVisual }
    | { status: "error"; message: string }
  >({ status: "loading" });

  useEffect(() => {
    if (!sessionId) {
      setState({ status: "error", message: "No active session" });
      return;
    }
    let cancelled = false;
    const load = async () => {
      setState((prev) => (prev.status === "ready" ? prev : { status: "loading" }));
      for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
        try {
          const visual = (await gatewayRequest(
            "GET",
            `/acp/sessions/${encodeURIComponent(sessionId)}/visual/${encodeURIComponent(file)}`,
          )) as ResolvedSessionVisual;
          if (!cancelled) setState({ status: "ready", visual });
          return;
        } catch (err) {
          if (cancelled) return;
          const delay = RETRY_DELAYS_MS[attempt];
          if (delay !== undefined) {
            await new Promise((resolve) => window.setTimeout(resolve, delay));
            continue;
          }
          setState({
            status: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [sessionId, file, reloadKey]);

  const visual = state.status === "ready" ? state.visual : null;
  const allowExternal = visual ? !visual.has_local_images : false;
  const staticLinkSet = useMemo(
    () => new Set(visual?.static_links ?? []),
    [visual?.static_links],
  );

  const [height, setHeight] = useState(() =>
    visual ? heightCache.get(visual.revision) ?? 180 : 180,
  );

  const bundle = useMemo(() => {
    if (!visual) return null;
    const channel = randomToken(12);
    const theme = readHostTheme();
    return {
      channel,
      srcDoc: buildSrcDoc({
        html: visual.html,
        channel,
        allowExternalOrigins: allowExternal,
        theme,
      }),
      colorScheme: theme.colorScheme,
    };
  }, [visual, allowExternal]);

  // Listen for auto-size and link clicks from our specific iframe channel.
  useEffect(() => {
    if (!bundle || !visual) return;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.channel !== bundle.channel) return;
      if (data.type === "autonomics-visual-size" && typeof data.height === "number") {
        const clamped = Math.max(
          MIN_FRAME_HEIGHT,
          Math.min(MAX_FRAME_HEIGHT, Math.ceil(data.height)),
        );
        heightCache.set(visual.revision, clamped);
        setHeight(clamped);
      } else if (data.type === "autonomics-visual-link" && typeof data.url === "string") {
        if (!allowExternal && !staticLinkSet.has(data.url)) return;
        window.open(data.url, "_blank", "noopener,noreferrer");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bundle, visual, allowExternal, staticLinkSet]);

  // Sync theme changes live into the iframe.
  useEffect(() => {
    if (!bundle) return;
    const pushTheme = () => {
      const theme = readHostTheme();
      iframeRef.current?.contentWindow?.postMessage(
        {
          channel: bundle.channel,
          type: "autonomics-visual-theme",
          css: theme.css,
          colorScheme: theme.colorScheme,
        },
        "*",
      );
    };
    const observer = new MutationObserver(pushTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    return () => observer.disconnect();
  }, [bundle]);

  if (state.status === "loading") {
    return (
      <div
        role="status"
        data-agent-visual-loading={file}
        className="my-2 flex h-36 w-full items-center justify-center rounded-lg border border-border/60 bg-muted/30 text-xs text-muted-foreground"
      >
        {t("media.loadingVisual", { defaultValue: "Loading visual…" })}
      </div>
    );
  }

  if (state.status === "error" || !bundle || !visual) {
    return (
      <div
        data-agent-visual-error={file}
        className="my-2 flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
      >
        <span className="truncate">
          {t("media.visualUnavailable", { defaultValue: "Visualization unavailable" })}: {title || file}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          title={t("media.retry", { defaultValue: "Retry" })}
          onClick={() => setReloadKey((k) => k + 1)}
        >
          <RefreshCw className="size-3.5" />
        </Button>
      </div>
    );
  }

  const label = title?.trim() || file;

  return (
    <div
      data-agent-visual-frame={file}
      className="group/visual relative my-3 w-full overflow-hidden rounded-lg border border-border/60 bg-background/60"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/40 bg-muted/25 px-2.5 py-1 text-xs text-muted-foreground">
        <span className="min-w-0 truncate font-medium text-foreground/80" title={label}>
          {label}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("media.reloadVisual", { defaultValue: "Reload visual" })}
            title={t("media.reloadVisual", { defaultValue: "Reload visual" })}
            onClick={() => setReloadKey((k) => k + 1)}
          >
            <RefreshCw className="size-3" />
          </Button>
          {onOpenFile && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("media.openVisualSource", { defaultValue: "Open source file" })}
              title={t("media.openVisualSource", { defaultValue: "Open source file" })}
              onClick={() => onOpenFile(visual.path)}
            >
              <ExternalLink className="size-3" />
            </Button>
          )}
        </div>
      </div>
      <div className="w-full" style={{ height }}>
        <iframe
          ref={iframeRef}
          key={bundle.channel}
          title={label}
          srcDoc={bundle.srcDoc}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          className="block size-full border-0 bg-transparent"
          style={{ colorScheme: bundle.colorScheme }}
        />
      </div>
    </div>
  );
}

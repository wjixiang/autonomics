import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Download } from "lucide-react";
import { toast } from "sonner";
import { gatewayRequest } from "@/gateway";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { openAcpSessionTab, openAcpSkillBrowser } from "./acp-store";
import { AcpSkillInspection } from "./acp-skill-inspection";
import { exportSessionSkillLock } from "./acp-skill-portability";
import type { InstallSkillScope, SkillInventoryItem } from "./acp-types";

type Evidence = {
  session_id: string;
  session_title: string;
  cwd?: string;
  harness_id: string;
  preset?: string | null;
  turn_id: string;
  created_at: number;
  name: string;
  kind: "recommended" | "read" | "invoked" | "explicit";
  recommended: boolean;
  explicit: boolean;
  read: boolean;
  reported: boolean;
  scanned: boolean;
  muted: boolean;
  reason: string;
  installation_id?: string | null;
  revision?: string | null;
  scope?: InstallSkillScope | null;
  source?: SkillInventoryItem["source"] | null;
  version?: string | null;
  commit?: string | null;
  digest?: string | null;
};

function hasPortableRead(event: Evidence) {
  return Boolean(event.digest && !(event.source && "system" in event.source));
}

function useHistory(query: string, latestEvent?: number) {
  const [items, setItems] = useState<Evidence[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    setItems(undefined);
    setError("");
    void gatewayRequest("GET", "/acp/skills/history?" + query, undefined, { signal: abort.signal })
      .then((events: Evidence[]) => { if (!abort.signal.aborted) setItems(events); })
      .catch(cause => { if (!abort.signal.aborted) setError(String(cause)); });
    return () => abort.abort();
  }, [query, latestEvent]);
  return { items, setItems, error };
}

function EvidenceSummary({ event }: { event: Evidence }) {
  const { t } = useTranslation("acp");
  const status = [
    event.recommended && t("skillHistory.recommended"),
    event.explicit && t("skillHistory.explicit"),
    event.read ? t(event.kind === "invoked" ? "skillHistory.invoked" : "skillHistory.read")
      : t("skillHistory.unconfirmed"),
  ].filter(Boolean).join(" · ");
  return (
    <div className="space-y-1 break-words">
      <p className="font-medium">{status}</p>
      <p className="text-muted-foreground">
        {event.preset ?? event.harness_id} · {new Date(event.created_at).toLocaleString()}
      </p>
      {event.scope && <p className="break-all text-muted-foreground">
        {event.scope === "global" ? t("skillHistory.global") : event.scope.workspace.cwd}
        {event.source && "git_hub" in event.source && ` · ${event.source.git_hub.repo}`}
      </p>}
      {event.read && <p className="break-all font-mono" title={event.digest ?? undefined}>
        {event.digest ? [event.version, event.commit?.slice(0, 10), event.digest.slice(0, 12)].filter(Boolean).join(" · ")
          : t("skillHistory.versionUnknown")}
      </p>}
    </div>
  );
}

function RecentHistory({ item, onJump }: { item: SkillInventoryItem; onJump?: () => void }) {
  const { t } = useTranslation("acp");
  const { items, error } = useHistory(new URLSearchParams({ name: item.name }).toString());
  if (error) return <p role="alert" className="break-words text-destructive">{error}</p>;
  if (!items) return <p role="status">{t("skillHistory.loading")}</p>;
  const recent = items.filter(event => !event.installation_id || event.installation_id === item.installation_id);
  if (!recent.length) return <p className="text-muted-foreground">{t("skillHistory.empty")}</p>;
  return (
    <ul className="max-h-72 divide-y overflow-y-auto">
      {recent.map((event, index) => (
        <li key={index} className="space-y-1 py-2">
          <button type="button" className="inline-flex max-w-full items-center gap-1 text-primary hover:underline"
            onClick={() => { onJump?.(); openAcpSessionTab(event.session_id, event.session_title); }}>
            <span className="truncate">{event.session_title || event.session_id}</span>
            <ArrowUpRight aria-hidden className="size-3 shrink-0" />
          </button>
          <EvidenceSummary event={event} />
        </li>
      ))}
    </ul>
  );
}

export function AcpSkillHistory({ item, onJump }: { item: SkillInventoryItem; onJump?: () => void }) {
  const { t } = useTranslation("acp");
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="space-y-2" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{t("skillHistory.recent")}</summary>
      {expanded && <RecentHistory key={item.installation_id} item={item} onJump={onJump} />}
    </details>
  );
}

export function AcpSessionSkillHistory({ sessionId, onClose, latestEvent }: {
  sessionId: string;
  latestEvent?: number;
  onClose: () => void;
}) {
  const { t } = useTranslation("acp");
  const { items, error, setItems } = useHistory(new URLSearchParams({ session_id: sessionId }).toString(), latestEvent);
  const [pending, setPending] = useState(false);

  async function run(action: () => Promise<void>) {
    setPending(true);
    try {
      await action();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  async function toggle(event: Evidence) {
    const path = "/acp/sessions/" + encodeURIComponent(sessionId) + "/skills/" + encodeURIComponent(event.name);
    const { muted }: { muted: boolean } = await gatewayRequest("PUT", path, { muted: !event.muted });
    setItems(current => current?.map(item => item.name === event.name ? { ...item, muted } : item));
  }

  return (
    <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent className="w-full max-w-md gap-4 overflow-y-auto text-xs" data-testid="acp-session-skills">
        <SheetHeader className="border-b pb-3">
          <SheetTitle className="break-all text-base font-semibold tracking-normal text-foreground normal-case">
            {t("skillHistory.session")}
          </SheetTitle>
          <SheetDescription className="text-xs">{t("skillHistory.hint")}</SheetDescription>
        </SheetHeader>
        {error ? <p role="alert" className="break-words text-destructive">{error}</p>
          : !items ? <p role="status">{t("skillHistory.loading")}</p>
          : !items.length && <p className="text-muted-foreground">{t("skillHistory.empty")}</p>}
        {items?.map((event, index) => (
          <section key={index} className="space-y-2 border-b pb-4">
            <h3 className="text-sm font-semibold">
              <button type="button" className="inline-flex items-center gap-1 break-all text-left text-primary hover:underline"
                title={t("skills.browser.open")} onClick={() => {
                  if (event.source && "system" in event.source) {
                    openAcpSkillBrowser({ name: event.source.system.id, destination: "", bundled: true });
                  } else if (event.installation_id && event.scope === "global") {
                    openAcpSkillBrowser({ name: event.name, installationId: event.installation_id });
                  } else {
                    openAcpSkillBrowser({ name: event.name, ...(event.cwd && { cwd: event.cwd }), ...(event.preset && { preset: event.preset }) });
                  }
                  onClose();
                }}>
                {event.name}<ArrowUpRight aria-hidden className="size-3 shrink-0" />
              </button>
            </h3>
            <EvidenceSummary event={event} />
            {event.reason && <p>{t(event.reason === "name" ? "skillHistory.byName" : "skillHistory.byTask")}</p>}
            {(event.reported || event.scanned) && <p className="text-muted-foreground">
              {[event.reported && t("skillHistory.reported"), event.scanned && t("skillHistory.scanned")].filter(Boolean).join(" · ")}
            </p>}
            {event.scope === "global" && event.revision && <AcpSkillInspection item={{ name: event.name, operation_id: event.revision }} />}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={pending} onClick={() => void run(() => toggle(event))}>
                {t(event.muted ? "skillHistory.resume" : "skillHistory.mute")}
              </Button>
              {hasPortableRead(event) && <Button size="sm" variant="ghost" disabled={pending}
                onClick={() => void run(() => exportSessionSkillLock(sessionId, event.turn_id))}>
                <Download className="size-3.5" />{t("skillHistory.exportTurn")}
              </Button>}
            </div>
          </section>
        ))}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={pending || !items?.some(hasPortableRead)}
            onClick={() => void run(() => exportSessionSkillLock(sessionId))}>
            <Download className="size-3.5" />{t("skillHistory.export")}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}

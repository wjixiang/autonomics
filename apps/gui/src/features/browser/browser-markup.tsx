import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft } from "lucide-react";
import { ImageMarkupView, type MarkupHistory, type MarkupTarget } from "@/components/image-markup/image-markup-view";
import { Button } from "@/components/ui/button";

export type BrowserSnapshot = {
  url: string;
  title: string;
  profileId: string;
  bytes: Uint8Array;
  target?: MarkupTarget;
};

// The workbench unmounts a browser pane on tab switch. Keep only the last
// annotated capture per tab in memory, never in the persisted browser state.
type SnapshotDraft = BrowserSnapshot & { history?: MarkupHistory };
const drafts = new Map<string, SnapshotDraft>();

export function clearBrowserMarkup(tabId: string) {
  drafts.delete(tabId);
}

export function browserMarkup(tabId: string, url?: string, profileId?: string) {
  const saved = drafts.get(tabId);
  return saved && saved.url === url && saved.profileId === profileId ? saved : undefined;
}

export function BrowserMarkup({ tabId, snapshot, onClose }: {
  tabId: string;
  snapshot: SnapshotDraft;
  onClose: () => void;
}) {
  const { t } = useTranslation("context");
  const [editing, setEditing] = useState(false);
  const { title, url, bytes } = snapshot;
  return (
    <section className="flex h-full min-h-0 flex-col bg-background" aria-label="Browser" data-browser-tab-id={tabId}
      onKeyDown={event => {
        if (event.key === "Escape" && !editing) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}>
      <ImageMarkupView title={title || url} testId="browser-markup" bytes={bytes} contentType="image/png"
        initialMode="annotate" initialTarget={snapshot.history ? undefined : snapshot.target}
        initialHistory={snapshot.history} onEditingChange={setEditing}
        onHistoryChange={history => {
          if (history.marks.length) drafts.set(tabId, { ...snapshot, history });
          else drafts.delete(tabId);
        }}
        contextSource={{ source: url, location: { uri: url, pageUrl: url, capture: "viewport" } }}
        renderHeader={controls => (
          <header className="tab-header flex items-center gap-2 border-b px-2">
            <Button size="sm" variant="ghost" disabled={editing} onClick={onClose}><ArrowLeft />{t("browser.backToPage")}</Button>
            <span className="mr-auto truncate text-xs text-muted-foreground" title={url}>{t("browser.snapshot")} · {title || url}</span>
            {controls}
          </header>
        )} />
    </section>
  );
}

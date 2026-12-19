/**
 * Bottom panel for runtime events.
 */

import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useWorkbenchRuntime } from "../runtime-context";
import { setPanelVisible } from "../workbench-store";

function EventsView() {
  const { t } = useTranslation("workbench");
  const runtime = useWorkbenchRuntime();
  return (
    <ScrollArea className="min-h-0 flex-1" contentClassName="p-2 font-mono text-[11px]">
      {runtime.frameLog.map((entry, index) => (
        <div key={`${entry.seq}-${index}`} className="flex gap-2 py-px">
          <span className="shrink-0 text-muted-foreground/70">
            {new Date(entry.time).toLocaleTimeString()}
          </span>
          <Badge variant="outline">{entry.kind}</Badge>
          <span className="min-w-0 truncate">{entry.summary}</span>
        </div>
      ))}
      {!runtime.frameLog.length && (
        <div className="p-4 text-xs text-muted-foreground">{t("panel.eventsEmpty")}</div>
      )}
    </ScrollArea>
  );
}

export function BottomPanel() {
  const { t } = useTranslation("workbench");

  return (
    <section
      data-bottom-panel=""
      aria-label={t("bottomPanel.aria")}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <div className="flex h-8 shrink-0 items-center gap-1 border-b px-2">
        <h2 className="text-xs font-medium">{t("views.events")}</h2>
        <Button
          size="icon-xs"
          variant="ghost"
          className="ml-auto"
          aria-label={t("bottomPanel.collapse")}
          onClick={() => setPanelVisible(false)}
        >
          <X />
        </Button>
      </div>
      <EventsView />
    </section>
  );
}

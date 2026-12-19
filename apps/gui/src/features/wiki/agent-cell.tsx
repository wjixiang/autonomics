import { ExternalLink } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AgentArchiveList, AgentArchiveTranscript } from "@/app/workbench/parts/agent-archive";
import { openAgentEditor, openEditor } from "@/app/workbench/workbench-store";
import { Button } from "@/components/ui/button";
import type { AgentBody } from "./cell-kinds";

export function AgentCell({ body, editing, saving, fullscreen, onStartEdit, onCancelEdit, onBind }: {
  body: AgentBody | null;
  editing: boolean;
  saving: boolean;
  fullscreen?: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onBind: (next: AgentBody) => Promise<boolean>;
}) {
  const { t } = useTranslation(["workbench", "wiki", "acp"]);
  const path = body?.agent_path;
  if (editing) {
    return <div className="flex min-h-0 flex-1 flex-col" data-agent-cell-archive="">
      <div className="flex items-center justify-between border-b px-3 py-2 text-sm">
        <span>{t("workbench:archive.title")}</span>
        <Button type="button" size="xs" variant="ghost" onClick={onCancelEdit}>{t("wiki:agentCell.done")}</Button>
      </div>
      <AgentArchiveList disabled={saving} onSelect={(agent) => void onBind({ agent_id: agent.id, agent_path: agent.name })} />
    </div>;
  }
  if (!path) {
    return <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
      <p className="text-sm text-muted-foreground">{t("workbench:archive.emptyCard")}</p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onStartEdit}>{t("wiki:agentCell.selectExistingAction")}</Button>
        <Button type="button" size="sm" onClick={() => openEditor({ kind: "acp" })}>{t("workbench:commands.openAcp")}</Button>
      </div>
    </div>;
  }
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-agent-cell-archive="">
    <header className="flex items-center gap-2 border-b px-3 py-2 text-xs">
      <span className="min-w-0 flex-1 truncate" title={path}>{path}</span>
      <span className="shrink-0 text-muted-foreground">{t("workbench:archive.readOnly")}</span>
      <Button type="button" size="icon-xs" variant="ghost" aria-label={t("wiki:agentCell.openInTab")} onClick={() => openAgentEditor(path)}>
        <ExternalLink />
      </Button>
    </header>
    <AgentArchiveTranscript key={path} path={path} agentId={body.agent_id} autoHeight={!fullscreen} />
  </div>;
}

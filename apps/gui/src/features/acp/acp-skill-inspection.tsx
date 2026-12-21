import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { fetchAcpSkillInventory } from "./acp-api";
import type { SkillInventoryItem } from "./acp-types";

export function SkillTextPreview({ title, value, open }: {
  title: string;
  value: string | string[];
  open?: boolean;
}) {
  return (
    <details open={open}>
      <summary className="cursor-pointer font-medium">{title}</summary>
      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted/50 p-2 text-[11px]">
        {typeof value === "string" ? value : value.map((line, i) => (
          <span key={i} className={cn(line.startsWith("+") && "text-success", line.startsWith("-") && "text-destructive")}>
            {line}{"\n"}
          </span>
        ))}
      </pre>
    </details>
  );
}

function InstalledFiles({ item }: { item: Pick<SkillInventoryItem, "name" | "operation_id"> }) {
  const { t } = useTranslation("acp");
  const [details, setDetails] = useState<SkillInventoryItem | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    void fetchAcpSkillInventory(item.name, abort.signal).then(inventory => {
      if (abort.signal.aborted) return;
      const current = inventory.find(entry => entry.name === item.name && entry.operation_id === item.operation_id);
      if (current) setDetails(current);
      else setError(t("skills.system.changed"));
    }).catch(cause => {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => abort.abort();
  }, [item.name, item.operation_id, t]);

  if (error) return <p role="alert" className="break-words text-destructive">{error}</p>;
  if (!details) return <p role="status">{t("skills.library.inspecting")}</p>;
  if (!details.manifest && !details.files?.length && !details.local_diff?.length) {
    return <p className="text-muted-foreground">{t("skills.library.noFiles")}</p>;
  }
  return (
    <div className="space-y-2 border-l pl-3">
      {!!details.local_diff?.length &&
        <SkillTextPreview open title={t("skills.library.localChanges")} value={details.local_diff} />}
      {details.manifest && <SkillTextPreview title="SKILL.md" value={details.manifest} />}
      {!!details.files?.length && <SkillTextPreview title={t("skills.library.files", { count: details.files.length })}
        value={details.files.join("\n")} />}
    </div>
  );
}

export function AcpSkillInspection({ item }: { item: Pick<SkillInventoryItem, "name" | "operation_id"> }) {
  const { t } = useTranslation("acp");
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="space-y-2" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{t("skills.library.inspect")}</summary>
      {expanded && <InstalledFiles key={item.operation_id} item={item} />}
    </details>
  );
}

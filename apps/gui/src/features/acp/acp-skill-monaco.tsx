import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchAcpSkillFile } from "./acp-api";
import type { SkillInventoryItem } from "./acp-types";

const MonacoTextEditor = lazy(() => import("@/components/editor/monaco-text-editor")
  .then(module => ({ default: module.MonacoTextEditor })));

export function AcpSkillMonaco({ path, text, onChange, onSave }: {
  path: string;
  text: string;
  onChange?: (text: string) => void;
  onSave?: () => void;
}) {
  const { t } = useTranslation("acp");
  return (
    <Suspense fallback={<p className="p-3 text-muted-foreground" role="status">{t("skills.library.inspecting")}</p>}>
      <MonacoTextEditor path={path} initialText={text} ariaLabel={t("skills.studio.content")}
        readOnly={!onChange} onChange={onChange ?? (() => {})}
        onSave={onSave ?? (() => {})} onSelectionChange={() => {}} />
    </Suspense>
  );
}

function SkillFilePreview({ name, revision, path }: { name: string; revision?: string; path: string }) {
  const { t } = useTranslation("acp");
  const [content, setContent] = useState<string | null>();
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    fetchAcpSkillFile(name, revision, path, abort.signal).then(result => {
      if (!abort.signal.aborted) setContent(result.content);
    }).catch(cause => {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => abort.abort();
  }, [name, revision, path]);

  if (error) return <p role="alert" className="break-words p-4 text-xs text-destructive">{error}</p>;
  if (content === undefined) return <p role="status" className="p-4 text-xs text-muted-foreground">{t("skills.library.inspecting")}</p>;
  if (content === null) return <p className="p-4 text-xs text-muted-foreground">{t("skills.editor.binary")}</p>;
  return <AcpSkillMonaco path={path} text={content} />;
}

export function AcpInstalledSkillSource({ item, bundledName, previewManifest, file = "SKILL.md", onFileChange }: {
  item?: SkillInventoryItem;
  bundledName?: string;
  previewManifest?: string | null;
  file?: string | null;
  onFileChange?: (file: string | null) => void;
}) {
  const { t } = useTranslation("acp");
  const diff = item?.local_diff?.join("\n");
  const path = file ?? "SKILL.md";
  const manifest = item?.manifest ?? previewManifest;
  const name = item?.name ?? bundledName;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2 text-xs">
        <span title={path} className="min-w-0 truncate font-mono">{path}</span>
        {diff && onFileChange && <button type="button" aria-pressed={!file} className="shrink-0 rounded px-2 py-1 aria-pressed:bg-muted"
          onClick={() => onFileChange(file ? null : "SKILL.md")}>{t("skills.library.localChanges")}</button>}
        <span className="ml-auto shrink-0 text-muted-foreground">{t(item ? "skills.editor.installed" : "skills.system.preview")}</span>
      </div>
      {!file && diff ? <AcpSkillMonaco path="SKILL.diff" text={diff} />
        : path === "SKILL.md" && manifest != null ? <AcpSkillMonaco path={path} text={manifest} />
        : name && (path !== "SKILL.md" || !item) ? (
          <SkillFilePreview key={JSON.stringify([name, item?.operation_id, path])} name={name} revision={item?.operation_id} path={path} />
        ) : <p className="p-4 text-xs text-muted-foreground">{t("skills.library.noFiles")}</p>}
    </div>
  );
}

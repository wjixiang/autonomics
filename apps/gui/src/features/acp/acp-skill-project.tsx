import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, FileUp, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { applyAcpSkills } from "./acp-api";
import { SkillWarning, type useSkillAction } from "./acp-skill-action";
import {
  checkProjectSkills, downloadSkillLock, importSkillSource, lockFile, lockFormat, previewProjectSkills, readProjectLock,
  writeProjectLock, type SkillCollection, type SkillProjectCheck, type SkillProjectFile, type SkillRestoreSource,
} from "./acp-skill-portability";
import { TargetOptions } from "./acp-skill-targets";
import type { SkillChangeResult, SkillProviderView } from "./acp-types";
import { ensureAcpWorkspacesLoaded, useAcpWorkspaces } from "./acp-workspace-store";

export function AcpSkillProject({ actions, collections, initialId, providers, onApplied }: {
  actions: ReturnType<typeof useSkillAction>;
  collections: SkillCollection[];
  initialId: string;
  providers: SkillProviderView[];
  onApplied: () => void;
}) {
  const { t } = useTranslation("acp");
  const { run, setError, confirm } = actions;
  const { workspaces, loading, error } = useAcpWorkspaces();
  const projects = (workspaces ?? []).filter(item => !item.archived && !item.target_location_id && !item.remote_root_path);
  const [workspaceId, setWorkspaceId] = useState("");
  const workspace = projects.find(item => item.id === workspaceId);
  const [reload, setReload] = useState(0);
  const [project, setProject] = useState<SkillProjectFile>();
  const [saved, setSaved] = useState(false);
  const [sourceId, setSourceId] = useState(initialId);
  const [upload, setUpload] = useState<{ name: string; source: SkillRestoreSource }>();
  const [selected, setSelected] = useState(["codex"]);
  const [checks, setChecks] = useState<SkillProjectCheck[]>();
  const [checkError, setCheckError] = useState("");
  const filePicker = useRef<HTMLInputElement>(null);
  const pendingRestore = useRef<AbortController | null>(null);
  const collection = collections.find(item => item.id === sourceId);
  const source = sourceId === "upload" ? upload?.source
    : collection ? { lock: { format: lockFormat, skills: collection.skills } }
    : !sourceId && project?.lock ? { lock: project.lock } : undefined;
  const checksByName = new Map(checks?.map(item => [item.name, item]));

  useEffect(() => setSaved(false), [workspaceId, reload, sourceId, upload]);

  useEffect(() => {
    void ensureAcpWorkspacesLoaded();
    return () => pendingRestore.current?.abort();
  }, []);

  useEffect(() => {
    setProject(undefined);
    if (!workspaceId) return;
    const abort = new AbortController();
    readProjectLock(workspaceId, abort.signal).then(file => {
      if (!abort.signal.aborted) setProject(file);
    }).catch(cause => {
      if (!abort.signal.aborted) setError(String(cause));
    });
    return () => abort.abort();
  }, [workspaceId, reload, setError]);

  useEffect(() => {
    setChecks(undefined);
    setCheckError("");
    if (!workspaceId || !source || !selected.length) return;
    const abort = new AbortController();
    checkProjectSkills(workspaceId, source.lock, selected, abort.signal).then(next => {
      if (!abort.signal.aborted) setChecks(next);
    }).catch(cause => {
      if (!abort.signal.aborted) setCheckError(String(cause));
    });
    return () => abort.abort();
  }, [workspaceId, source?.lock.skills, selected, reload]);

  function save() {
    if (!source || !project) return;
    const proceed = () => void run(async () => {
      setProject(await writeProjectLock(workspaceId, source.lock, project.revision));
      setSaved(true);
    });
    if (project.lock) confirm({
      title: t("skills.project.replace"), detail: t("skills.project.replaceHint", { file: lockFile, name: workspace?.name }), proceed,
    });
    else proceed();
  }

  function restore() {
    if (!source) return;
    const abort = new AbortController();
    pendingRestore.current = abort;
    void run(async () => {
      try {
        const nextPlan = await previewProjectSkills(workspaceId, source, selected, abort.signal);
        if (abort.signal.aborted) return;
        const applicable = nextPlan.items.filter(item => !item.conflicts.length).map(item => item.name);
        const blocked: SkillChangeResult["items"] = nextPlan.items
          .filter(item => item.conflicts.length)
          .map(item => ({
            name: item.name,
            status: "failed",
            error: item.conflicts.join("\n"),
          }));
        let appliedItems: SkillChangeResult["items"] = [];
        if (applicable.length > 0) {
          const outcome = await applyAcpSkills(nextPlan.plan_id, applicable);
          appliedItems = outcome.items;
          onApplied();
        }
        const allItems = [...appliedItems, ...blocked];
        const failed = allItems.filter(entry => entry.status === "failed");
        const applied = allItems.filter(entry => entry.status === "applied");
        if (failed.length > 0) {
          toast.error(failed.map(entry => `${entry.name}: ${entry.error ?? t("skills.library.failed")}`).join("\n"));
          if (applied.length > 0) {
            toast.success(`${t("skills.library.applied")} (${applied.length}/${allItems.length})`);
          }
        } else if (applied.length > 0) {
          toast.success(`${t("skills.library.applied")} (${applied.length}/${allItems.length})`);
        } else if (allItems.length > 0) {
          toast.message(`${t("skills.library.unchanged")} (${allItems.length})`);
        }
      } finally {
        pendingRestore.current = null;
        setReload(value => value + 1);
      }
    }, abort);
  }

  return (
    <>
      <p className="text-muted-foreground">{t("skills.project.hint")}</p>
      {error && <p className="text-destructive" role="alert">{error}</p>}
      {!loading && workspaces && !projects.length && <p>{t("skills.project.empty")}</p>}
      <div className="flex gap-2">
        <select className="h-8 min-w-0 flex-1 rounded-lg border bg-background px-2" aria-label={t("skills.project.workspace")}
          value={workspaceId} onChange={event => { setError(""); setWorkspaceId(event.target.value); }}>
          <option value="">{t("skills.project.workspace")}</option>
          {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <Button size="icon-sm" variant="outline" disabled={!workspace} aria-label={t("harnesses.refresh")}
          onClick={() => { setError(""); setReload(value => value + 1); }}><RefreshCw /></Button>
      </div>
      {workspace && <>
        <code className="break-all text-muted-foreground">{workspace.root_path}</code>
        <div className="flex flex-wrap gap-2">
          <select className="h-8 min-w-0 flex-1 rounded-lg border bg-background px-2" aria-label={t("skills.project.source")}
            value={sourceId} onChange={event => { setSourceId(event.target.value); setError(""); }}>
            <option value="">{lockFile}</option>
            {upload && <option value="upload">{upload.name}</option>}
            <optgroup label={t("skills.collections.tab")}>
              {collections.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
            </optgroup>
          </select>
          <input type="file" className="hidden" accept=".json,.zip" ref={filePicker} onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void run(async () => {
              const source = await importSkillSource(file, t("skills.project.invalid"));
              setUpload({ name: file.name, source });
              setSourceId("upload");
            });
          }} />
          <Button size="sm" variant="outline" onClick={() => filePicker.current?.click()}>
            <FileUp />{t("skills.project.import")}
          </Button>
        </div>
        {project && !project.lock && !source && <p className="text-muted-foreground">{t("skills.project.noLock")}</p>}
        {source && <>
          <details className="space-y-2">
            <summary className="cursor-pointer font-medium">{t("skills.project.targets", { count: selected.length })}</summary>
            <p className="text-muted-foreground">{t("skills.project.targetHint")}</p>
            <TargetOptions choices={providers.map(item => ({ id: item.id, preset: item.id, name: item.display_name }))}
              selected={selected} onChange={setSelected} />
          </details>
          {checkError && <p role="alert" className="break-all text-destructive">{checkError}</p>}
          <div className="divide-y rounded-lg border px-3">
            {source.lock.skills.map((item, index) => {
              const check = checksByName.get(item.name);
              return (
                <details className="space-y-1 break-all py-3" key={index}>
                  <summary className="cursor-pointer">
                    <span className="font-medium">{item.name}</span>
                    {" · "}{item.version || item.digest.slice(0, 12)}
                    {check && <span className={check.status === "ready" ? "text-success" : "text-amber-700 dark:text-amber-300"}>
                      {" · "}{t("skills.project.status." + check.status)}
                    </span>}
                    {check?.warning && <p className="mt-1"><SkillWarning name={item.name} message={check.warning} /></p>}
                  </summary>
                  <code className="block">{item.digest}</code>
                  {item.github && <>
                    <code className="block">{[item.github.repo, item.github.path].filter(Boolean).join("/")}</code>
                    <code className="block">{item.github.commit}</code>
                  </>}
                  {check?.paths.map(path => <code key={path} className="block text-muted-foreground">{path}</code>)}
                </details>
              );
            })}
          </div>
          <p className="text-muted-foreground">{t("skills.project.notice")}</p>
          {saved && <p className="text-success" role="status">{t("skills.project.saved", { file: lockFile })}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="ghost" disabled={!checks} onClick={() => void run(() => downloadSkillLock(source.lock))}>
              <Download />{t("skills.collections.lock")}
            </Button>
            {sourceId && <Button size="sm" variant="outline" disabled={!checks || !project || saved} onClick={save}>{t("skills.project.save")}</Button>}
            <Button size="sm" className="ml-auto" disabled={!checks || !selected.length} onClick={restore}>{t("skills.project.restore")}</Button>
          </div>
        </>}
      </>}
    </>
  );
}

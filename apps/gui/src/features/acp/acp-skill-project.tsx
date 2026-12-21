import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, FileUp, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { applyAcpSkills } from "./acp-api";
import { SkillWarning, type useSkillAction } from "./acp-skill-action";
import { PlanReview } from "./acp-skill-library-sheet";
import {
  checkProjectSkills, downloadSkillLock, importSkillSource, lockFile, lockFormat, previewProjectSkills, readProjectLock,
  writeProjectLock, type SkillCollection, type SkillProjectCheck, type SkillProjectFile, type SkillRestoreSource,
} from "./acp-skill-portability";
import { TargetOptions } from "./acp-skill-targets";
import type { SkillChangeResult, SkillPlan, SkillProviderView } from "./acp-types";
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
  const [plan, setPlan] = useState<SkillPlan>();
  const [result, setResult] = useState<SkillChangeResult>();
  const filePicker = useRef<HTMLInputElement>(null);
  const preview = useRef<AbortController | null>(null);
  const collection = collections.find(item => item.id === sourceId);
  const source = sourceId === "upload" ? upload?.source
    : collection ? { lock: { format: lockFormat, skills: collection.skills } }
    : !sourceId && project?.lock ? { lock: project.lock } : undefined;
  const checksByName = new Map(checks?.map(item => [item.name, item]));

  useEffect(() => setSaved(false), [workspaceId, reload, sourceId, upload]);

  useEffect(() => {
    void ensureAcpWorkspacesLoaded();
    return () => preview.current?.abort();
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

  function prepare() {
    if (!source) return;
    const abort = new AbortController();
    preview.current = abort;
    void run(async () => {
      try {
        const next = await previewProjectSkills(workspaceId, source, selected, abort.signal);
        if (!abort.signal.aborted) setPlan(next);
      } finally {
        preview.current = null;
      }
    }, abort);
  }

  function apply(names: string[]) {
    if (!plan) return;
    void run(async () => {
      try {
        const outcome = await applyAcpSkills(plan.plan_id, names);
        setResult(outcome);
        onApplied();
      } finally {
        setPlan(undefined);
        setReload(value => value + 1);
      }
    });
  }

  if (plan || result) return (
    <>
      <div className="space-y-1 break-all">
        <h4 className="font-semibold">{workspace?.name}</h4>
        <code className="text-muted-foreground">{workspace?.root_path}</code>
      </div>
      {plan && <PlanReview plan={plan} changes={plan.items} installed={new Map()} harnesses={[]}
        onBack={() => setPlan(undefined)} onApply={apply} />}
      {result && <>
        <h4 className="font-semibold">{t("skills.library.results")}</h4>
        {result.items.map(item => <div key={item.name} className="break-all rounded-lg border p-3">
          <span className="font-medium">{item.name}</span> · {t("skills.library." + item.status)}
          {item.error && <p role="alert" className="text-destructive">{item.error}</p>}
        </div>)}
        <Button className="self-end" onClick={() => setResult(undefined)}>{t("skills.adoption.bulk.done")}</Button>
      </>}
    </>
  );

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
            <Button size="sm" className="ml-auto" disabled={!checks || !selected.length} onClick={prepare}>{t("skills.project.preview")}</Button>
          </div>
        </>}
      </>}
    </>
  );
}

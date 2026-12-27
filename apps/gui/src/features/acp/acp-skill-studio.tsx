import { activeProjectId } from "@/app/workbench/workbench-store";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Download, FilePlus, GitFork, Play, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { AcpSkillFiles } from "./acp-skill-files";
import { AcpSkillSidebarLayout } from "./acp-skill-sidebar";
import { AcpInstalledSkillSource, AcpSkillMonaco } from "./acp-skill-monaco";
import { SkillWarning, useSkillAction } from "./acp-skill-action";
import {
  deleteSkillDraft, editSkillDraft, exportSkillDraft, listSkillDrafts, packageSkillDraft, trialSkillDraft,
  type SkillDraft, type SkillDraftSummary,
} from "./acp-skill-portability";
import { openAcpSessionTab } from "./acp-store";
import type { HarnessConfig, SkillCandidate, SkillInventoryItem } from "./acp-types";

export function AcpSkillStudio({ from, harnesses, activeHarnessId, onClose, onInstall, inTab = false, onCloseStateChange }: {
  from?: SkillInventoryItem;
  harnesses: HarnessConfig[];
  activeHarnessId?: string;
  onClose: () => void;
  inTab?: boolean;
  onCloseStateChange?: (dirty: boolean, saving: boolean) => void;
  onInstall: (candidate: SkillCandidate, manifest?: string | null) => void;
}) {
  const { t } = useTranslation("acp");
  const { run, pending, confirming, setError, confirm, leave, feedback } = useSkillAction();
  const [drafts, setDrafts] = useState<SkillDraftSummary[]>([]);
  const [draft, setDraft] = useState<SkillDraft | null>(null);
  const [name, setName] = useState(from ? from.name + "-local" : "");
  const [description, setDescription] = useState("");
  const [newFile, setNewFile] = useState(false);
  const [file, setFile] = useState("");
  const [content, setContent] = useState("");
  const [executable, setExecutable] = useState(false);
  const [task, setTask] = useState("");
  const [harness, setHarness] = useState(activeHarnessId ?? "");
  const harnessId = harnesses.find(item => item.id === harness)?.id ?? harnesses[0]?.id;
  const dirty = draft ? newFile || content !== (draft.content ?? "") || executable !== draft.executable.includes(file)
    : name !== (from ? from.name + "-local" : "") || !!description;
  const binary = !newFile && draft?.content == null;
  const duplicate = newFile && draft?.files.includes(file.trim());
  const valid = !!draft && !dirty && !draft.errors.length;

  useEffect(() => {
    onCloseStateChange?.(dirty, pending);
    return () => onCloseStateChange?.(false, false);
  }, [dirty, pending, onCloseStateChange]);

  useEffect(() => {
    if (draft) return;
    const abort = new AbortController();
    listSkillDrafts(abort.signal).then(setDrafts).catch(cause => {
      if (!abort.signal.aborted) setError(String(cause));
    });
    return () => abort.abort();
  }, [draft, setError]);

  function show(next: SkillDraft) {
    const selected = next.file ?? "SKILL.md";
    setDraft(next);
    setNewFile(false);
    setFile(selected);
    setContent(next.content ?? "");
    setExecutable(next.executable.includes(selected));
  }

  function open(name: string, file?: string) {
    leave(dirty, () => void run(async () => show(await editSkillDraft({ action: "open", name, file }))));
  }

  function back() {
    if (from) return onClose();
    setName("");
    setDescription("");
    setError("");
    setTask("");
    setDraft(null);
  }

  function session(id: string) {
    onClose();
    openAcpSessionTab(id);
  }

  function editor(current: SkillDraft) {
    const { name, revision, upstream } = current;
    const ref = { name, revision };
    const save = (value: string | null) => void run(async () => {
      show(await editSkillDraft({ action: "save", ...ref, file: file.trim(), content: value, executable }));
    });
    const canSave = !pending && !binary && dirty && !!file.trim() && !duplicate;
    const fileEditor = binary ? <p className="p-3 text-muted-foreground">{t("skills.studio.binary")}</p>
      : <AcpSkillMonaco key={newFile ? "new-file" : file} path={file || "untitled.md"}
          text={newFile ? "" : current.content ?? ""} onChange={pending ? undefined : setContent}
          onSave={() => { if (canSave) save(content); }} />;
    const draftHeader = (
      <>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="icon-sm" aria-label={t("skills.library.back")}
            onClick={() => leave(dirty, back)}><ArrowLeft /></Button>
          <h4 className="mr-auto break-all font-semibold">{name}</h4>
          <Button variant="ghost" size="sm" onClick={() => confirm({
            title: t("skills.studio.delete"), detail: t("skills.studio.deleteHint", { name }),
            proceed: () => void run(async () => { await deleteSkillDraft(ref); back(); }),
          })}><Trash2 />{t("skills.studio.delete")}</Button>
        </div>
      </>
    );
    const versionControls = (
      <>
        {upstream && <details className="space-y-1 break-all">
          <summary className="cursor-pointer"><GitFork className="mr-1 inline size-3" />
            {t("skills.studio.from", { name: upstream.name })} · {upstream.license || t("skills.studio.noLicense")}
          </summary>
          <code>{[upstream.repo, upstream.path, upstream.version, upstream.commit, upstream.digest].filter(Boolean).join(" · ")}</code>
        </details>}
      </>
    );
    const fileActions = (
      <>
        {newFile ? <Button size="sm" variant="outline" onClick={() => leave(!!file || !!content, () => show(current))}>
          {t("skills.adoption.bulk.cancel")}
        </Button>
          : <Button size="icon-xs" variant="ghost" aria-label={t("skills.studio.newFile")} title={t("skills.studio.newFile")}
            onClick={() => leave(dirty, () => {
              setNewFile(true);
              setFile("");
              setContent("");
              setExecutable(false);
            })}><FilePlus /></Button>}
        {!newFile && file !== "SKILL.md" && (
          <Button size="icon-xs" variant="ghost" aria-label={t("skills.studio.removeFile")} title={t("skills.studio.removeFile")} onClick={() => confirm({
            title: t("skills.studio.removeFile"), detail: t("skills.studio.removeHint", { file }), proceed: () => save(null),
          })}><Trash2 /></Button>
        )}
      </>
    );
    const browser = (actions?: React.ReactNode) => (
      <AcpSkillFiles name={name} files={current.files} executable={current.executable}
        activePath={pending || confirming ? null : current.file} disabled={pending} actions={actions}
        onOpen={path => { if (newFile || path !== file) open(name, path); }} />
    );
    const fileControls = (
      <>
        {inTab ? browser(fileActions) : <div className="flex h-48 flex-col">{browser(fileActions)}</div>}
        <div className="shrink-0 space-y-2">
          {newFile && <Input className="font-mono" aria-label={t("skills.studio.path")} value={file}
            onChange={event => setFile(event.target.value)} placeholder="references/example.md" />}
          {duplicate && <p role="alert" className="text-destructive">{t("skills.studio.duplicate")}</p>}
          {!inTab && <div className="flex h-64 min-h-0 overflow-hidden rounded-lg border">{fileEditor}</div>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2">
              <Checkbox checked={executable} disabled={binary || file === "SKILL.md"} onCheckedChange={setExecutable} />
              {t("skills.studio.executable")}
            </label>
            {!inTab && <Button size="sm" variant="outline" disabled={!canSave}
              onClick={() => save(content)}>{t("skills.studio.save")}</Button>}
          </div>
          <div role="status" className="space-y-1 break-words">
            {dirty ? <p className="text-muted-foreground">{t("skills.studio.changed")}</p> : <>
              {!current.errors.length && <p className="text-success">{t("skills.studio.valid")}</p>}
              {current.errors.map((problem, index) => <p className="text-destructive" key={index}>{problem}</p>)}
              {current.warnings.map((message, index) => <p key={index}><SkillWarning name={name} message={message} /></p>)}
            </>}
          </div>
        </div>
      </>
    );
    const trialControls = (
      <>
        <details className="space-y-3 rounded-lg border p-3">
          <summary className="cursor-pointer font-medium">{t("skills.studio.trial", { count: current.trials.length })}</summary>
          <p className="text-muted-foreground">{t("skills.studio.trialHint")}</p>
          {!!harnesses.length ? (
            <>
              <select className="h-8 w-full rounded-lg border bg-background px-2" aria-label={t("skills.studio.environment")}
                value={harnessId} onChange={event => setHarness(event.target.value)}>
                {harnesses.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
              <Textarea value={task} aria-label={t("skills.studio.task")} placeholder={t("skills.studio.task")}
                onChange={event => setTask(event.target.value)} />
              <Button size="sm" disabled={!valid || !task.trim() || !harnessId} onClick={() => void run(async () => {
                if (!harnessId) return;
                const origin = activeProjectId();
                const trial = await trialSkillDraft({ ...ref, task: task.trim(), harness_id: harnessId });
                if (activeProjectId() === origin) session(trial.session_id);
              })}><Play />{t("skills.studio.run")}</Button>
            </>
          ) : <p>{t("skills.studio.noHarness")}</p>}
          {current.trials.map(trial => (
            <div key={trial.session_id} className="space-y-1 break-words border-t pt-2">
              <p>{trial.task}</p>
              <p className="whitespace-pre-wrap">{trial.result}</p>
              <p className="text-muted-foreground">
                {harnesses.find(item => item.id === trial.harness_id)?.name ?? trial.harness_id}
                {" · "}{new Date(trial.created_at).toLocaleString()} · <code>{trial.revision.slice(0, 12)}</code>
              </p>
              <Button variant="link" size="xs" onClick={() => leave(dirty, () => session(trial.session_id))}>
                {t("skills.studio.session")}
              </Button>
            </div>
          ))}
        </details>
      </>
    );
    const publishControls = (
      <>
        <div className="space-y-2 border-t pt-3">
          <details>
            <summary className="cursor-pointer break-words">{t("skills.studio.files", { count: current.files.length })}
              {" · "}{current.license || t("skills.studio.noLicense")}</summary>
            <p className="my-2 text-muted-foreground">{t("skills.studio.exportHint")}</p>
            <div className="flex h-52 flex-col">{browser()}</div>
          </details>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" disabled={!valid} onClick={() => void run(() => exportSkillDraft(ref))}>
              <Download />{t("skills.studio.export")}
            </Button>
            <Button disabled={!valid} onClick={() => void run(async () => {
              onInstall(await packageSkillDraft(ref), current.manifest);
            })}>
              {t("skills.studio.install")}
            </Button>
          </div>
        </div>
      </>
    );
    if (!inTab) return <>{draftHeader}{versionControls}{fileControls}{trialControls}{publishControls}</>;
    const panel = (content: React.ReactNode) => (
      <fieldset disabled={pending} className="contents">
        {content}
      </fieldset>
    );
    return (
      <AcpSkillSidebarLayout title={name} testId="acp-skill-studio" sections={{
        files: panel(<>{draftHeader}{fileControls}</>),
        versions: panel(<>{versionControls}{trialControls}</>),
        installation: panel(publishControls),
      }}>
        <section className="flex min-h-0 min-w-0 flex-1 flex-col text-xs">
          <header className="flex items-center justify-between gap-2 border-b px-4 py-2">
            <span className="min-w-0 truncate font-mono">{file || t("skills.studio.newFile")}</span>
            <Button size="sm" disabled={!canSave} onClick={() => save(content)}>{t("skills.studio.save")}</Button>
          </header>
          {fileEditor}
        </section>
        {feedback}
      </AcpSkillSidebarLayout>
    );
  }

  const setup = (
    <>
      {inTab && <Button variant="ghost" size="sm" className="self-start" onClick={() => leave(dirty, onClose)}>
        <ArrowLeft />{t("skills.library.back")}
      </Button>}
      <div className="space-y-3">
        <h4 className="break-all font-semibold">{from ? t("skills.studio.from", { name: from.name }) : t("skills.studio.template")}</h4>
        <label className="grid gap-1">{t("skills.studio.name")}
          <Input placeholder="research-notes" value={name} onChange={event => setName(event.target.value)} />
        </label>
        {from ? <p className="text-muted-foreground">{t("skills.studio.forkHint")}</p> : (
          <label className="grid gap-1">{t("skills.studio.description")}
            <Textarea value={description} onChange={event => setDescription(event.target.value)} />
          </label>
        )}
        <Button disabled={!name.trim() || name.trim() === from?.name} onClick={() => void run(async () => {
          show(await editSkillDraft({ action: "create", name: name.trim(), description: description.trim() || undefined,
            from: from?.name, revision: from?.operation_id }));
        })}><Plus />{t("skills.studio.create")}</Button>
      </div>
      {!from && <div className="space-y-2 border-t pt-3">
        <h4 className="font-semibold">{t("skills.studio.drafts")}</h4>
        {!drafts.length && <p className="text-muted-foreground">{t("skills.studio.empty")}</p>}
        {drafts.map(item => (
          <button key={item.name} className="block w-full space-y-1 break-words rounded-lg border p-3 text-left hover:bg-muted"
            onClick={() => open(item.name)}>
            <span className="font-medium">{item.name}</span>
            <span className="line-clamp-2 text-muted-foreground">{item.description}</span>
          </button>
        ))}
      </div>}
    </>
  );

  if (inTab) {
    return draft ? editor(draft) : (
      <AcpSkillSidebarLayout title={name} testId="acp-skill-studio"
        sidebar={<fieldset disabled={pending} className="flex flex-col gap-4">{feedback}{setup}</fieldset>}>
        <AcpInstalledSkillSource item={from} />
      </AcpSkillSidebarLayout>
    );
  }

  return (
    <Sheet open onOpenChange={open => { if (!open) leave(dirty, onClose); }}>
      <SheetContent className="w-full max-w-2xl gap-4 overflow-y-auto text-xs" data-testid="acp-skill-studio" showCloseButton={!pending}>
        <SheetHeader className="border-b pb-3">
          <SheetTitle className="text-base font-semibold normal-case tracking-normal text-foreground">{t("skills.studio.title")}</SheetTitle>
          <SheetDescription className="text-xs">{t("skills.studio.hint")}</SheetDescription>
        </SheetHeader>
        {feedback}
        <fieldset disabled={pending} className="flex min-w-0 flex-col gap-4">
          {draft ? editor(draft) : setup}
        </fieldset>
      </SheetContent>
    </Sheet>
  );
}

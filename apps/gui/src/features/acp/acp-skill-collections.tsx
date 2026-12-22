import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Download, FileArchive, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSkillAction } from "./acp-skill-action";
import {
  deleteSkillCollection, downloadSkillBundle, downloadSkillLock, exportSkillLock, listSkillCollections,
  lockFormat, saveSkillCollection, type SkillCollection,
} from "./acp-skill-portability";
import { AcpSkillProject } from "./acp-skill-project";
import { AcpSkillTargets, hasSkillTargets, initialSkillTargets } from "./acp-skill-targets";
import { SKILL_BATCH_LIMIT, type HarnessConfig, type SkillChange, type SkillInventoryItem, type SkillProviderView } from "./acp-types";

export function AcpSkillCollections({ installed, selection, providers, harnesses, activeHarnessId, onClose, onAssign, onApplied }: {
  installed: SkillInventoryItem[];
  selection?: SkillInventoryItem[];
  providers: SkillProviderView[];
  harnesses: HarnessConfig[];
  activeHarnessId?: string;
  onClose: () => void;
  onAssign: (changes: SkillChange[]) => void;
  onApplied: () => void;
}) {
  const { t } = useTranslation("acp");
  const actions = useSkillAction();
  const { run, pending, leave, confirm, feedback, setError } = actions;
  const [collections, setCollections] = useState<SkillCollection[]>([]);
  const [project, setProject] = useState<string | null>(null);
  const [mode, setMode] = useState<"list" | "edit" | "assign">(selection ? "edit" : "list");
  const [collection, setCollection] = useState<SkillCollection>();
  const [title, setTitle] = useState("");
  const [initial, setInitial] = useState(() => selection?.map(item => item.name) ?? []);
  const [names, setNames] = useState(initial);
  const [query, setQuery] = useState("");
  const [targets, setTargets] = useState(() => initialSkillTargets(undefined, providers, harnesses, activeHarnessId));
  const [copies, setCopies] = useState(false);
  const dirty = mode === "edit" && (title !== (collection?.title ?? "")
    || initial.length !== names.length || initial.some(name => !names.includes(name)));
  const inventory = new Map(installed.map(item => [item.name, item]));
  const members = names.flatMap(name => inventory.get(name) ?? []);
  const complete = !!names.length && names.length === members.length;

  useEffect(() => {
    const abort = new AbortController();
    listSkillCollections(abort.signal).then(setCollections).catch(cause => {
      if (!abort.signal.aborted) setError(String(cause));
    });
    return () => abort.abort();
  }, [setError]);

  function navigate(next: typeof mode, current?: SkillCollection) {
    setMode(next);
    setCollection(current);
    const members = current?.skills.map(skill => skill.name) ?? [];
    setInitial(members);
    setNames(members);
    setTitle(current?.title ?? "");
    setQuery("");
    setError("");
  }

  function list() {
    return (
      <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-48 flex-1 text-muted-foreground">{t("skills.collections.hint")}</span>
          <Button size="sm" onClick={() => navigate("edit")}><Plus />{t("skills.collections.new")}</Button>
        </div>
        {!collections.length && <p className="rounded-lg border border-dashed p-6 text-center text-muted-foreground">
          {t("skills.collections.empty")}
        </p>}
        {collections.map(item => (
          <section className="space-y-2 rounded-lg border p-3" key={item.id}>
            <div className="flex items-start justify-between gap-2">
              <h4 className="break-all font-semibold">{item.title}</h4>
              <Button size="icon-xs" variant="ghost" aria-label={t("skills.collections.delete")} onClick={() => confirm({
                title: t("skills.collections.delete"), detail: t("skills.collections.deleteHint", { title: item.title }),
                proceed: () => void run(async () => {
                  await deleteSkillCollection(item);
                  setCollections(collections.filter(entry => item.id !== entry.id));
                }),
              })}><Trash2 /></Button>
            </div>
            <ul className="max-h-48 space-y-1 overflow-y-auto">
              {item.skills.map(skill => {
                const local = inventory.get(skill.name);
                return (
                  <li key={skill.name} className="flex flex-wrap items-center gap-2 break-all">
                    <span>{skill.name}</span>
                    <code className="text-muted-foreground" title={skill.digest}>
                      {skill.github?.repo} {skill.version || skill.github?.commit.slice(0, 10) || skill.digest.slice(0, 12)}
                    </code>
                    {!local ? <span className="text-destructive">{t("skills.collections.missing")}</span>
                      : local.digest !== skill.digest && <span className="text-amber-700 dark:text-amber-300">{t("skills.collections.changed")}</span>}
                  </li>
                );
              })}
            </ul>
            <div className="flex flex-wrap gap-1 border-t pt-2">
              <Button size="xs" variant="ghost" onClick={() => navigate("edit", item)}>{t("skills.collections.edit")}</Button>
              <Button size="xs" variant="ghost" onClick={() => void run(() => downloadSkillLock({ format: lockFormat, skills: item.skills }))}>
                <Download />{t("skills.collections.lock")}
              </Button>
              <Button size="xs" variant="outline" className="ml-auto" onClick={() => setProject(item.id)}>{t("skills.project.tab")}</Button>
              <Button size="xs" onClick={() => navigate("assign", item)}>{t("skills.collections.assign")}</Button>
            </div>
          </section>
        ))}
      </>
    );
  }

  function edit() {
    const choices = [...new Set([...initial, ...inventory.keys()])];
    return (
      <>
        <label className="grid gap-1">{t("skills.collections.name")}
          <Input value={title} onChange={event => setTitle(event.target.value)} placeholder={t("skills.collections.example")} />
        </label>
        <div className="space-y-2">
          <Input aria-label={t("skills.searchPlaceholder")} placeholder={t("skills.searchPlaceholder")}
            value={query} onChange={event => setQuery(event.target.value)} />
          <div className="max-h-[36dvh] space-y-1 overflow-y-auto rounded-lg border p-2">
            {!choices.length && <p className="text-muted-foreground">{t("skills.collections.noSkills")}</p>}
            {choices.filter(name => name.toLowerCase().includes(query.toLowerCase().trim())).map(name => {
              const local = inventory.get(name);
              const saved = collection?.skills.find(item => item.name === name);
              const selected = names.includes(name);
              return (
                <label key={name} className="flex cursor-pointer items-center gap-2 rounded p-1.5 hover:bg-muted">
                  <Checkbox checked={selected} disabled={!selected && (!local || names.length >= SKILL_BATCH_LIMIT)}
                    onCheckedChange={on => setNames(on ? [...names, name] : names.filter(key => name !== key))} />
                  <span className="break-all">{name}</span>
                  {!local ? <span className="text-destructive">{t("skills.collections.missing")}</span>
                    : <span className="ml-auto break-all font-mono text-muted-foreground">
                      {saved && saved.digest !== local.digest && saved.digest.slice(0, 10) + " → "}
                      {local.version || local.commit?.slice(0, 10) || local.digest.slice(0, 10)}
                    </span>}
                </label>
              );
            })}
          </div>
          <p>{t("skills.adoption.bulk.filterSelected", { count: names.length })}</p>
        </div>
        <p className="text-muted-foreground">{t("skills.collections.saveHint")}</p>
        <Button className="self-end" disabled={!complete || !title.trim()} onClick={() => void run(async () => {
          const saved = await saveSkillCollection(title.trim(), names, collection);
          setCollections([saved, ...collections.filter(item => item.id !== saved.id)]);
          navigate("list");
        })}>{t("skills.collections.save")}</Button>
        <div className="space-y-2 border-t pt-3">
          <p className="text-muted-foreground">{t("skills.collections.exportHint")}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={!complete} onClick={() => void run(async () => {
              await downloadSkillLock(await exportSkillLock(names));
            })}><Download />{t("skills.collections.lock")}</Button>
            <Button size="sm" variant="outline" disabled={!complete} onClick={() => void run(() => downloadSkillBundle(names))}>
              <FileArchive />{t("skills.collections.bundle")}
            </Button>
          </div>
        </div>
      </>
    );
  }

  function assign() {
    return (
      <>
        <p className="break-words text-muted-foreground">{t("skills.collections.assignHint")}</p>
        <div className="max-h-48 space-y-1 overflow-y-auto">
          {collection?.skills.map(skill => {
            const local = inventory.get(skill.name);
            return <div key={skill.name} className="break-all">{skill.name}{" "}
              {!local ? <span className="text-destructive">{t("skills.collections.missing")}</span>
                : local.digest !== skill.digest && <span className="text-amber-700 dark:text-amber-300">
                  {skill.digest.slice(0, 12)} → {local.digest.slice(0, 12)}
                </span>}
            </div>;
          })}
        </div>
        <AcpSkillTargets providers={providers} harnesses={harnesses} selected={targets} setSelected={setTargets}
          copies={copies} setCopies={setCopies} />
        <Button className="self-end" disabled={!members.length} onClick={() => onAssign(members.map(item => ({
          name: item.name, revision: item.operation_id, action: "targets", ...targets, copies,
        })))}>
          {t(hasSkillTargets(targets) ? "skills.library.action.targets" : "skills.library.disable")} ({members.length})
        </Button>
      </>
    );
  }

  return (
    <Sheet open onOpenChange={open => { if (!open) leave(dirty, onClose); }}>
      <SheetContent className="w-full max-w-xl gap-4 overflow-y-auto text-xs" data-testid="acp-skill-collections" showCloseButton={!pending}>
        <SheetHeader>
          <SheetTitle className="text-base font-semibold normal-case tracking-normal text-foreground">{t("skills.collections.title")}</SheetTitle>
          <SheetDescription className="text-xs">{t("skills.collections.description")}</SheetDescription>
        </SheetHeader>
        <Tabs value={project === null ? "collections" : "project"} onValueChange={value => leave(dirty, () => {
          navigate("list");
          setProject(value === "project" ? "" : null);
        })}>
          <TabsList>
            <TabsTrigger value="collections" disabled={pending}>{t("skills.collections.tab")}</TabsTrigger>
            <TabsTrigger value="project" disabled={pending}>{t("skills.project.tab")}</TabsTrigger>
          </TabsList>
        </Tabs>
        {feedback}
        <fieldset className="flex min-w-0 flex-col gap-4" disabled={pending}>
          {project !== null ? (
            <AcpSkillProject actions={actions} collections={collections} initialId={project} providers={providers} onApplied={onApplied} />
          ) : mode === "list" ? list() : <>
            <div className="flex items-center gap-2">
              <Button size="icon-sm" variant="ghost" aria-label={t("skills.library.back")}
                onClick={() => leave(dirty, () => navigate("list"))}><ArrowLeft /></Button>
              <h4 className="break-all font-semibold">{collection?.title ?? t("skills.collections.selection")}</h4>
            </div>
            {mode === "edit" ? edit() : assign()}
          </>}
        </fieldset>
      </SheetContent>
    </Sheet>
  );
}

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { ArrowLeft, ArrowUpCircle, GitFork, History, Loader2, Trash2, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { GatewayHttpError } from "@/gateway";
import { cn } from "@/lib/utils";
import { AcpSkillTargets, hasSkillTargets, initialSkillTargets, rememberSkillTargets } from "./acp-skill-targets";
import { applyAcpSkills, checkAcpSkillUpdates, previewAcpSkills } from "./acp-api";
import { AcpSkillInspection, SkillTextPreview } from "./acp-skill-inspection";
import { AcpSkillHistory } from "./acp-skill-history";
import { AcpSkillFiles } from "./acp-skill-files";
import { SkillWarning } from "./acp-skill-action";
import { AcpSkillSidebarLayout } from "./acp-skill-sidebar";
import { AcpInstalledSkillSource } from "./acp-skill-monaco";
import { AcpSkillSource } from "./acp-skill-source";
import type {
  HarnessConfig, SkillCandidate, SkillChange, SkillChangeResult, SkillInventoryItem, SkillPlan, SkillProviderView, SkillUpdate,
} from "./acp-types";

export type SkillLibrarySelection =
  | { kind: "add"; candidate?: SkillCandidate }
  | { kind: "manage"; item: SkillInventoryItem; visibleTo: string[]; update?: SkillUpdate }
  | { kind: "batch"; changes: SkillChange[] };

function SkillReaders({ readers, targets }: { readers: string[]; targets: string[] }) {
  const { t } = useTranslation("acp");
  const shared = readers.filter(id => !targets.includes(id));
  if (readers.length <= 4 || !shared.length) {
    return <p className="break-words text-muted-foreground">{t("skills.library.readers", { names: readers.join(", ") })}</p>;
  }
  return (
    <details className="break-words text-muted-foreground">
      <summary className="cursor-pointer">{t("skills.library.sharedReaders", { count: shared.length })}</summary>
      <p className="mt-1">{shared.join(", ")}</p>
    </details>
  );
}

export function PlanReview({ plan, changes, installed, harnesses, onApply, onBack }: {
  plan: SkillPlan;
  harnesses: HarnessConfig[];
  changes: SkillChange[];
  installed: ReadonlyMap<string, SkillInventoryItem | undefined>;
  onApply: (names: string[]) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation("acp");
  const [names, setNames] = useState(() => plan.items.filter(item => !item.conflicts.length).map(item => item.name));
  const action = changes[0]?.action ?? "install";
  const harnessNames = new Map(harnesses.map(harness => [harness.id, harness.name]));
  const blocked = plan.items.filter(item => item.conflicts.length);
  return (
    <>
      {!!blocked.length && (
        <p className="break-all rounded-lg bg-destructive/10 p-3 text-destructive" role="alert">
          {t("skills.library.blocked", { count: blocked.length, names: blocked.map(item => item.name).join(", ") })}
        </p>
      )}
      <div className="space-y-3">
        {plan.items.map(item => {
          const input = changes.find(change => change.name === item.name);
          const selected = names.includes(item.name);
          const current = installed.get(item.name);
          const before = current?.version ?? current?.commit?.slice(0, 12);
          const after = item.version ?? item.commit?.slice(0, 12);
          return (
            <section key={item.name} className="space-y-2 rounded-xl border p-3">
              <div className="flex flex-wrap items-center gap-2">
                {plan.items.length > 1 && (
                  <Checkbox aria-label={item.name} disabled={!!item.conflicts.length} checked={selected}
                    onCheckedChange={on => setNames(on ? [...names, item.name] : names.filter(name => name !== item.name))} />
                )}
                <h4 className="min-w-0 break-all font-semibold">{item.name}</h4>
                {after && <span>{before && before !== after && `${before} → `}{after}</span>}
              </div>
              {input?.candidate && "git_hub" in input.candidate.source && (
                <code className="block break-all text-muted-foreground">
                  {[input.candidate.source.git_hub.repo, input.candidate.source.git_hub.path].filter(Boolean).join("/")}
                </code>
              )}
              {input?.candidate && "local_dir" in input.candidate.source && <code className="block break-all">{input.candidate.source.local_dir.path}</code>}
              {input?.candidate && "archive" in input.candidate.source && <code className="block break-all">{input.candidate.source.archive.path}</code>}
              {item.commit && <code className="block break-all text-[11px] text-muted-foreground">{item.commit}</code>}
              {input?.pinned != null && <p>{t(input.pinned ? "skills.library.pin" : "skills.library.follow")}</p>}
              {input?.recommended != null && <p>{t(input.recommended ? "skills.library.recommend" : "skills.library.noRecommendation")}</p>}
              {item.paths.map(({ path, action: pathAction, providers, harness_ids }, index) => (
                <div key={index} className="flex items-baseline gap-2">
                  <span className={cn("shrink-0", pathAction === "remove" && "text-destructive")}>
                    {t(`skills.library.paths.${pathAction}`, { defaultValue: pathAction })}
                  </span>
                  <div className="min-w-0">
                    <code className="break-all text-[11px]">{path}</code>
                    {!!harness_ids?.length && <p>{harness_ids.map(id => harnessNames.get(id) ?? id).join(", ")}</p>}
                    {!!providers.length && <p className="text-muted-foreground">{providers.join(", ")}</p>}
                  </div>
                </div>
              ))}
              {!!item.visible_to.length
                ? <SkillReaders readers={item.visible_to} targets={item.paths.flatMap(p => p.action === "remove" ? [] : p.providers)} />
                : !item.conflicts.length && input?.providers?.length === 0 && !input.harness_ids?.length && <p>{t("skills.library.stored")}</p>}
              {!!item.diff.length && <SkillTextPreview title={t("skills.library.diff")} value={item.diff} open={plan.items.length === 1} />}
              {item.manifest && <SkillTextPreview title={t("skills.adoption.bulk.showManifest")} value={item.manifest} />}
              {item.warnings?.map(message => <p key={message}><SkillWarning name={item.name} message={message} /></p>)}
              {item.conflicts.map(problem => <p key={problem} className="break-words text-destructive" role="alert">{problem}</p>)}
            </section>
          );
        })}
      </div>
      <div className="sticky bottom-0 flex flex-wrap items-center justify-between gap-2 border-t bg-popover py-3">
        <Button variant="outline" onClick={onBack}><ArrowLeft />{t("skills.library.back")}</Button>
        <Button variant={action === "uninstall" ? "destructive" : "default"} disabled={!names.length} onClick={() => onApply(names)}>
          {t(`skills.library.action.${action}`)} ({names.length})
        </Button>
      </div>
    </>
  );
}

export function AcpSkillLibrarySheet({ selection, providers, harnesses, activeHarnessId, installed, onClose, onApplied, onFork, inTab = false, previewManifest }: {
  selection: SkillLibrarySelection;
  providers: SkillProviderView[];
  harnesses: HarnessConfig[];
  activeHarnessId?: string;
  installed: ReadonlyMap<string, SkillInventoryItem | undefined>;
  onClose: () => void;
  onApplied?: () => void;
  onFork?: (item: SkillInventoryItem) => void;
  inTab?: boolean;
  previewManifest?: string | null;
}) {
  const { t } = useTranslation("acp");
  const item = selection.kind === "manage" ? selection.item : undefined;
  const source = item?.source;
  const adopted = source && "adopted" in source;
  const canBackUp = !adopted || item?.copies || item?.placements.some(place => place.mode === "copy");
  const [selected, setSelected] = useState(() => initialSkillTargets(item, providers, harnesses, activeHarnessId));
  const [copies, setCopies] = useState(item?.copies ?? false);
  const [pinned, setPinned] = useState(item?.pinned ?? false);
  const [recommended, setRecommended] = useState(item?.recommended ?? true);
  const [candidates, setCandidates] = useState<SkillCandidate[]>(() =>
    selection.kind === "add" && selection.candidate ? [selection.candidate] : []);
  const [changes, setChanges] = useState<SkillChange[]>([]);
  const [plan, setPlan] = useState<SkillPlan | null>(null);
  const [result, setResult] = useState<SkillChangeResult | null>(null);
  const [pending, setPending] = useState<"preview" | "apply" | null>(null);
  const [error, setError] = useState("");
  const [current, setCurrent] = useState(false);
  const [file, setFile] = useState<string | null>("SKILL.md");
  const controller = useRef<AbortController | null>(null);
  const failures = result?.items.filter(entry => entry.status === "failed") ?? [];
  function reportFailure(cause: unknown) {
    if (cause instanceof GatewayHttpError && cause.status === 409 && selection.kind !== "add") {
      toast.error(t("skills.system.changed"));
      onApplied?.();
      onClose();
      return;
    }
    setError(cause instanceof Error ? cause.message : String(cause));
  }

  async function preview(requests: SkillChange[]) {
    const abort = new AbortController();
    controller.current = abort;
    setPending("preview");
    setError("");
    setCurrent(false);
    try {
      const update = requests[0];
      if (update.action === "update" && !update.candidate) {
        const [check] = await checkAcpSkillUpdates([update.name], abort.signal);
        if (check.error) throw new Error(check.error);
        if (!check.candidate) {
          setCurrent(true);
          return;
        }
        requests = [{ ...update, candidate: check.candidate }];
      }
      const nextPlan = await previewAcpSkills(requests, abort.signal);
      if (!abort.signal.aborted) {
        setChanges(requests);
        setPlan(nextPlan);
        setResult(null);
      }
    } catch (cause) {
      if (!abort.signal.aborted) reportFailure(cause);
    } finally {
      if (controller.current === abort) setPending(null);
    }
  }

  useEffect(() => {
    if (selection.kind === "batch") void preview(selection.changes);
    return () => controller.current?.abort();
  }, [selection]);

  async function apply(names: string[]) {
    if (pending || !plan) return;
    setError("");
    setPending("apply");
    try {
      const outcome = await applyAcpSkills(plan.plan_id, names);
      if (selection.kind === "add" && outcome.items.some(entry => entry.status === "applied")) {
        rememberSkillTargets(selected);
      }
      setResult(outcome);
      setPlan(null);
      onApplied?.();
    } catch (cause) {
      setPlan(null);
      reportFailure(cause);
    } finally {
      setPending(null);
    }
  }

  function change(action: SkillChange["action"], extra: Partial<SkillChange> = {}) {
    if (item) void preview([{ action, name: item.name, revision: item.operation_id, ...extra }]);
  }

  const targets = (
    <AcpSkillTargets providers={providers} harnesses={harnesses} selected={selected}
      setSelected={setSelected} copies={copies} setCopies={setCopies} />
  );
  const title = result ? t("skills.library.results") : plan || selection.kind === "batch" ? t("skills.system.preview")
    : item?.name ?? t("skills.library.add");
  const fork = item && onFork && <Button variant="outline" size="sm" className="self-start" onClick={() => onFork(item)}>
    <GitFork />{t("skills.studio.fork")}
  </Button>;
  const details = item && selection.kind === "manage" && (
    <div className="space-y-2 break-words rounded-lg border bg-muted/30 p-3">
      {item.description && <p>{item.description}</p>}
      {source && "git_hub" in source && (
        <code className="block break-all">{[source.git_hub.repo, source.git_hub.path].filter(Boolean).join("/")}
          {source.git_hub.reference && ` @ ${source.git_hub.reference}`}</code>
      )}
      {source && "local_dir" in source && <code className="block break-all">{source.local_dir.path}</code>}
      {source && "archive" in source && <code className="block break-all">{source.archive.path}</code>}
      {source && "adopted" in source && <code className="block break-all">{source.adopted.former_path}</code>}
      {item.version && <p>{t("skills.system.installedVersion", { version: item.version })}</p>}
      {item.commit && <code className="block break-all">{item.commit}</code>}
      <details>
        <summary className="cursor-pointer text-muted-foreground">{t("skills.library.locations")}</summary>
        <div className="mt-2 grid gap-1 break-all font-mono text-[11px]">
          <span>{item.canonical_path}</span>
          {item.placements.map(place => <span key={place.provider + place.skill_path}>{place.provider} · {place.skill_path}</span>)}
          <span>{item.digest}</span>
        </div>
      </details>
      {!inTab && <AcpSkillInspection item={item} />}
      <AcpSkillHistory item={item} onJump={onClose} />
      {!!selection.visibleTo.length && <SkillReaders readers={selection.visibleTo} targets={item.providers} />}
    </div>
  );
  const sections = !pending && !result && !plan && item && selection.kind === "manage" ? {
    files: inTab ? <>
      <AcpSkillFiles name={item.name} files={item.files ?? []} activePath={file} onOpen={setFile} actions={fork} />
      <details className="shrink-0 space-y-2 border-t pt-3">
        <summary className="cursor-pointer font-medium">{t("skills.editor.details")}</summary>
        {details}
      </details>
    </> : <>{details}{fork}</>,
    versions: <>
      {item.issues.map(issue => <p className="break-all text-destructive" key={issue}>{issue}</p>)}
      {!current && !error && selection.update?.error && <p className="break-all text-destructive">{selection.update.error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {!adopted && <Button size="sm" disabled={item.pinned} onClick={() => change("update", { candidate: selection.update?.candidate ?? undefined })}>
          <ArrowUpCircle />{t(selection.update?.candidate ? "skills.library.viewUpdate" : "skills.library.check")}
        </Button>}
        {!adopted && item.previous && <Button variant="outline" size="sm" onClick={() => change("rollback")}>
          <History />{t("skills.system.previewRollback", { version: item.previous })}
        </Button>}
        <Button variant="outline" size="sm" onClick={() => change("repair")}><Wrench />{t("skills.library.action.repair")}</Button>
        {canBackUp && !!item.issues.length && <Button variant="outline" size="sm" onClick={() => change("repair", { backup: true })}>
          {t("skills.library.backup")}
        </Button>}
        {current && <p role="status">{t("skills.library.upToDate")}</p>}
      </div>
      <div className="space-y-2 border-t pt-3">
        {!adopted && <label className="flex cursor-pointer items-center gap-2">
          <Checkbox checked={pinned} onCheckedChange={setPinned} />{t("skills.library.pin")}
        </label>}
        <label className="flex cursor-pointer items-center gap-2">
          <Checkbox checked={recommended} onCheckedChange={setRecommended} />{t("skills.library.recommend")}
        </label>
        <p className="text-muted-foreground">{t("skills.library.recommendHint")}</p>
        {(pinned !== item.pinned || recommended !== item.recommended) &&
          <Button size="sm" onClick={() => change("preferences", { pinned: adopted ? undefined : pinned, recommended })}>
            {t("skills.library.action.preferences")}
          </Button>}
      </div>
    </>,
    installation: <>
      <div className="space-y-3 border-t pt-3">
        {targets}
        <Button variant="outline" size="sm" onClick={() => change("targets", { ...selected, copies })}>
          {t(hasSkillTargets(selected) ? "skills.library.action.targets" : "skills.library.disable")}
        </Button>
      </div>
      <div className="border-t pb-4 pt-3">
        {adopted
          ? <Button variant="outline" onClick={() => change("return")}>{t("skills.library.action.return")}</Button>
          : <Button variant="destructive" onClick={() => change("uninstall")}><Trash2 />{t("skills.uninstall")}</Button>}
      </div>
    </>,
  } : undefined;
  const content = (
    <>
        {error && <p role="alert" className="break-all rounded-lg bg-destructive/10 p-3 text-destructive">{error}</p>}
        {pending && (
          <div role="status" className="flex items-center gap-2">
            <Loader2 className="size-4 animate-spin" />{t(pending === "preview" ? "skills.library.preparing" : "skills.library.applying")}
            {pending === "preview" && <Button variant="outline" onClick={() => controller.current?.abort()}>{t("skills.adoption.bulk.cancel")}</Button>}
          </div>
        )}
        {selection.kind === "add" && !result && (
          <div className="pb-4" hidden={!!pending || !!plan || !!candidates.length}>
            <AcpSkillSource installed={installed} onSelect={items => {
              setCandidates(items);
              const origin = items[0].source;
              setPinned("git_hub" in origin && !!origin.git_hub.reference);
            }} />
          </div>
        )}
        {!pending && result && (
          <>
            <div className="divide-y rounded-lg border px-3">
              {result.items.map(entry => (
                <div key={entry.name} className="py-2">
                  <div className="flex justify-between gap-2">
                    <span className="break-all font-medium">{entry.name}</span>
                    <span className={entry.error ? "text-destructive" : "text-success"}>{t(`skills.library.${entry.status}`)}</span>
                  </div>
                  {entry.error && <p className="break-all text-destructive">{entry.error}</p>}
                </div>
              ))}
            </div>
            <div className="flex flex-wrap justify-end gap-2 pb-4">
              {failures.length > 0 && <Button variant="outline" onClick={() => void preview(
                changes.filter(change => failures.some(failure => failure.name === change.name)),
              )}>{t("skills.library.retry")}</Button>}
              <Button onClick={onClose}>{t("skills.adoption.bulk.done")}</Button>
            </div>
          </>
        )}
        {!pending && plan && (
          <PlanReview plan={plan} changes={changes} installed={installed} harnesses={harnesses} onApply={names => void apply(names)} onBack={() => {
            setError("");
            if (selection.kind === "batch") onClose();
            else setPlan(null);
          }} />
        )}
        {!pending && !result && !plan && selection.kind === "batch" && (
          <Button variant="outline" onClick={() => void preview(selection.changes)}>{t("skills.system.preview")}</Button>
        )}
        {!pending && !result && !plan && candidates.length > 0 && (
          <>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="icon-sm" aria-label={t("skills.library.back")} onClick={() => setCandidates([])}><ArrowLeft /></Button>
              <p className="line-clamp-2 break-all">{candidates.map(candidate => candidate.name).join(", ")}</p>
            </div>
            {candidates.length === 1 && candidates[0].description && <p className="break-words text-muted-foreground">{candidates[0].description}</p>}
            {targets}
            <label className="flex cursor-pointer items-center gap-2">
              <Checkbox checked={pinned} onCheckedChange={setPinned} />{t("skills.library.pin")}
            </label>
            <Button className="mb-4 self-end" onClick={() => void preview(candidates.map(candidate => ({
              action: "install", name: candidate.name, candidate, ...selected, copies, pinned,
            })))}>{t("skills.system.preview")} ({candidates.length})</Button>
          </>
        )}
        {!inTab && sections && <>{sections.files}{sections.versions}{sections.installation}</>}
    </>
  );
  if (inTab) {
    return (
      <AcpSkillSidebarLayout title={item?.name ?? candidates[0]?.name ?? title} testId="acp-skill-editor"
        sections={sections} sidebar={<>
          <h2 className="break-words text-sm font-semibold">{title}</h2>
          {content}
        </>}>
        <AcpInstalledSkillSource item={item} previewManifest={previewManifest} file={file} onFileChange={setFile} />
      </AcpSkillSidebarLayout>
    );
  }
  return (
    <Sheet open onOpenChange={open => { if (!open && pending !== "apply") onClose(); }}>
      <SheetContent className="w-full max-w-xl gap-4 overflow-y-auto pb-0 text-xs" data-testid="acp-skill-library"
        showCloseButton={pending !== "apply"}>
        <SheetHeader className="border-b pb-3">
          <SheetTitle className="break-all text-base font-semibold tracking-normal text-foreground normal-case">{title}</SheetTitle>
          <SheetDescription className="text-xs">{t("skills.table.label")}</SheetDescription>
        </SheetHeader>
        {content}
      </SheetContent>
    </Sheet>
  );
}

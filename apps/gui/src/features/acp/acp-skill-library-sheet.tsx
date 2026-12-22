import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { ArrowLeft, ArrowUpCircle, GitFork, History, Loader2, Trash2, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { GatewayHttpError } from "@/gateway";
import { AcpSkillTargets, hasSkillTargets, initialSkillTargets, rememberSkillTargets } from "./acp-skill-targets";
import { applyAcpSkills, checkAcpSkillUpdates, previewAcpSkills } from "./acp-api";
import { AcpSkillInspection } from "./acp-skill-inspection";
import { AcpSkillHistory } from "./acp-skill-history";
import { AcpSkillFiles } from "./acp-skill-files";
import { AcpSkillSidebarLayout } from "./acp-skill-sidebar";
import { AcpInstalledSkillSource } from "./acp-skill-monaco";
import { AcpSkillSource } from "./acp-skill-source";
import type {
  HarnessConfig, SkillCandidate, SkillChange, SkillChangeResult, SkillInventoryItem, SkillProviderView, SkillUpdate,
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
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [current, setCurrent] = useState(false);
  const [file, setFile] = useState<string | null>("SKILL.md");
  const controller = useRef<AbortController | null>(null);
  const itemRevision = item?.operation_id;

  useEffect(() => {
    if (!item) return;
    setSelected(initialSkillTargets(item, providers, harnesses, activeHarnessId));
    setCopies(item.copies ?? false);
    setPinned(item.pinned ?? false);
    setRecommended(item.recommended ?? true);
  }, [itemRevision]);

  function notifyOutcome(items: SkillChangeResult["items"]) {
    const failed = items.filter(entry => entry.status === "failed");
    const applied = items.filter(entry => entry.status === "applied");
    const unchanged = items.filter(entry => entry.status === "unchanged");
    if (failed.length > 0) {
      const detail = failed
        .map(entry => `${entry.name}: ${entry.error ?? t("skills.library.failed")}`)
        .join("\n");
      toast.error(detail);
      if (applied.length > 0) {
        toast.success(`${t("skills.library.applied")} (${applied.length}/${items.length})`);
      }
      return;
    }
    if (items.length === 1) {
      const only = items[0];
      const message = `${only.name} · ${t(`skills.library.${only.status}`)}`;
      if (only.status === "unchanged") toast.message(message);
      else toast.success(message);
    } else if (applied.length > 0) {
      toast.success(`${t("skills.library.applied")} (${applied.length}/${items.length})`);
    } else if (unchanged.length > 0) {
      toast.message(`${t("skills.library.unchanged")} (${unchanged.length})`);
    }
  }

  function reportFailure(cause: unknown) {
    if (cause instanceof GatewayHttpError && cause.status === 409 && selection.kind !== "add") {
      toast.error(t("skills.system.changed"));
      onApplied?.();
      if (!inTab) onClose();
      return;
    }
    const message = cause instanceof Error ? cause.message : String(cause);
    setError(message);
    toast.error(message);
  }

  async function execute(requests: SkillChange[]) {
    const abort = new AbortController();
    controller.current = abort;
    setPending(true);
    setError("");
    setCurrent(false);
    try {
      const update = requests[0];
      if (update?.action === "update" && !update.candidate) {
        const [check] = await checkAcpSkillUpdates([update.name], abort.signal);
        if (check.error) throw new Error(check.error);
        if (!check.candidate) {
          setCurrent(true);
          toast.message(t("skills.library.upToDate"));
          return;
        }
        requests = [{ ...update, candidate: check.candidate }];
      }
      const nextPlan = await previewAcpSkills(requests, abort.signal);
      if (abort.signal.aborted) return;
      const applicable = nextPlan.items.filter(entry => !entry.conflicts.length).map(entry => entry.name);
      const blocked: SkillChangeResult["items"] = nextPlan.items
        .filter(entry => entry.conflicts.length)
        .map(entry => ({
          name: entry.name,
          status: "failed",
          error: entry.conflicts.join("\n"),
        }));
      let appliedItems: SkillChangeResult["items"] = [];
      if (applicable.length > 0) {
        const outcome = await applyAcpSkills(nextPlan.plan_id, applicable);
        appliedItems = outcome.items;
        if (selection.kind === "add" && outcome.items.some(entry => entry.status === "applied")) {
          rememberSkillTargets(selected);
        }
        onApplied?.();
      }
      const allItems = [...appliedItems, ...blocked];
      notifyOutcome(allItems);
      const hasFailures = allItems.some(entry => entry.status === "failed");
      if (selection.kind === "batch" || (selection.kind === "add" && !hasFailures)) {
        onClose();
      }
    } catch (cause) {
      if (!abort.signal.aborted) reportFailure(cause);
    } finally {
      if (controller.current === abort) setPending(false);
    }
  }

  useEffect(() => {
    if (selection.kind === "batch") void execute(selection.changes);
    return () => controller.current?.abort();
  }, [selection]);

  function change(action: SkillChange["action"], extra: Partial<SkillChange> = {}) {
    if (item) void execute([{ action, name: item.name, revision: item.operation_id, ...extra }]);
  }

  const targets = (
    <AcpSkillTargets providers={providers} harnesses={harnesses} selected={selected}
      setSelected={setSelected} copies={copies} setCopies={setCopies} fillHeight={inTab} />
  );
  const title = selection.kind === "batch" ? t("skills.library.applying")
    : item?.name ?? t("skills.library.add");
  const fork = item && onFork && <Button variant="outline" size="sm" onClick={() => onFork(item)}>
    <GitFork />{t("skills.studio.fork")}
  </Button>;
  const recommend = item && (
    <div className="shrink-0 space-y-2 border-t pt-3">
      <label className="flex cursor-pointer items-center gap-2">
        <Checkbox checked={recommended} disabled={pending} onCheckedChange={setRecommended} />{t("skills.library.recommend")}
      </label>
      <p className="text-muted-foreground">{t("skills.library.recommendHint")}</p>
      {recommended !== item.recommended &&
        <Button size="sm" disabled={pending} onClick={() => change("preferences", { pinned: adopted ? undefined : pinned, recommended })}>
          {pending && <Loader2 className="animate-spin" />}
          {t("skills.library.action.preferences")}
        </Button>}
    </div>
  );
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
  const sections = item && selection.kind === "manage" ? {
    files: inTab ? <>
      <AcpSkillFiles name={item.name} files={item.files ?? []} activePath={file} onOpen={setFile} />
      <details className="shrink-0 space-y-2 border-t pt-3">
        <summary className="cursor-pointer font-medium">{t("skills.editor.details")}</summary>
        {details}
      </details>
    </> : <>{details}{fork}</>,
    versions: <>
      {error && <p role="alert" className="break-all rounded-lg bg-destructive/10 p-3 text-destructive">{error}</p>}
      {item.issues.map(issue => <p className="break-all text-destructive" key={issue}>{issue}</p>)}
      {!current && !error && selection.update?.error && <p className="break-all text-destructive">{selection.update.error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {fork}
        {!adopted && <Button size="sm" disabled={pending || item.pinned} onClick={() => change("update", { candidate: selection.update?.candidate ?? undefined })}>
          {pending ? <Loader2 className="animate-spin" /> : <ArrowUpCircle />}
          {t(selection.update?.candidate ? "skills.library.action.update" : "skills.library.check")}
        </Button>}
        {!adopted && item.previous && <Button variant="outline" size="sm" disabled={pending} onClick={() => change("rollback")}>
          <History />{t("skills.system.rollbackTo", { version: item.previous })}
        </Button>}
        <Button variant="outline" size="sm" disabled={pending} onClick={() => change("repair")}><Wrench />{t("skills.library.action.repair")}</Button>
        {canBackUp && !!item.issues.length && <Button variant="outline" size="sm" disabled={pending} onClick={() => change("repair", { backup: true })}>
          {t("skills.library.backup")}
        </Button>}
        {current && <p role="status">{t("skills.library.upToDate")}</p>}
      </div>
      <div className="space-y-2 border-t pt-3">
        {!adopted && <label className="flex cursor-pointer items-center gap-2">
          <Checkbox checked={pinned} disabled={pending} onCheckedChange={setPinned} />{t("skills.library.pin")}
        </label>}
        {pinned !== item.pinned &&
          <Button size="sm" disabled={pending} onClick={() => change("preferences", { pinned: adopted ? undefined : pinned, recommended })}>
            {pending && <Loader2 className="animate-spin" />}
            {t("skills.library.action.preferences")}
          </Button>}
      </div>
    </>,
    installation: inTab ? (
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        {error && <p role="alert" className="shrink-0 break-all rounded-lg bg-destructive/10 p-3 text-destructive">{error}</p>}
        <fieldset disabled={pending} className="contents">
          {targets}
        </fieldset>
        {recommend}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          {adopted
            ? <Button variant="outline" size="sm" disabled={pending} onClick={() => change("return")}>{t("skills.library.action.return")}</Button>
            : <Button variant="destructive" size="sm" disabled={pending} onClick={() => change("uninstall")}><Trash2 />{t("skills.uninstall")}</Button>}
          <Button size="sm" disabled={pending} onClick={() => change("targets", { ...selected, copies })}>
            {pending && <Loader2 className="animate-spin" />}
            {t(hasSkillTargets(selected) ? "skills.library.action.targets" : "skills.library.disable")}
          </Button>
        </div>
      </div>
    ) : (
      <>
        <div className="space-y-3 border-t pt-3">
          <fieldset disabled={pending} className="contents">
            {targets}
          </fieldset>
          <Button variant="outline" size="sm" disabled={pending} onClick={() => change("targets", { ...selected, copies })}>
            {pending && <Loader2 className="animate-spin" />}
            {t(hasSkillTargets(selected) ? "skills.library.action.targets" : "skills.library.disable")}
          </Button>
        </div>
        {recommend}
        <div className="border-t pb-4 pt-3">
          {adopted
            ? <Button variant="outline" disabled={pending} onClick={() => change("return")}>{t("skills.library.action.return")}</Button>
            : <Button variant="destructive" disabled={pending} onClick={() => change("uninstall")}><Trash2 />{t("skills.uninstall")}</Button>}
        </div>
      </>
    ),
  } : undefined;
  const content = (
    <>
        {error && !sections && <p role="alert" className="break-all rounded-lg bg-destructive/10 p-3 text-destructive">{error}</p>}
        {pending && !sections && (
          <div role="status" className="flex items-center gap-2">
            <Loader2 className="size-4 animate-spin" />{t("skills.library.applying")}
          </div>
        )}
        {selection.kind === "add" && (
          <div className="pb-4" hidden={pending || !!candidates.length}>
            <AcpSkillSource installed={installed} onSelect={items => {
              setCandidates(items);
              const origin = items[0].source;
              setPinned("git_hub" in origin && !!origin.git_hub.reference);
            }} />
          </div>
        )}
        {!pending && selection.kind === "batch" && (
          <Button variant="outline" onClick={() => void execute(selection.changes)}>{t("skills.system.apply")}</Button>
        )}
        {!pending && candidates.length > 0 && (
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
            <Button className="mb-4 self-end" onClick={() => void execute(candidates.map(candidate => ({
              action: "install", name: candidate.name, candidate, ...selected, copies, pinned,
            })))}>{t("skills.library.action.install")} ({candidates.length})</Button>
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
    <Sheet open onOpenChange={open => { if (!open && !pending) onClose(); }}>
      <SheetContent className="w-full max-w-xl gap-4 overflow-y-auto pb-0 text-xs" data-testid="acp-skill-library"
        showCloseButton={!pending}>
        <SheetHeader className="border-b pb-3">
          <SheetTitle className="break-all text-base font-semibold tracking-normal text-foreground normal-case">{title}</SheetTitle>
          <SheetDescription className="text-xs">{t("skills.table.label")}</SheetDescription>
        </SheetHeader>
        {content}
      </SheetContent>
    </Sheet>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpCircle, FolderInput, Layers, Package, PenLine, Pin, Plus, RefreshCw, Search, Settings2 } from "lucide-react";
import { toast } from "sonner";
import { useActiveEditorContext } from "@/app/workbench/active-editor-context";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import {
  checkAcpSkillUpdates,
  fetchAcpSkillInventory,
  fetchAcpSkillProviders,
  fetchAcpSystemSkills,
  fetchAcpSkills,
} from "./acp-api";
import { ensureAcpLoaded, useAcpState } from "./acp-store";
import { AcpBundledSkillSettings } from "./acp-bundled-skill-settings";
import { AcpBulkSkillAdoptionDialog } from "./acp-bulk-skill-adoption-dialog";
import { AcpManagedSkillDialog, type ManagedSkillSelection } from "./acp-managed-skill-dialog";
import { AcpSkillLibrarySheet, type SkillLibrarySelection } from "./acp-skill-library-sheet";
import { AcpSkillCollections } from "./acp-skill-collections";
import { AcpSkillStudio } from "./acp-skill-studio";
import { SKILL_BATCH_LIMIT } from "./acp-types";
import type {
  AcpSystemSkill,
  DiscoveredSkill,
  SkillChange,
  SkillDiscoveryResult,
  SkillInventoryItem,
  SkillProviderView,
  SkillUpdate,
} from "./acp-types";

const SKILLS_PER_PAGE = 20;

type SkillRow = {
  key: string;
  name: string;
  description?: string | null;
  source: string;
  paths: string[];
  visibleTo: string[];
  record?: SkillInventoryItem;
  system?: AcpSystemSkill;
  discovered?: DiscoveredSkill;
};

// Keep the installation visible even when missing from every scan root.
// Link aliases collapse by path, independently installed namesakes stay separate.
function libraryRows(
  installed: SkillInventoryItem[],
  scanned: DiscoveredSkill[],
  catalog: AcpSystemSkill[],
  labels: { system: string; local: string; archive: string; adopted: string },
): SkillRow[] {
  const bundled = catalog.map((system): SkillRow => ({
    key: "system:" + system.id, name: system.id, source: labels.system, system, paths: [], visibleTo: [],
  }));
  const rows = [...bundled];
  const byPath = new Map<string, SkillRow>();
  for (const record of installed) {
    const source = record.source;
    const system = source && "system" in source ? bundled.find(row => row.name === source.system.id) : undefined;
    const origin = source && "git_hub" in source ? source.git_hub.repo
      : source && "adopted" in source ? labels.adopted
      : source && "archive" in source ? labels.archive : labels.local;
    const row = system ?? {
      key: "install:" + record.destination_identity + ":" + record.name,
      name: record.name, source: origin, paths: [], visibleTo: [],
    };
    row.record = record;
    row.description = record.description;
    row.visibleTo = record.visible_to ?? [];
    row.paths = [...new Set([record.canonical_path, ...record.placements.map(place => place.skill_path)])];
    for (const path of row.paths) byPath.set(path, row);
    if (!system) rows.push(row);
  }
  for (const skill of scanned) {
    if (skill.scope !== "global") continue;
    const row = byPath.get(skill.directory_path) ?? byPath.get(skill.canonical_directory_path ?? "");
    if (row) {
      row.description ??= skill.description;
      row.visibleTo = [...new Set([...row.visibleTo, ...skill.visible_to])];
      row.paths = [...new Set([...row.paths, skill.directory_path])];
      if (row.discovered && skill.source_kind === "home" && (
        row.discovered.source_kind !== "home" || skill.canonical_directory_path === skill.directory_path
      )) row.discovered = skill;
    } else {
      const discovered = {
        key: "discovered:" + skill.id, name: skill.name, description: skill.description,
        source: skill.source_label, paths: [skill.directory_path], visibleTo: skill.visible_to, discovered: skill,
      };
      rows.push(discovered);
      byPath.set(skill.directory_path, discovered);
      if (skill.canonical_directory_path) byPath.set(skill.canonical_directory_path, discovered);
    }
  }
  return rows;
}

function updatable(item: SkillInventoryItem) {
  return item.source && !("system" in item.source) && !("adopted" in item.source) && !item.pinned;
}

export function AcpSkillsPanel() {
  const { t } = useTranslation("acp");
  const { skillsRevision, sessions, harnesses } = useAcpState();
  const { editor } = useActiveEditorContext();
  const session = editor?.kind === "acp-session" ? sessions.find(item => item.id === editor.params.sessionId) : null;
  const [scan, setScan] = useState<SkillDiscoveryResult | null>(null);
  const [providers, setProviders] = useState<SkillProviderView[]>([]);
  const enabledHarnesses = harnesses.filter(harness => harness.enabled && providers.some(provider => provider.id === harness.preset));
  const [catalog, setCatalog] = useState<AcpSystemSkill[]>([]);
  const [system, setSystem] = useState<AcpSystemSkill | null>(null);
  const [managedSelection, setManagedSelection] = useState<ManagedSkillSelection | null>(null);
  const [bulkAdoptionOpen, setBulkAdoptionOpen] = useState(false);
  const [sheet, setSheet] = useState<SkillLibrarySelection | null>(null);
  const [tool, setTool] = useState<"collections" | "selection" | "studio" | SkillInventoryItem | null>(null);
  const [installed, setInstalled] = useState<SkillInventoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [page, setPage] = useState(0);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [updates, setUpdates] = useState(new Map<string, SkillUpdate>());
  const [updateSummary, setUpdateSummary] = useState<{ count: number; failed: number } | null>(null);
  const [checking, setChecking] = useState(false);
  const check = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const load = useCallback(async (refresh = false) => {
    const request = ++generation.current;
    setLoading(true);
    try {
      const [discovery, targets, inventory, bundled] = await Promise.all([
        fetchAcpSkills({ refresh }), fetchAcpSkillProviders(), fetchAcpSkillInventory(), fetchAcpSystemSkills(),
      ]);
      if (request !== generation.current) return;
      setScan(discovery);
      setProviders(targets);
      setInstalled(inventory.filter(entry => entry.scope === "global"));
      setCatalog(bundled);
    } catch (cause) {
      if (request === generation.current) toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    ensureAcpLoaded();
    void load();
    return () => {
      generation.current++;
      check.current?.abort();
    };
  }, [load, skillsRevision]);

  const rows = useMemo(() => libraryRows(installed, scan?.skills ?? [], catalog, {
    system: t("skills.system.source"), local: t("skills.source.local_dir"), archive: t("skills.source.archive"),
    adopted: t("skills.library.filters.adopted"),
  }), [installed, scan, catalog, t]);
  const harnessNames = new Map(harnesses.map(harness => [harness.id, harness.name]));
  const needle = query.toLowerCase().trim();
  const filtered = rows.filter(row => {
    const update = row.record && updates.get(row.record.operation_id);
    if (filter === "updates" && !update?.candidate) return false;
    if (filter === "issues" && !row.record?.issues.length && !update?.error) return false;
    if (filter === "managed" && !row.record) return false;
    if (filter === "stored" && (!row.record?.managed_layout || row.record.placements.length)) return false;
    if (filter === "system" && !row.system) return false;
    if (filter === "discovered" && !row.discovered) return false;
    if (["git_hub", "adopted", "local_dir", "archive"].includes(filter) &&
      (!row.record?.source || !(filter in row.record.source))) return false;
    if (filter.startsWith("harness:") && !row.record?.harness_ids?.includes(filter.slice(8))) return false;
    if (filter.startsWith("provider:") && !row.visibleTo.includes(filter.slice(9))) return false;
    const named = row.record?.harness_ids?.map(id => harnessNames.get(id) ?? id) ?? [];
    return !needle || [row.name, row.description, row.source, ...row.paths, ...row.visibleTo, ...named]
      .some(text => text?.toLowerCase().includes(needle));
  });
  const pageCount = Math.max(1, Math.ceil(filtered.length / SKILLS_PER_PAGE));
  const currentPage = Math.min(page, pageCount - 1);
  const visibleRows = filtered.slice(currentPage * SKILLS_PER_PAGE, (currentPage + 1) * SKILLS_PER_PAGE);
  const selected = installed.filter(item => checked.has(item.operation_id));
  const selectable = filtered.flatMap(row => row.record && !row.system ? [row.record.operation_id] : []);
  const selectionCount = selectable.filter(id => checked.has(id)).length;
  const selectionLimit = selectable.length + selected.length - selectionCount > SKILL_BATCH_LIMIT;
  const candidates = (selected.length ? selected : installed).filter(updatable);
  const selectedUpdates: SkillChange[] = [];
  for (const item of selected) {
    const candidate = updates.get(item.operation_id)?.candidate;
    if (candidate) selectedUpdates.push({ action: "update", name: item.name, revision: item.operation_id, candidate });
  }

  async function checkUpdates() {
    const abort = new AbortController();
    check.current = abort;
    setChecking(true);
    setUpdateSummary(null);
    const checkedUpdates = new Map<string, SkillUpdate>();
    try {
      for (let index = 0; index < candidates.length; index += SKILL_BATCH_LIMIT) {
        const batch = candidates.slice(index, index + SKILL_BATCH_LIMIT);
        const available = await checkAcpSkillUpdates(batch.map(item => item.name), abort.signal);
        for (const update of available) {
          const item = batch.find(entry => entry.name === update.name);
          if (item) checkedUpdates.set(item.operation_id, update);
        }
      }
      setUpdates(previous => new Map([...previous, ...checkedUpdates]));
      const results = [...checkedUpdates.values()];
      setUpdateSummary({
        count: results.filter(update => update.candidate).length,
        failed: results.filter(update => update.error).length,
      });
    } catch (cause) {
      if (!abort.signal.aborted) toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="acp-skills-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative min-w-0 flex-1 basis-44">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={event => { setQuery(event.target.value); setPage(0); }}
            placeholder={t("skills.searchPlaceholder")} className="h-8 pl-8 text-xs" />
        </div>
        <select className="h-8 max-w-40 rounded-lg border bg-background px-2 text-xs" aria-label={t("skills.library.filter")}
          value={filter} onChange={event => { setFilter(event.target.value); setPage(0); }}>
          {["all", "managed", "updates", "issues", "stored"].map(key => (
            <option key={key} value={key}>{t(`skills.library.filters.${key}`)}</option>
          ))}
          <optgroup label={t("skills.table.source")}>
            {["git_hub", "local_dir", "archive"].map(key => <option key={key} value={key}>{t(`skills.source.${key}`)}</option>)}
            {["adopted", "system", "discovered"].map(key => <option key={key} value={key}>{t(`skills.library.filters.${key}`)}</option>)}
          </optgroup>
          {!!enabledHarnesses.length && <optgroup label={t("skills.system.globalHarnesses")}>
            {enabledHarnesses.map(harness => <option key={harness.id} value={"harness:" + harness.id}>{harness.name}</option>)}
          </optgroup>}
          <optgroup label={t("skills.table.visibleTo")}>
            {providers.map(provider => <option key={provider.id} value={"provider:" + provider.id}>{provider.display_name}</option>)}
          </optgroup>
        </select>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button size="icon-sm" variant="ghost" disabled={loading} aria-label={t("harnesses.refresh")}
            title={t("harnesses.refresh")} onClick={() => void load(true)}>
            <RefreshCw className={cn(loading && "animate-spin")} />
          </Button>
          <Button size="sm" variant="outline" disabled={!candidates.length && !checking}
            onClick={() => checking ? check.current?.abort() : void checkUpdates()}>
            <ArrowUpCircle />{t(checking ? "skills.library.stopCheck" : "skills.library.check")}
          </Button>
          <Button size="sm" onClick={() => setSheet({ kind: "add" })} disabled={loading}>
            <Plus />{t("skills.library.add")}
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{t("skills.resultsCount", { count: filtered.length })} · {t("skills.rootsScanned", { count: scan?.sources.length ?? 0 })}</span>
        {updateSummary && <span role="status">{t("skills.library.updateCount", updateSummary)}</span>}
        <div className="ml-auto flex flex-wrap gap-1">
          {rows.some(row => row.discovered?.source_kind === "home") && (
            <Button size="xs" variant="ghost" disabled={loading} onClick={() => setBulkAdoptionOpen(true)}>
              <FolderInput />{t("skills.adoption.bulk.action")}
            </Button>
          )}
          <Button size="xs" variant="ghost" disabled={loading} onClick={() => setTool("collections")}>
            <Layers />{t("skills.collections.title")}
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setTool("studio")}>
            <PenLine />{t("skills.studio.title")}
          </Button>
        </div>
      </div>
      {selected.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 p-2 text-xs">
          <span>{t("skills.adoption.bulk.filterSelected", { count: selected.length })}</span>
          <Button size="xs" variant="ghost" onClick={() => setChecked(new Set())}>{t("skills.library.clear")}</Button>
          <Button size="xs" className="ml-auto" variant="outline" onClick={() => setTool("selection")}>
            {t("skills.collections.selection")}
          </Button>
          <Button size="xs" variant="outline" onClick={() => setSheet({
            kind: "batch", changes: selected.map(item => ({
              name: item.name, revision: item.operation_id, action: "targets", providers: [], harness_ids: [],
            })),
          })}>{t("skills.library.disable")}</Button>
          <Button size="xs" disabled={!selectedUpdates.length}
            onClick={() => setSheet({ kind: "batch", changes: selectedUpdates })}>
            {t("skills.library.action.update")} ({selectedUpdates.length})
          </Button>
        </div>
      )}
      <div className="overflow-hidden rounded-xl border bg-card">
        <Table aria-label={t("skills.table.label")} className="table-fixed text-xs">
          <TableHeader className="bg-muted/40">
            <TableRow>
              <TableHead className="w-[38%] pl-3" scope="col">
                <div className="flex items-center gap-2">
                  {!!selectable.length && <Checkbox
                    aria-label={t("skills.library.selectFiltered", { count: selectable.length })}
                    title={selectionLimit ? t("skills.library.limit", { count: SKILL_BATCH_LIMIT }) : undefined}
                    checked={selectionCount === selectable.length}
                    indeterminate={selectionCount > 0 && selectionCount < selectable.length}
                    disabled={selectionLimit}
                    onCheckedChange={on => {
                      const next = new Set(checked);
                      for (const id of selectable) {
                        if (on) next.add(id);
                        else next.delete(id);
                      }
                      setChecked(next);
                    }} />}
                  {t("skills.table.skill")}
                </div>
              </TableHead>
              <TableHead className="w-[30%]" scope="col">{t("skills.table.source")}</TableHead>
              <TableHead scope="col">{t("skills.table.visibleTo")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {!visibleRows.length && (
              <TableRow>
                <TableCell colSpan={3} className="h-20 whitespace-normal text-center text-muted-foreground">
                  {t(loading ? "skills.adoption.bulk.scanning" : "skills.empty")}
                </TableCell>
              </TableRow>
            )}
            {visibleRows.map(({ key, name, description, source, paths, visibleTo, record, system, discovered }) => {
              const update = record && updates.get(record.operation_id);
              const candidate = update?.candidate;
              const issue = record?.issues[0] ?? update?.error;
              const external = record && !system;
              const assigned = record?.providers?.filter(id => visibleTo.includes(id)) ?? [];
              const shown = (assigned.length && visibleTo.length > 4 ? assigned : visibleTo).slice(0, 4);
              const open = () => {
                if (system) setSystem(system);
                else if (record) setSheet({ kind: "manage", item: record, visibleTo, update });
              };
              return (
                <TableRow key={key}>
                  <TableCell className="whitespace-normal py-3 pl-3">
                    <div className="flex items-start gap-2">
                      {external && (
                        <Checkbox className="mt-0.5" aria-label={t("skills.library.select", { name })}
                          checked={checked.has(record.operation_id)}
                          disabled={selected.length >= SKILL_BATCH_LIMIT && !checked.has(record.operation_id)}
                          onCheckedChange={on => {
                            const next = new Set(checked);
                            if (on) next.add(record.operation_id);
                            else next.delete(record.operation_id);
                            setChecked(next);
                          }} />
                      )}
                      <div className="min-w-0 space-y-1">
                        {record || system
                          ? <button className="break-all text-left font-semibold hover:text-primary hover:underline" onClick={open}>{name}</button>
                          : <span className="break-all font-medium">{name}</span>}
                        {description && <p className="line-clamp-2 break-words text-muted-foreground" title={description}>{description}</p>}
                        {record && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="secondary" className="text-[10px]">{t("skills.managedBadge")}</Badge>
                            {record.pinned && <Pin aria-label={t("skills.library.pin")} className="size-3" />}
                            <code className="break-all text-[11px] text-muted-foreground">{record.version ?? record.commit?.slice(0, 10)}</code>
                            {issue ? <span className="line-clamp-2 break-all text-destructive" title={issue}>{issue}</span>
                              : candidate ? <Button size="xs" variant="link" onClick={() => setSheet({
                                kind: "batch", changes: [{ action: "update", name, revision: record.operation_id, candidate }],
                              })}>{t("skills.library.viewUpdate")}</Button>
                              : record.managed_layout && !record.placements.length && <span className="text-muted-foreground">{t("skills.library.libraryOnly")}</span>}
                          </div>
                        )}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    <p className="break-all font-medium">{source}</p>
                    {paths.slice(0, 2).map(path => <code key={path} title={path} className="mt-1 block truncate text-[11px] text-muted-foreground">{path}</code>)}
                    {paths.length > 2 && <span className="text-muted-foreground" title={paths.join("\n")}>+{paths.length - 2}</span>}
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1" title={visibleTo.join(", ")}>
                        {shown.map(preset => <span key={preset} className="max-w-full break-all rounded bg-muted px-1 text-muted-foreground">{preset}</span>)}
                        {visibleTo.length > shown.length && <span className="text-muted-foreground">+{visibleTo.length - shown.length}</span>}
                        {!visibleTo.length && <span className="text-muted-foreground">—</span>}
                      </div>
                      <div className="ml-auto flex flex-wrap gap-1">
                        {(record || system) && (
                          <Button size="icon-xs" variant="ghost" aria-label={t("skills.system.manage")}
                            title={t("skills.system.manage")} onClick={open}><Settings2 /></Button>
                        )}
                        {discovered?.source_kind === "home" && (
                          <Button size="icon-xs" variant="ghost" aria-label={t("skills.adoption.adopt")} title={t("skills.adoption.adopt")}
                            onClick={() => setManagedSelection({ name, target: { kind: "discovered", id: discovered.id } })}>
                            <FolderInput />
                          </Button>
                        )}
                      </div>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      {pageCount > 1 && (
        <nav aria-label={t("skills.table.pagination")} className="flex flex-wrap items-center justify-end gap-2">
          <span aria-live="polite" className="text-xs text-muted-foreground">
            {t("skills.table.page", { page: currentPage + 1, total: pageCount })}
          </span>
          <Button size="xs" variant="outline" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            {t("skills.table.previous")}
          </Button>
          <Button size="xs" variant="outline" disabled={currentPage + 1 === pageCount} onClick={() => setPage(currentPage + 1)}>
            {t("skills.table.next")}
          </Button>
        </nav>
      )}
      <Dialog open={system !== null} onOpenChange={open => { if (!open) { setSystem(null); void load(true); } }}>
        {system && (
          <DialogContent className="max-h-[85vh] gap-4 overflow-y-auto sm:max-w-xl">
            <DialogHeader className="border-b border-border/60 pb-3">
              <div className="flex items-center gap-2.5 pr-6">
                <Package className="size-4" aria-hidden="true" />
                <div className="min-w-0 space-y-0.5">
                  <DialogTitle className="truncate font-mono text-sm font-semibold">{system.id}</DialogTitle>
                  <DialogDescription className="text-xs">{t("skills.system.manageDescription")}</DialogDescription>
                </div>
              </div>
            </DialogHeader>
            <AcpBundledSkillSettings providers={providers} skill={system} />
          </DialogContent>
        )}
      </Dialog>
      {bulkAdoptionOpen && (
        <AcpBulkSkillAdoptionDialog onClose={() => setBulkAdoptionOpen(false)} onApplied={() => void load(true)} />
      )}
      {managedSelection && (
        <AcpManagedSkillDialog selection={managedSelection} providers={providers}
          onClose={() => setManagedSelection(null)}
          onApplied={() => { setManagedSelection(null); void load(true); }} />
      )}
      {sheet && (
        <AcpSkillLibrarySheet selection={sheet} providers={providers} harnesses={enabledHarnesses}
          activeHarnessId={session?.harness_id} installed={new Map(rows.map(row => [row.name, row.record]))}
          onClose={() => setSheet(null)}
          onFork={item => { setSheet(null); setTool(item); }}
          onApplied={() => { setChecked(new Set()); setUpdateSummary(null); void load(true); }} />
      )}
      {(tool === "collections" || tool === "selection") && (
        <AcpSkillCollections providers={providers} harnesses={enabledHarnesses} activeHarnessId={session?.harness_id}
          installed={installed.filter(item => !item.source || !("system" in item.source))}
          selection={tool === "selection" ? selected : undefined} onClose={() => setTool(null)}
          onAssign={changes => { setTool(null); setSheet({ kind: "batch", changes }); }}
          onApplied={() => void load(true)} />
      )}
      {tool && (tool === "studio" || typeof tool === "object") && (
        <AcpSkillStudio from={tool === "studio" ? undefined : tool} harnesses={enabledHarnesses}
          activeHarnessId={session?.harness_id} onClose={() => setTool(null)}
          onInstall={candidate => { setTool(null); setSheet({ kind: "add", candidate }); }} />
      )}
    </div>
  );
}

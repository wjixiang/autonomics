import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Folder, FolderInput, GitBranch, Link2, Package, RefreshCw, Search, Settings2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { GatewayHttpError } from "@/gateway";
import { cn } from "@/lib/utils";
import {
  fetchAcpSkillProviders,
  fetchAcpSystemSkills,
  fetchAcpSkills,
  fetchInstalledAcpSkills,
  installAcpSkill,
  uninstallAcpSkill,
} from "./acp-api";
import { useAcpState } from "./acp-store";
import { AcpBundledSkillSettings } from "./acp-bundled-skill-settings";
import { AcpBulkSkillAdoptionDialog } from "./acp-bulk-skill-adoption-dialog";
import { AcpManagedSkillDialog, type ManagedSkillSelection } from "./acp-managed-skill-dialog";
import type {
  AcpSystemSkill,
  ManagedSkillInstall,
  SkillDiscoveryResult,
  SkillInstallSource,
  SkillProviderView,
} from "./acp-types";

const SKILLS_PER_PAGE = 20;

export function AcpSkillsPanel() {
  const { t } = useTranslation("acp");
  const acp = useAcpState();

  const [result, setResult] = useState<SkillDiscoveryResult | null>(null);
  const [providers, setProviders] = useState<SkillProviderView[]>([]);
  const [catalog, setCatalog] = useState<AcpSystemSkill[]>([]);
  const [selectedSkill, setSelectedSkill] = useState<AcpSystemSkill | null>(null);
  const [managedSelection, setManagedSelection] = useState<ManagedSkillSelection | null>(null);
  const [bulkAdoptionOpen, setBulkAdoptionOpen] = useState(false);
  const [installed, setInstalled] = useState<ManagedSkillInstall[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);

  // Install form state
  const [sourceKind, setSourceKind] = useState<"git_hub" | "local_dir" | "archive">("git_hub");
  const [sourceValue, setSourceValue] = useState("");
  const [githubSubpath, setGithubSubpath] = useState("");
  const [selectedProviders, setSelectedProviders] = useState<string[]>(["codex", "claude-code"]);
  const [installing, setInstalling] = useState(false);
  const [removingKey, setRemovingKey] = useState<string | null>(null);

  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    try {
      const [scan, provs, managed, bundled] = await Promise.all([
        fetchAcpSkills({ refresh }),
        fetchAcpSkillProviders(),
        fetchInstalledAcpSkills(),
        fetchAcpSystemSkills().catch((cause: unknown) => {
          if (!(cause instanceof GatewayHttpError && cause.status === 404)) {
            toast.error(cause instanceof Error ? cause.message : String(cause));
          }
          return [];
        }),
      ]);
      setResult(scan);
      setProviders(provs);
      setInstalled(managed.filter(entry => entry.scope === "global"));
      setCatalog(bundled);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load, acp.skillsRevision]);

  const managedPaths = useMemo(
    () => new Set(installed.flatMap(entry => [entry.canonical_path, ...entry.placements.map(place => place.skill_path)])),
    [installed],
  );
  const hasAdoptableSkills = result?.skills.some(skill =>
    skill.scope === "global" && skill.source_kind === "home"
      && !managedPaths.has(skill.directory_path) && !managedPaths.has(skill.canonical_directory_path ?? ""),
  );

  const { bundledInstalls, bundledPaths } = useMemo(() => {
    const bundledIds = new Set(catalog.map(skill => skill.id));
    const bundledInstalls = new Map<string, {
      paths: Set<string>;
      visibleTo: Set<string>;
    }>();
    const bundledPaths = new Map<string, string>();
    for (const record of installed) {
      if (!record.source || !("system" in record.source)) continue;
      const id = record.source.system.id;
      if (!bundledIds.has(id)) continue;
      const install = bundledInstalls.get(id) ?? {
        paths: new Set<string>(),
        visibleTo: new Set<string>(),
      };
      install.paths.add(record.canonical_path);
      bundledPaths.set(record.canonical_path, id);
      for (const placement of record.placements) {
        install.paths.add(placement.skill_path);
        bundledPaths.set(placement.skill_path, id);
        install.visibleTo.add(placement.provider);
      }
      bundledInstalls.set(id, install);
    }
    for (const skill of result?.skills ?? []) {
      const id = bundledPaths.get(skill.directory_path) ?? bundledPaths.get(skill.canonical_directory_path ?? "");
      const install = id && bundledInstalls.get(id);
      if (install) skill.visible_to.forEach(provider => install.visibleTo.add(provider));
    }
    return { bundledInstalls, bundledPaths };
  }, [catalog, installed, result]);

  const filteredSkills = useMemo(() => {
    const items = (result?.skills ?? []).filter(skill => skill.scope === "global"
      && !bundledPaths.has(skill.directory_path) && !bundledPaths.has(skill.canonical_directory_path ?? ""));
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter(
      (skill) =>
        skill.name.toLowerCase().includes(needle) ||
        (skill.description?.toLowerCase().includes(needle) ?? false) ||
        skill.source_label.toLowerCase().includes(needle) ||
        skill.visible_to.some((p) => p.toLowerCase().includes(needle)),
    );
  }, [result, query, bundledPaths]);

  const bundledLabel = t("skills.system.source");
  const needle = query.trim().toLowerCase();
  const bundledMatches = catalog.map(skill => {
    const install = bundledInstalls.get(skill.id);
    return {
      key: `bundled:${skill.id}`,
      name: skill.id,
      description: undefined,
      source: bundledLabel,
      sourcePaths: install ? [...install.paths] : [],
      visibleTo: install ? [...install.visibleTo] : [],
      managed: Boolean(install),
      bundled: skill,
      adoptionId: null,
    };
  }).filter(row => row.name.toLowerCase().includes(needle) || bundledLabel.toLowerCase().includes(needle)
    || row.visibleTo.some(provider => provider.toLowerCase().includes(needle)));
  const managedExternal = installed.filter(entry => !entry.source || !("system" in entry.source));

  const rows = [
    ...bundledMatches,
    ...filteredSkills.map(skill => {
      const managed = managedPaths.has(skill.directory_path) || managedPaths.has(skill.canonical_directory_path ?? "");
      return {
        key: `discovered:${skill.id}`,
        name: skill.name,
        description: skill.description,
        source: skill.source_label,
        sourcePaths: [skill.directory_path],
        visibleTo: skill.visible_to,
        managed,
        bundled: null,
        adoptionId: skill.source_kind === "home" && !managed ? skill.id : null,
      };
    }),
  ];
  const pageCount = Math.max(1, Math.ceil(rows.length / SKILLS_PER_PAGE));
  const currentPage = Math.min(page, pageCount - 1);
  const visibleRows = rows.slice(currentPage * SKILLS_PER_PAGE, (currentPage + 1) * SKILLS_PER_PAGE);

  const toggleProvider = (id: string) => {
    setSelectedProviders((prev) =>
      prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id],
    );
  };

  const handleInstall = async () => {
    if (installing || !sourceValue.trim()) return;
    setInstalling(true);
    try {
      const source: SkillInstallSource =
        sourceKind === "git_hub"
          ? {
              git_hub: {
                repo: sourceValue.trim(),
                path: githubSubpath.trim() || null,
              },
            }
          : sourceKind === "local_dir"
            ? { local_dir: { path: sourceValue.trim() } }
            : { archive: { path: sourceValue.trim() } };
      const outcome = await installAcpSkill({
        source,
        providers: selectedProviders,
      });
      toast.success(t("skills.installedToast", { name: outcome.name, status: outcome.status }));
      setSourceValue("");
      setGithubSubpath("");
      await load(true);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setInstalling(false);
    }
  };

  const handleUninstall = async (entry: ManagedSkillInstall) => {
    const key = `${entry.name}:${entry.destination_identity}`;
    setRemovingKey(key);
    try {
      await uninstallAcpSkill({ name: entry.name });
      toast.success(t("skills.uninstalledToast", { name: entry.name }));
      await load(true);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRemovingKey(null);
    }
  };

  return (
    <div className="flex flex-col gap-5" data-testid="acp-skills-panel">
      {/* Transactional Install Form */}
      <section className="space-y-3 rounded-xl border bg-card p-4 text-xs">
        <Tabs
          value={sourceKind}
          onValueChange={(value) => {
            if (value === "git_hub" || value === "local_dir" || value === "archive") {
              setSourceKind(value);
            }
          }}
          className="gap-3"
        >
          <TabsList className="gap-1 rounded-xl border border-border/60 bg-background p-1 shadow-xs group-data-horizontal/tabs:h-auto dark:border-border/70 dark:bg-secondary/80">
            {(
              [
                { id: "git_hub", icon: GitBranch },
                { id: "local_dir", icon: Folder },
                { id: "archive", icon: Package },
              ] as const
            ).map(({ id, icon: Icon }) => (
              <TabsTrigger
                key={id}
                value={id}
                className="h-auto flex-none rounded-[10px] border-0 px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground data-active:bg-invert data-active:text-invert-foreground data-active:shadow-sm dark:data-active:border-0 dark:data-active:bg-background dark:data-active:text-invert-foreground dark:data-active:shadow-sm"
              >
                <Icon className="size-3.5" />
                {t(`skills.source.${id}`)}
              </TabsTrigger>
            ))}
          </TabsList>

          <TabsContent value="git_hub" className="grid gap-2 sm:grid-cols-2">
            <Input
              value={sourceValue}
              onChange={(e) => setSourceValue(e.target.value)}
              placeholder="owner/repo or https://github.com/..."
              className="h-8 font-mono text-xs"
            />
            <Input
              value={githubSubpath}
              onChange={(e) => setGithubSubpath(e.target.value)}
              placeholder={t("skills.githubSubpathPlaceholder")}
              className="h-8 font-mono text-xs"
            />
          </TabsContent>

          <TabsContent value="local_dir">
            <Input
              value={sourceValue}
              onChange={(e) => setSourceValue(e.target.value)}
              placeholder="/path/to/skill-folder"
              className="h-8 font-mono text-xs"
            />
          </TabsContent>

          <TabsContent value="archive">
            <Input
              value={sourceValue}
              onChange={(e) => setSourceValue(e.target.value)}
              placeholder="/path/to/skill.tar.gz or .zip"
              className="h-8 font-mono text-xs"
            />
          </TabsContent>
        </Tabs>

        <div className="space-y-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">
            {t("skills.targetProviders")}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {providers.slice(0, 16).map((prov) => {
              const selected = selectedProviders.includes(prov.id);
              return (
                <button
                  key={prov.id}
                  type="button"
                  onClick={() => toggleProvider(prov.id)}
                  className={cn(
                    "rounded border px-2 py-0.5 text-[11px] transition-colors",
                    selected
                      ? "border-primary/50 bg-primary/10 font-medium text-foreground"
                      : "border-border bg-muted/30 text-muted-foreground",
                  )}
                >
                  {prov.display_name}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <Button
            type="button"
            size="xs"
            disabled={installing || !sourceValue.trim()}
            onClick={() => void handleInstall()}
          >
            {installing ? t("skills.installing") : t("skills.installNow")}
          </Button>
        </div>
      </section>

      <Dialog open={selectedSkill !== null} onOpenChange={open => { if (!open) setSelectedSkill(null); }}>
        {selectedSkill && (
          <DialogContent className="max-h-[85vh] gap-4 overflow-y-auto sm:max-w-xl">
            <DialogHeader className="border-b border-border/60 pb-3">
              <div className="flex items-center gap-2.5 pr-6">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/50 text-foreground dark:bg-secondary/80">
                  <Package className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0 space-y-0.5">
                  <DialogTitle className="truncate font-mono text-sm font-semibold">{selectedSkill.id}</DialogTitle>
                  <DialogDescription className="text-xs">{t("skills.system.manageDescription")}</DialogDescription>
                </div>
              </div>
            </DialogHeader>
            <AcpBundledSkillSettings providers={providers} skill={selectedSkill} />
          </DialogContent>
        )}
      </Dialog>

      {bulkAdoptionOpen && (
        <AcpBulkSkillAdoptionDialog onClose={() => setBulkAdoptionOpen(false)} onApplied={() => void load(true)} />
      )}
      {managedSelection && (
        <AcpManagedSkillDialog selection={managedSelection} providers={providers}
          onClose={() => setManagedSelection(null)}
          onApplied={() => {
            setManagedSelection(null);
            void load(true);
          }} />
      )}

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="relative min-w-0 flex-1 basis-48 sm:max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
              }}
              placeholder={t("skills.searchPlaceholder")}
              className="h-8 pl-8 text-xs"
            />
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={loading || !hasAdoptableSkills}
              onClick={() => setBulkAdoptionOpen(true)}>
              <FolderInput className="size-3.5" />
              {t("skills.adoption.bulk.action")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={() => void load(true)}
            >
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
              {t("harnesses.refresh")}
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{t("skills.resultsCount", { count: rows.length })}</span>
          <span>{t("skills.rootsScanned", { count: result?.sources.length ?? 0 })}</span>
        </div>
        <div className="rounded-xl border bg-card">
          <Table aria-label={t("skills.table.label")}>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t("skills.table.skill")}</TableHead>
                <TableHead scope="col">{t("skills.table.source")}</TableHead>
                <TableHead scope="col">{t("skills.table.visibleTo")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleRows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="h-20 text-center text-muted-foreground">
                    {t("skills.empty")}
                  </TableCell>
                </TableRow>
              )}
              {visibleRows.map(({ key, name, description, source, sourcePaths, visibleTo, managed, bundled, adoptionId }) => (
                <TableRow key={key}>
                  <TableCell className="min-w-40 whitespace-normal">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="break-all font-medium">{name}</span>
                      {managed && <Badge variant="secondary">{t("skills.managedBadge")}</Badge>}
                    </div>
                    {description && (
                      <p className="line-clamp-2 max-w-sm text-xs text-muted-foreground" title={description}>{description}</p>
                    )}
                  </TableCell>
                  <TableCell className="min-w-40">
                    <Badge variant="outline">{source}</Badge>
                    {sourcePaths.length > 0 && (
                      <div className="mt-1 flex max-w-64 flex-col gap-0.5">
                        {sourcePaths.map(path => (
                          <code key={path} title={path} className="truncate text-xs text-muted-foreground">
                            {path}
                          </code>
                        ))}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="min-w-28 whitespace-normal">
                    <div className="flex items-center justify-between gap-2">
                      {visibleTo.length ? (
                        <div className="flex flex-wrap items-center gap-1" title={visibleTo.join(", ")}>
                          {visibleTo.slice(0, 6).map(preset => (
                            <Badge key={preset} variant="secondary">{preset}</Badge>
                          ))}
                          {visibleTo.length > 6 && <span className="text-xs text-muted-foreground">+{visibleTo.length - 6}</span>}
                        </div>
                      ) : <span className="text-muted-foreground">—</span>}
                      {bundled && (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          className="shrink-0 text-muted-foreground hover:text-foreground"
                          aria-label={t("skills.system.manage")}
                          title={t("skills.system.manage")}
                          onClick={() => setSelectedSkill(bundled)}
                        >
                          <Settings2 className="size-3.5" />
                        </Button>
                      )}
                      {adoptionId && (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          className="shrink-0 text-muted-foreground hover:text-foreground"
                          aria-label={t("skills.adoption.adopt")}
                          title={t("skills.adoption.adopt")}
                          onClick={() => setManagedSelection({ name, target: { kind: "discovered", id: adoptionId } })}
                        >
                          <FolderInput className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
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
      </section>

      {/* Managed Installs */}
      {managedExternal.length > 0 && (
        <section className="space-y-2 rounded-xl border bg-card p-3.5 text-xs">
          <h4 className="font-medium">{t("skills.managedTitle", { count: managedExternal.length })}</h4>
          <div className="space-y-1.5">
            {managedExternal.map((entry) => {
              const key = `${entry.name}:${entry.destination_identity}`;
              return (
                <div
                  key={key}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{entry.name}</div>
                    <div className="truncate font-mono text-[10px] text-muted-foreground">
                      {entry.canonical_path}
                    </div>
                  </div>
                  {entry.source && "adopted" in entry.source ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => setManagedSelection({
                        name: entry.name,
                        target: { kind: "managed", name: entry.name },
                        installedProviders: entry.placements.map(placement => placement.provider),
                      })}
                    >
                      <Link2 className="size-3" />
                      {t("skills.adoption.manageLinks")}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={removingKey === key}
                      onClick={() => void handleUninstall(entry)}
                    >
                      <Trash2 className="size-3 text-destructive" />
                      {t("skills.uninstall")}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, Folder, GitBranch, Package, RefreshCw, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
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
import type {
  AcpSystemSkill,
  InstallSkillScope,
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
  const [installed, setInstalled] = useState<ManagedSkillInstall[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [showInstall, setShowInstall] = useState(false);

  // Install form state
  const [sourceKind, setSourceKind] = useState<"git_hub" | "local_dir" | "archive">("git_hub");
  const [sourceValue, setSourceValue] = useState("");
  const [githubSubpath, setGithubSubpath] = useState("");
  const [scopeKind, setScopeKind] = useState<"global" | "workspace">("global");
  const [workspaceCwd, setWorkspaceCwd] = useState("");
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
      setInstalled(managed);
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

  const filteredSkills = useMemo(() => {
    const bundledIds = new Set(catalog.map(skill => skill.id));
    const bundledPaths = new Set(installed.flatMap(record =>
      record.source && "system" in record.source && bundledIds.has(record.source.system.id)
        ? [record.canonical_path, ...record.placements.map(place => place.skill_path)]
        : [],
    ));
    const items = (result?.skills ?? []).filter(skill => !bundledPaths.has(skill.directory_path));
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter(
      (skill) =>
        skill.name.toLowerCase().includes(needle) ||
        (skill.description?.toLowerCase().includes(needle) ?? false) ||
        skill.source_label.toLowerCase().includes(needle) ||
        skill.visible_to.some((p) => p.toLowerCase().includes(needle)),
    );
  }, [result, query, catalog, installed]);

  const bundledLabel = t("skills.system.source");
  const needle = query.trim().toLowerCase();
  const bundledMatches = catalog.filter(skill =>
    skill.id.toLowerCase().includes(needle) || bundledLabel.toLowerCase().includes(needle),
  );
  const bundledInstalls = new Map<string, Set<"global" | "workspace">>();
  for (const entry of installed) {
    if (!entry.source || !("system" in entry.source)) continue;
    const id = entry.source.system.id;
    const scopes = bundledInstalls.get(id) ?? new Set<"global" | "workspace">();
    scopes.add(entry.scope === "global" ? "global" : "workspace");
    bundledInstalls.set(id, scopes);
  }
  const managedExternal = installed.filter(entry => !entry.source || !("system" in entry.source));

  const rows = [
    ...bundledMatches.map(skill => ({
      key: `bundled:${skill.id}`,
      name: skill.id,
      description: undefined,
      source: bundledLabel,
      scope: t(bundledInstalls.get(skill.id)?.size !== 1
        ? "skills.system.bothScopes"
        : bundledInstalls.get(skill.id)?.has("global") ? "skills.scopeGlobal" : "skills.scopeWorkspace"),
      visibleTo: [] as string[],
      managed: bundledInstalls.has(skill.id),
      bundled: skill,
    })),
    ...filteredSkills.map(skill => ({
      key: `discovered:${skill.id}`,
      name: skill.name,
      description: skill.description,
      source: skill.source_label,
      scope: skill.scope === "linked" ? t("skills.table.linked") : t(skill.scope === "global" ? "skills.scopeGlobal" : "skills.scopeWorkspace"),
      visibleTo: skill.visible_to,
      managed: managedPaths.has(skill.directory_path),
      bundled: null,
    })),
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
      const scope: InstallSkillScope =
        scopeKind === "global"
          ? "global"
          : { workspace: { cwd: workspaceCwd.trim() } };
      const outcome = await installAcpSkill({
        source,
        scope,
        providers: selectedProviders,
      });
      toast.success(t("skills.installedToast", { name: outcome.name, status: outcome.status }));
      setSourceValue("");
      setGithubSubpath("");
      setShowInstall(false);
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
      await uninstallAcpSkill({ name: entry.name, scope: entry.scope });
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
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative min-w-0 w-full flex-1 sm:w-auto sm:min-w-[200px] sm:max-w-xs">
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
        <div className="flex items-center gap-2">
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
          <Button
            type="button"
            size="sm"
            variant="default"
            onClick={() => setShowInstall((v) => !v)}
          >
            <Download className="size-3.5" />
            {t("skills.install")}
          </Button>
        </div>
      </div>

      {/* Transactional Install Form */}
      {showInstall && (
        <section className="space-y-3 rounded-xl border bg-card p-4 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "git_hub", icon: GitBranch },
                { id: "local_dir", icon: Folder },
                { id: "archive", icon: Package },
              ] as const
            ).map(({ id, icon: Icon }) => (
              <Button
                key={id}
                type="button"
                size="xs"
                variant={sourceKind === id ? "default" : "outline"}
                onClick={() => setSourceKind(id)}
              >
                <Icon className="size-3" />
                {t(`skills.source.${id}`)}
              </Button>
            ))}
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <Input
              value={sourceValue}
              onChange={(e) => setSourceValue(e.target.value)}
              placeholder={
                sourceKind === "git_hub"
                  ? "owner/repo or https://github.com/..."
                  : sourceKind === "local_dir"
                    ? "/path/to/skill-folder"
                    : "/path/to/skill.tar.gz or .zip"
              }
              className="h-8 font-mono text-xs"
            />
            {sourceKind === "git_hub" && (
              <Input
                value={githubSubpath}
                onChange={(e) => setGithubSubpath(e.target.value)}
                placeholder={t("skills.githubSubpathPlaceholder")}
                className="h-8 font-mono text-xs"
              />
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">
              {t("skills.scopeLabel")}
            </span>
            <Button
              type="button"
              size="xs"
              variant={scopeKind === "global" ? "secondary" : "outline"}
              onClick={() => setScopeKind("global")}
            >
              {t("skills.scopeGlobal")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={scopeKind === "workspace" ? "secondary" : "outline"}
              onClick={() => setScopeKind("workspace")}
            >
              {t("skills.scopeWorkspace")}
            </Button>
            {scopeKind === "workspace" && (
              <Input
                value={workspaceCwd}
                onChange={(e) => setWorkspaceCwd(e.target.value)}
                placeholder="/path/to/workspace"
                className="h-7 max-w-xs flex-1 font-mono text-xs"
              />
            )}
          </div>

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
            <Button type="button" size="xs" variant="ghost" onClick={() => setShowInstall(false)}>
              {t("harnesses.cancel")}
            </Button>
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
      )}

      <Dialog open={selectedSkill !== null} onOpenChange={open => { if (!open) setSelectedSkill(null); }}>
        {selectedSkill && (
          <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{selectedSkill.id}</DialogTitle>
              <DialogDescription>{t("skills.system.manageDescription")}</DialogDescription>
            </DialogHeader>
            <AcpBundledSkillSettings providers={providers} skill={selectedSkill} />
          </DialogContent>
        )}
      </Dialog>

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
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium">{entry.name}</span>
                      <Badge variant="outline" className="text-[10px]">
                        {entry.scope === "global" ? t("skills.scopeGlobal") : t("skills.scopeWorkspace")}
                      </Badge>
                    </div>
                    <div className="truncate font-mono text-[10px] text-muted-foreground">
                      {entry.canonical_path}
                    </div>
                  </div>
                  {!(entry.source && "system" in entry.source) && (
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

      <section className="flex flex-col gap-2">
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
                <TableHead scope="col">{t("skills.table.scope")}</TableHead>
                <TableHead scope="col">{t("skills.table.visibleTo")}</TableHead>
                <TableHead scope="col" className="text-right">{t("skills.table.actions")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleRows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="h-20 text-center text-muted-foreground">
                    {t("skills.empty")}
                  </TableCell>
                </TableRow>
              )}
              {visibleRows.map(({ key, name, description, source, scope, visibleTo, managed, bundled }) => (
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
                  <TableCell><Badge variant="outline">{source}</Badge></TableCell>
                  <TableCell>{scope}</TableCell>
                  <TableCell className="min-w-28 whitespace-normal">
                    {visibleTo.length ? (
                      <div className="flex flex-wrap items-center gap-1" title={visibleTo.join(", ")}>
                        {visibleTo.slice(0, 6).map(preset => (
                          <Badge key={preset} variant="secondary">{preset}</Badge>
                        ))}
                        {visibleTo.length > 6 && <span className="text-xs text-muted-foreground">+{visibleTo.length - 6}</span>}
                      </div>
                    ) : <span className="text-muted-foreground">—</span>}
                  </TableCell>
                  <TableCell className="text-right">
                    {bundled && (
                      <Button size="xs" variant="outline" onClick={() => setSelectedSkill(bundled)}>
                        {t("skills.system.manage")}
                      </Button>
                    )}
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
    </div>
  );
}

// ACP workspace panel, for the inspector column: what one workspace holds.
// Its header and actions, its mounts, the file panel, the deliverables in
// `outputs/`, and its Git changes.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Copy, Database, FolderOpen, GitBranch, GitFork, Hammer, Link2, Lock, Pin, PinOff, Plus, Server, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { LanguageServerRegistry } from "@/features/lsp";
import { InspectorHeading } from "@/features/agent";
import {
  SettingsCard,
  SettingsCardFooter,
  SettingsEmptyRow,
  SettingsRow,
  SettingsSection,
} from "@/features/system";
import { cn } from "@/lib/utils";
import type { AcpMountAccess, AcpWorkspace, PermissionMode, PermissionModeChoice, WorkspaceLspAccess } from "./acp-types";
import { PermissionModeIcon } from "./acp-permission-icon";
import { ensureAcpLoaded, refreshAcpOverview, useAcpSelector } from "./acp-store";
import { refreshAcpWorkspaces, upsertAcpWorkspace } from "./acp-workspace-store";
import {
  fetchDatalakeLocations,
  promoteToDatalake,
  searchDatalakeAssets,
  type DatalakeAssetSummary,
  type DatalakeLocation,
} from "@/features/datalake";
import { AcpHostPathInput } from "./acp-host-path-input";
import { AcpWorkspaceDeleteDialog } from "./acp-workspace-delete-dialog";
import { AcpWorkspaceFiles } from "./acp-workspace-files";
import { AcpWorkspaceGit } from "./acp-workspace-git";
import { initAcpGit } from "./git/git-api";
import {
  cleanAcpWorkspace,
  fetchAcpWorkspaceGit,
  fetchAcpWorkspaceOutputs,
  updateAcpWorkspace,
  type AcpGitInfo,
  type AcpProducedOutput,
} from "./acp-workspace-api";

const selectClass = "w-full min-w-0 text-xs [&_[data-slot=select-value]]:block [&_[data-slot=select-value]]:truncate";
const inputClass = "text-xs md:text-xs";

/** Where a mount points: its path, and for a data-lake asset the pinned version. */
function MountDetails({ mount, includeDescription }: { mount: AcpWorkspace["mounts"][number]; includeDescription?: boolean }) {
  return (
    <div className="space-y-0.5 break-words" data-testid="acp-workspace-mount">
      {mount.path && <code className="block font-mono text-xs" title={mount.path}>{mount.path}</code>}
      {mount.data_pool && (
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-1">
            <Badge variant="outline" className="px-1 py-0 text-[10px] font-normal">
              {mount.data_pool.status.replaceAll("_", " ")}
            </Badge>
            <span className="font-mono text-xs">{mount.data_pool.logical_uri}@v{mount.data_pool.version}</span>
          </div>
          {mount.data_pool.remote_path && (
            <div className="font-mono text-xs" title={mount.data_pool.remote_path}>
              remote: {mount.data_pool.remote_path}
            </div>
          )}
          {(mount.data_pool.ssh_host || mount.data_pool.network_zone || mount.data_pool.scheduler) && (
            <div className="text-xs">
              {[mount.data_pool.ssh_host, mount.data_pool.network_zone, mount.data_pool.scheduler].filter(Boolean).join(" · ")}
            </div>
          )}
        </div>
      )}
      {mount.description && includeDescription && <div>{mount.description}</div>}
    </div>
  );
}

export function AcpWorkspacePanel(props: {
  workspace: AcpWorkspace;
  sourceEditorId?: string;
  section?: "settings" | "files";
  /** Fits under a session's own settings: fewer rows, no description. */
  compact?: boolean;
  /** Changes whenever the workspace's files may have changed. */
  reloadKey?: unknown;
  /** Show the Git changes inline (the right sidebar shows it in its own tab). */
  includeGit?: boolean;
  layout?: "page";
  onNewSession?: (workspaceId: string) => void;
  onNewWorktree?: (workspaceId: string) => void;
}) {
  const { t } = useTranslation("acp");
  const { workspace } = props;
  // "page" lays the settings out like the Settings screen, for the workspace
  // tab's main area; the default stacks them for narrow sidebars.
  const page = props.layout === "page";
  const sel = page ? "h-8 w-full min-w-0 rounded-md px-2 text-sm" : selectClass;
  const inp = page ? "w-full text-sm" : inputClass;
  const fillHeight = props.section === "files";
  const showSettings = !fillHeight;
  const showFiles = props.section !== "settings";
  const [busy, setBusy] = useState(false);
  const [dir, setDir] = useState("");
  const [requestedPath, setRequestedPath] = useState<string | null>(null);
  const [outputs, setOutputs] = useState<AcpProducedOutput[] | null>(null);
  const [gitInfo, setGitInfo] = useState<AcpGitInfo | null>();
  const [gitRevision, setGitRevision] = useState(0);
  const [addingMount, setAddingMount] = useState(false);
  const [mountForm, setMountForm] = useState({ path: "", alias: "", access: "read_only" as AcpMountAccess, link_skills: false, description: "" });
  const [deleting, setDeleting] = useState(false);
  const [locations, setLocations] = useState<DatalakeLocation[]>([]);
  const [targetLocationId, setTargetLocationId] = useState(workspace.target_location_id ?? "");
  const [remoteRootPath, setRemoteRootPath] = useState(workspace.remote_root_path ?? "");
  const [dataAssets, setDataAssets] = useState<DatalakeAssetSummary[]>([]);
  const [mountKind, setMountKind] = useState<"external" | "data_pool">("external");
  const [poolAssetId, setPoolAssetId] = useState("");
  const [poolVersion, setPoolVersion] = useState("");
  const mountAccessItems: { value: AcpMountAccess; label: string }[] = [
    { value: "read_only", label: t("workspace.access.read_only") },
    { value: "read_write", label: t("workspace.access.read_write") },
  ];
  const targetLocationItems = [
    { value: "", label: t("workspace.targetLocal") },
    ...locations.map((loc) => ({
      value: loc.id,
      label: `${loc.name}${loc.network_zone ? ` · ${loc.network_zone}` : ""}${loc.ssh_host ? ` (${loc.ssh_host})` : ""}`,
    })),
  ];
  const dataAssetItems = [
    { value: "", label: t("workspace.mountAsset") },
    ...dataAssets.map((asset) => ({ value: asset.id, label: `${asset.title} (${asset.namespace}/${asset.slug})` })),
  ];
  const remoteTarget = Boolean(targetLocationId && targetLocationId !== "local");
  const targetRoot = remoteTarget ? remoteRootPath.trim() || null : null;
  const targetChanged = targetLocationId !== (workspace.target_location_id ?? "") ||
    targetRoot !== (workspace.remote_root_path ?? null);
  const lspOptions = (["disabled", "editor", "editor_and_agent"] satisfies WorkspaceLspAccess[])
    .map((value) => ({ value, label: t(`workspace.lspAccess.${value}`) }));
  const defaultPermissionMode = useAcpSelector((snap) => snap.defaultPermissionMode);
  const workspacePermissionValue: PermissionModeChoice = workspace.permission_mode ?? "inherit";
  const effectiveWorkspacePermission: PermissionMode =
    workspace.permission_mode ?? defaultPermissionMode;
  const workspacePermissionItems: { value: PermissionModeChoice; label: string }[] = [
    {
      value: "inherit",
      label: t("permissions.inheritWorkspaceWithEffective", {
        mode: t(`permissions.${defaultPermissionMode}`),
      }),
    },
    { value: "ask", label: t("permissions.ask") },
    { value: "auto_allow_workspace", label: t("permissions.auto_allow_workspace") },
    { value: "auto_allow_all", label: t("permissions.auto_allow_all") },
  ];

  useEffect(() => {
    ensureAcpLoaded();
  }, []);

  useEffect(() => {
    if (!showSettings) return;
    let active = true;
    void fetchAcpWorkspaceGit(workspace.id)
      .then((info) => { if (active) setGitInfo(info); })
      .catch(() => { if (active) setGitInfo(undefined); });
    return () => { active = false; };
  }, [showSettings, workspace.id, props.reloadKey, gitRevision]);

  useEffect(() => {
    setTargetLocationId(workspace.target_location_id ?? "");
    setRemoteRootPath(workspace.remote_root_path ?? "");
  }, [workspace.target_location_id, workspace.remote_root_path]);

  useEffect(() => {
    if (!showSettings) return;
    let active = true;
    void fetchDatalakeLocations()
      .then((found) => {
        if (active) setLocations(found);
      })
      .catch(() => {});
    if (!props.compact) void searchDatalakeAssets({ limit: 200 })
      .then((found) => {
        if (active) setDataAssets(found);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [showSettings, props.compact]);

  const run = async (action: () => Promise<unknown>, after?: () => Promise<void> | void) => {
    setBusy(true);
    try {
      await action();
      await after?.();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!showFiles) return;
    if (workspace.kind !== "managed") {
      setOutputs([]);
      return;
    }
    let active = true;
    void fetchAcpWorkspaceOutputs(workspace.id)
      .then((result) => {
        if (active) setOutputs(result.entries);
      })
      .catch(() => {
        if (active) setOutputs(null);
      });
    return () => {
      active = false;
    };
  }, [showFiles, workspace.id, workspace.kind, props.reloadKey]);

  const readOnly = (mount: AcpWorkspace["mounts"][number]) => (mount.access ?? "read_only") === "read_only";

  // Mounts: one row per mount in the page layout, a stacked card in sidebars.
  const mountIdentity = (mount: AcpWorkspace["mounts"][number]) => (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
      {readOnly(mount) ? <Lock aria-hidden className="size-3.5 shrink-0 text-muted-foreground" /> : <FolderOpen aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
      {mount.alias && <span className="truncate font-mono">{mount.alias}</span>}
      <Badge variant="outline" className="shrink-0 px-1 py-0 text-[10px] font-normal">{t(`workspace.access.${readOnly(mount) ? "read_only" : "read_write"}`)}</Badge>
      {mount.link_skills && <Badge variant="outline" className="shrink-0 px-1 py-0 text-[10px] font-normal">{t("workspace.linkSkills")}</Badge>}
    </span>
  );
  const mountRemove = (mount: AcpWorkspace["mounts"][number]) => (
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label={t("workspace.removeMount")}
      title={t("workspace.removeMount")}
      disabled={busy}
      onClick={() =>
        void run(() =>
          updateAcpWorkspace(workspace.id, {
            mounts: workspace.mounts.filter((item) => item !== mount),
          }),
        )
      }
    >
      <Trash2 />
    </Button>
  );
  const mountFormBody = (
    <div className="w-full min-w-0 space-y-3" data-testid="acp-workspace-mount-form">
                          <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1" role="group" aria-label={t("workspace.mountSource")}>
                            <Button size="sm" aria-pressed={mountKind === "external"} disabled={busy} variant={mountKind === "external" ? "secondary" : "ghost"} onClick={() => setMountKind("external")}>
                              {t("workspace.mountDirectory")}
                            </Button>
                            <Button size="sm" aria-pressed={mountKind === "data_pool"} disabled={busy} variant={mountKind === "data_pool" ? "secondary" : "ghost"} onClick={() => setMountKind("data_pool")}>
                              {t("workspace.mountDataLake")}
                            </Button>
                          </div>
                          {mountKind === "external" ? (
                            <AcpHostPathInput
                              ariaLabel={t("workspace.mountPath")}
                              placeholder={t("workspace.mountPathPlaceholder")}
                              value={mountForm.path}
                              disabled={busy}
                              onChange={(path) => setMountForm({ ...mountForm, path })}
                              onSelectPath={(path) => setMountForm({ ...mountForm, path })}
                            />
                          ) : (
                            <div className="space-y-2">
                              <Select disabled={busy} items={dataAssetItems} value={poolAssetId} onValueChange={(value) => setPoolAssetId(value ?? "")}>
                                <SelectTrigger aria-label={t("workspace.mountAsset")} className={sel}>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {dataAssetItems.map((asset) => (
                                    <SelectItem key={asset.value} value={asset.value}>{asset.label}</SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                              <Input className={inp} disabled={busy} aria-label={t("workspace.mountVersion")} placeholder={t("workspace.mountVersionPlaceholder")} value={poolVersion} onChange={(event) => setPoolVersion(event.target.value)} />
                            </div>
                          )}
                          <div className="grid grid-cols-2 gap-2">
                            <label className="min-w-0 space-y-1">
                              <span className="block text-muted-foreground">{t("workspace.mountAliasLabel")}</span>
                              <Input className={inp} disabled={busy} aria-label={t("workspace.mountAlias")} placeholder={t("workspace.mountAliasPlaceholder")} value={mountForm.alias} onChange={(event) => setMountForm({ ...mountForm, alias: event.target.value })} />
                            </label>
                            <div className="min-w-0 space-y-1">
                              <span className="block text-muted-foreground">{t("workspace.mountAccess")}</span>
                              {mountKind === "external" ? (
                                <Select
                                  disabled={busy}
                                  items={mountAccessItems}
                                  value={mountForm.access}
                                  onValueChange={(value) => { if (value) setMountForm({ ...mountForm, access: value }); }}
                                >
                                  <SelectTrigger aria-label={t("workspace.mountAccess")} className={sel}>
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {mountAccessItems.map((access) => (
                                      <SelectItem key={access.value} value={access.value}>{access.label}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              ) : (
                                <div className="flex h-8 items-center gap-1.5 text-muted-foreground">
                                  <Lock aria-hidden className="size-3" />{t("workspace.access.read_only")}
                                </div>
                              )}
                            </div>
                          </div>
                          <Input className={inp} disabled={busy} aria-label={t("workspace.mountDescription")} placeholder={t("workspace.mountDescriptionPlaceholder")} value={mountForm.description} onChange={(event) => setMountForm({ ...mountForm, description: event.target.value })} />
                          <label className="flex items-center gap-1.5 text-xs">
                            <Checkbox disabled={busy} checked={mountForm.link_skills} onCheckedChange={(checked) => setMountForm({ ...mountForm, link_skills: Boolean(checked) })} />
                            {t("workspace.mountLinkSkills")}
                          </label>
                          <div className="flex justify-end gap-1.5">
                            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAddingMount(false)}>{t("workspace.cancel")}</Button>
                            <Button
                              size="xs"
                              disabled={busy || (mountKind === "external" ? mountForm.path.trim().length === 0 : !poolAssetId)}
                              onClick={() =>
                                void run(
                                  () =>
                                    updateAcpWorkspace(workspace.id, {
                                      mounts: [
                                        ...workspace.mounts,
                                        mountKind === "data_pool"
                                          ? {
                                              path: "",
                                              alias: mountForm.alias.trim() || null,
                                              access: "read_only" as AcpMountAccess,
                                              source: {
                                                kind: "data_pool" as const,
                                                dataset_id: poolAssetId,
                                                version: poolVersion.trim() || null,
                                              },
                                              link_skills: mountForm.link_skills,
                                              description: mountForm.description.trim() || null,
                                            }
                                          : {
                                              path: mountForm.path.trim(),
                                              alias: mountForm.alias.trim() || null,
                                              access: mountForm.access,
                                              source: { kind: "external_dir" as const },
                                              link_skills: mountForm.link_skills,
                                              description: mountForm.description.trim() || null,
                                            },
                                      ],
                                    }),
                                  () => {
                                    setAddingMount(false);
                                    setMountForm({ path: "", alias: "", access: "read_only", link_skills: false, description: "" });
                                    setPoolAssetId("");
                                    setPoolVersion("");
                                  },
                                )
                              }
                            >
                              {mountKind === "data_pool" ? <Database className="size-3" /> : <Link2 className="size-3" />}
                              {t("workspace.addMount")}
                            </Button>
                          </div>
                        </div>
  );
  const mountSection = page ? (
    <SettingsSection heading={t("workspace.mounts")}>
      <SettingsCard>
        {workspace.mounts.length === 0 && !addingMount && <SettingsEmptyRow>{t("workspace.mountsEmpty")}</SettingsEmptyRow>}
        {workspace.mounts.map((mount) => (
          <SettingsRow
            key={`${mount.alias ?? ""}:${mount.path}`}
            align="start"
            title={mountIdentity(mount)}
            description={<MountDetails mount={mount} includeDescription />}
            controlClassName="sm:self-center"
          >
            {mountRemove(mount)}
          </SettingsRow>
        ))}
        {!props.compact && (addingMount ? (
          <SettingsRow title={t("workspace.addMount")} className="sm:flex-col sm:items-stretch" controlClassName="w-full">
            {mountFormBody}
          </SettingsRow>
        ) : (
          <SettingsCardFooter>
            <Button variant="outline" disabled={busy} onClick={() => setAddingMount(true)}>
              <Link2 />{t("workspace.addMount")}
            </Button>
          </SettingsCardFooter>
        ))}
      </SettingsCard>
    </SettingsSection>
  ) : (
    <section>
      <InspectorHeading>{t("workspace.mounts")}</InspectorHeading>
      <Card size="sm" className="gap-0 py-0">
        <CardContent className="space-y-1.5 p-2.5 text-xs">
                {workspace.mounts.length === 0 && !addingMount && <p className="text-[11px] text-muted-foreground">{t("workspace.mountsEmpty")}</p>}
                {workspace.mounts.map((mount) => (
                  <div key={`${mount.alias ?? ""}:${mount.path}`} className="flex items-center gap-1.5" data-testid="acp-workspace-mount">
                    {readOnly(mount) ? <Lock aria-hidden className="size-3 shrink-0 text-muted-foreground" /> : <FolderOpen aria-hidden className="size-3 shrink-0 text-muted-foreground" />}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        {mount.alias && <span className="truncate font-mono">{mount.alias}</span>}
                        <Badge variant="outline" className="shrink-0 px-1 py-0 text-[9px]">{t(`workspace.access.${readOnly(mount) ? "read_only" : "read_write"}`)}</Badge>
                        {mount.link_skills && <Badge variant="outline" className="shrink-0 px-1 py-0 text-[9px]">{t("workspace.linkSkills")}</Badge>}
                      </div>
                      <div className="truncate text-[11px] text-muted-foreground" title={mount.path}>{mount.path}</div>
                      {mount.data_pool && (
                        <div className="mt-1 space-y-0.5 text-[10px] text-muted-foreground">
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant="outline" className="px-1 py-0 text-[9px]">
                              {mount.data_pool.status.replaceAll("_", " ")}
                            </Badge>
                            <span className="font-mono">{mount.data_pool.logical_uri}@v{mount.data_pool.version}</span>
                          </div>
                          {mount.data_pool.remote_path && (
                            <div className="truncate font-mono" title={mount.data_pool.remote_path}>
                              remote: {mount.data_pool.remote_path}
                            </div>
                          )}
                          {(mount.data_pool.ssh_host || mount.data_pool.network_zone || mount.data_pool.scheduler) && (
                            <div className="truncate">
                              {[mount.data_pool.ssh_host, mount.data_pool.network_zone, mount.data_pool.scheduler].filter(Boolean).join(" · ")}
                            </div>
                          )}
                        </div>
                      )}
                      {mount.description && !props.compact && <div className="text-[11px] text-muted-foreground/80">{mount.description}</div>}
                    </div>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={t("workspace.removeMount")}
                      title={t("workspace.removeMount")}
                      disabled={busy}
                      onClick={() =>
                        void run(() =>
                          updateAcpWorkspace(workspace.id, {
                            mounts: workspace.mounts.filter((item) => item !== mount),
                          }),
                        )
                      }
                    >
                      <Trash2 className="size-3" />
                    </Button>
                  </div>
                ))}
                {!props.compact && (
                  addingMount ? (
                    <div className="min-w-0 space-y-2.5" data-testid="acp-workspace-mount-form">
                      <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/50 p-1" role="group" aria-label={t("workspace.mountSource")}>
                        <Button size="xs" aria-pressed={mountKind === "external"} disabled={busy} variant={mountKind === "external" ? "secondary" : "ghost"} onClick={() => setMountKind("external")}>
                          {t("workspace.mountDirectory")}
                        </Button>
                        <Button size="xs" aria-pressed={mountKind === "data_pool"} disabled={busy} variant={mountKind === "data_pool" ? "secondary" : "ghost"} onClick={() => setMountKind("data_pool")}>
                          {t("workspace.mountDataLake")}
                        </Button>
                      </div>
                      {mountKind === "external" ? (
                        <AcpHostPathInput
                          ariaLabel={t("workspace.mountPath")}
                          placeholder={t("workspace.mountPathPlaceholder")}
                          value={mountForm.path}
                          disabled={busy}
                          onChange={(path) => setMountForm({ ...mountForm, path })}
                          onSelectPath={(path) => setMountForm({ ...mountForm, path })}
                        />
                      ) : (
                        <div className="space-y-2">
                          <Select disabled={busy} items={dataAssetItems} value={poolAssetId} onValueChange={(value) => setPoolAssetId(value ?? "")}>
                            <SelectTrigger aria-label={t("workspace.mountAsset")} className={sel}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {dataAssetItems.map((asset) => (
                                <SelectItem key={asset.value} value={asset.value}>{asset.label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Input className={inp} disabled={busy} aria-label={t("workspace.mountVersion")} placeholder={t("workspace.mountVersionPlaceholder")} value={poolVersion} onChange={(event) => setPoolVersion(event.target.value)} />
                        </div>
                      )}
                      <div className="grid grid-cols-2 gap-2">
                        <label className="min-w-0 space-y-1">
                          <span className="block text-muted-foreground">{t("workspace.mountAliasLabel")}</span>
                          <Input className={inp} disabled={busy} aria-label={t("workspace.mountAlias")} placeholder={t("workspace.mountAliasPlaceholder")} value={mountForm.alias} onChange={(event) => setMountForm({ ...mountForm, alias: event.target.value })} />
                        </label>
                        <div className="min-w-0 space-y-1">
                          <span className="block text-muted-foreground">{t("workspace.mountAccess")}</span>
                          {mountKind === "external" ? (
                            <Select
                              disabled={busy}
                              items={mountAccessItems}
                              value={mountForm.access}
                              onValueChange={(value) => { if (value) setMountForm({ ...mountForm, access: value }); }}
                            >
                              <SelectTrigger aria-label={t("workspace.mountAccess")} className={sel}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {mountAccessItems.map((access) => (
                                  <SelectItem key={access.value} value={access.value}>{access.label}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          ) : (
                            <div className="flex h-8 items-center gap-1.5 text-muted-foreground">
                              <Lock aria-hidden className="size-3" />{t("workspace.access.read_only")}
                            </div>
                          )}
                        </div>
                      </div>
                      <Input className={inp} disabled={busy} aria-label={t("workspace.mountDescription")} placeholder={t("workspace.mountDescriptionPlaceholder")} value={mountForm.description} onChange={(event) => setMountForm({ ...mountForm, description: event.target.value })} />
                      <label className="flex items-center gap-1.5 text-xs">
                        <Checkbox disabled={busy} checked={mountForm.link_skills} onCheckedChange={(checked) => setMountForm({ ...mountForm, link_skills: Boolean(checked) })} />
                        {t("workspace.mountLinkSkills")}
                      </label>
                      <div className="flex justify-end gap-1.5">
                        <Button size="xs" variant="ghost" disabled={busy} onClick={() => setAddingMount(false)}>{t("workspace.cancel")}</Button>
                        <Button
                          size="xs"
                          disabled={busy || (mountKind === "external" ? mountForm.path.trim().length === 0 : !poolAssetId)}
                          onClick={() =>
                            void run(
                              () =>
                                updateAcpWorkspace(workspace.id, {
                                  mounts: [
                                    ...workspace.mounts,
                                    mountKind === "data_pool"
                                      ? {
                                          path: "",
                                          alias: mountForm.alias.trim() || null,
                                          access: "read_only" as AcpMountAccess,
                                          source: {
                                            kind: "data_pool" as const,
                                            dataset_id: poolAssetId,
                                            version: poolVersion.trim() || null,
                                          },
                                          link_skills: mountForm.link_skills,
                                          description: mountForm.description.trim() || null,
                                        }
                                      : {
                                          path: mountForm.path.trim(),
                                          alias: mountForm.alias.trim() || null,
                                          access: mountForm.access,
                                          source: { kind: "external_dir" as const },
                                          link_skills: mountForm.link_skills,
                                          description: mountForm.description.trim() || null,
                                        },
                                  ],
                                }),
                              () => {
                                setAddingMount(false);
                                setMountForm({ path: "", alias: "", access: "read_only", link_skills: false, description: "" });
                                setPoolAssetId("");
                                setPoolVersion("");
                              },
                            )
                          }
                        >
                          {mountKind === "data_pool" ? <Database className="size-3" /> : <Link2 className="size-3" />}
                          {t("workspace.addMount")}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button size="xs" variant="secondary" className="w-full" disabled={busy} onClick={() => setAddingMount(true)}>
                      <Link2 className="size-3" />{t("workspace.addMount")}
                    </Button>
                  )
                )}
        </CardContent>
      </Card>
    </section>
  );

  return (
    <div className={cn(page ? "space-y-6" : "space-y-4", fillHeight && "flex min-h-0 flex-1 flex-col")} data-testid={showFiles ? "acp-workspace-panel" : "acp-workspace-settings"} data-workspace-kind={workspace.kind}>
      {showSettings && (
        <>
          {page ? (
            // Settings-page layout: the workspace itself is the section
            // heading, and every control sits on a two-column row.
            <>
              <SettingsSection
                heading={
                  <span className="flex flex-wrap items-center gap-2">
                    {workspace.name}
                    <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">{t(`workspace.kind.${workspace.kind}`)}</Badge>
                  </span>
                }
                description={
                  <span className="block">
                    <span className="flex items-center gap-1">
                      <code className="min-w-0 truncate font-mono text-xs" title={workspace.root_path}>{workspace.root_path}</code>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={t("workspace.copyPath")}
                        title={t("workspace.copyPath")}
                        onClick={() => void navigator.clipboard?.writeText(workspace.root_path).then(() => toast.success(t("workspace.pathCopied")), () => {})}
                      >
                        <Copy className="size-3" />
                      </Button>
                    </span>
                    {workspace.kind === "worktree" && workspace.git_branch && (
                      <span className="mt-1 flex items-center gap-1">
                        <GitFork aria-hidden className="size-3" />
                        <span className="truncate">{workspace.git_branch}</span>
                        {workspace.base_branch && <span className="truncate">← {workspace.base_branch}</span>}
                      </span>
                    )}
                  </span>
                }
                action={
                  <Button
                    size="sm"
                    variant={workspace.pinned ? "secondary" : "outline"}
                    aria-pressed={workspace.pinned}
                    disabled={busy}
                    onClick={() => void run(() => updateAcpWorkspace(workspace.id, { pinned: !workspace.pinned }))}
                  >
                    {workspace.pinned ? <PinOff /> : <Pin />}{t(workspace.pinned ? "workspace.unpin" : "workspace.pin")}
                  </Button>
                }
              >
                <SettingsCard>
                  <SettingsRow title={t("workspace.actions")} className="[&_[data-slot=button]]:h-8">
                    <Button variant="secondary" data-testid="acp-workspace-new-session" disabled={!props.onNewSession} onClick={() => props.onNewSession?.(workspace.id)}>
                      <Plus />{t("workspace.newSession")}
                    </Button>
                    {gitInfo === null && workspace.kind !== "worktree" && (
                      <Button
                        variant="secondary"
                        disabled={busy}
                        data-testid="acp-workspace-git-init"
                        onClick={() => void run(() => initAcpGit(workspace.id), () => {
                          setGitInfo(undefined);
                          setGitRevision((revision) => revision + 1);
                          toast.success(t("workspace.gitInitialized"));
                        })}
                      >
                        <GitBranch />{t("workspace.initializeGit")}
                      </Button>
                    )}
                    {props.onNewWorktree && gitInfo && (
                      <Button
                        variant="secondary"
                        disabled={busy || !gitInfo.head_short}
                        title={!gitInfo?.head_short ? t("workspace.worktreeNeedsCommit") : undefined}
                        onClick={() => props.onNewWorktree?.(workspace.id)}
                      >
                        <GitFork />{t("workspace.newWorktree")}
                      </Button>
                    )}
                    {workspace.kind === "managed" && (
                      <Button variant="secondary" disabled={busy} onClick={() => void run(() => cleanAcpWorkspace(workspace.id))}>
                        <Hammer />{t("workspace.cleanWork")}
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void run(() => updateAcpWorkspace(workspace.id, { archived: !workspace.archived }))}
                    >
                      {workspace.archived ? t("workspace.unarchive") : t("workspace.archive")}
                    </Button>
                  </SettingsRow>
                  <SettingsRow title={t("workspace.deleteWorkspace")} description={t("workspace.deleteWorkspaceDesc", { name: workspace.name })}>
                    <Button variant="destructive" disabled={busy} data-testid="acp-workspace-delete" onClick={() => setDeleting(true)}>
                      <Trash2 />{t("workspace.deleteWorkspace")}
                    </Button>
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
            </>
          ) : (
            <section>
              <InspectorHeading>{t("workspace.title")}</InspectorHeading>
              <Card className="p-2.5 text-xs">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="min-w-0 truncate font-medium" title={workspace.name}>{workspace.name}</span>
                      <Badge variant="outline" className="shrink-0 px-1 py-0 text-[9px]">{t(`workspace.kind.${workspace.kind}`)}</Badge>
                    </div>
                    <div className="mt-1 flex items-center gap-1 text-muted-foreground">
                      <code className="min-w-0 truncate font-mono text-[11px]" title={workspace.root_path}>{workspace.root_path}</code>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={t("workspace.copyPath")}
                        title={t("workspace.copyPath")}
                        onClick={() => void navigator.clipboard?.writeText(workspace.root_path).then(() => toast.success(t("workspace.pathCopied")), () => {})}
                      >
                        <Copy className="size-3" />
                      </Button>
                    </div>
                    {workspace.kind === "worktree" && workspace.git_branch && (
                      <div className="mt-1 flex items-center gap-1 text-muted-foreground">
                        <GitFork aria-hidden className="size-3" />
                        <span className="truncate">{workspace.git_branch}</span>
                        {workspace.base_branch && <span className="truncate text-muted-foreground/70">← {workspace.base_branch}</span>}
                      </div>
                    )}
                  </div>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t(workspace.pinned ? "workspace.unpin" : "workspace.pin")}
                    title={t(workspace.pinned ? "workspace.unpin" : "workspace.pin")}
                    disabled={busy}
                    onClick={() => void run(() => updateAcpWorkspace(workspace.id, { pinned: !workspace.pinned }))}
                  >
                    {workspace.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                  </Button>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-1.5">
                  {props.onNewSession && (
                    <Button size="xs" variant="secondary" data-testid="acp-workspace-new-session" onClick={() => props.onNewSession?.(workspace.id)}>
                      <Plus className="size-3" />{t("workspace.newSession")}
                    </Button>
                  )}
                  {gitInfo === null && workspace.kind !== "worktree" && (
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={busy}
                      data-testid="acp-workspace-git-init"
                      onClick={() => void run(() => initAcpGit(workspace.id), () => {
                        setGitInfo(undefined);
                        setGitRevision((revision) => revision + 1);
                        toast.success(t("workspace.gitInitialized"));
                      })}
                    >
                      <GitBranch className="size-3" />{t("workspace.initializeGit")}
                    </Button>
                  )}
                  {props.onNewWorktree && gitInfo && (
                    <Button size="xs" variant="secondary" disabled={busy || !gitInfo.head_short} title={!gitInfo.head_short ? t("workspace.worktreeNeedsCommit") : undefined} onClick={() => props.onNewWorktree?.(workspace.id)}>
                      <GitFork className="size-3" />{t("workspace.newWorktree")}
                    </Button>
                  )}
                  {workspace.kind === "managed" && (
                    <Button size="xs" variant="secondary" disabled={busy} onClick={() => void run(() => cleanAcpWorkspace(workspace.id))}>
                      <Hammer className="size-3" />{t("workspace.cleanWork")}
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void run(() => updateAcpWorkspace(workspace.id, { archived: !workspace.archived }))}
                  >
                    {workspace.archived ? t("workspace.unarchive") : t("workspace.archive")}
                  </Button>
                  <Button size="xs" variant="destructive" disabled={busy} data-testid="acp-workspace-delete" onClick={() => setDeleting(true)}>
                    <Trash2 className="size-3" />{t("workspace.deleteWorkspace")}
                  </Button>
                </div>
              </Card>
            </section>
          )}

          {!workspace.archived && (
            page ? (
              <SettingsSection heading={t("workspace.permissionMode")}>
                <SettingsCard>
                  <SettingsRow
                    title={t("workspace.permissionMode")}
                    description={t("workspace.permissionModeDesc")}
                  >
                    <div className="flex items-center gap-2" data-testid="acp-workspace-permission">
                      <PermissionModeIcon
                        mode={effectiveWorkspacePermission}
                        className={effectiveWorkspacePermission === "ask" ? "text-muted-foreground" : undefined}
                      />
                      <Select
                        disabled={busy}
                        items={workspacePermissionItems}
                        value={workspacePermissionValue}
                        onValueChange={(value) => {
                          if (!value) return;
                          const next = value === "inherit" ? null : (value as PermissionMode);
                          void run(
                            async () => {
                              upsertAcpWorkspace(
                                await updateAcpWorkspace(workspace.id, { permission_mode: next }),
                              );
                            },
                            () => {
                              toast.success(t("workspace.permissionModeSaved"));
                            },
                          );
                        }}
                      >
                        <SelectTrigger
                          aria-label={t("workspace.permissionMode")}
                          className={cn(
                            sel,
                            effectiveWorkspacePermission === "auto_allow_all" &&
                              "text-amber-600 dark:text-amber-400",
                          )}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {workspacePermissionItems.map((item) => (
                            <SelectItem key={item.value} value={item.value}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
            ) : (
              <section data-testid="acp-workspace-permission">
                <InspectorHeading>{t("workspace.permissionMode")}</InspectorHeading>
                <Card size="sm" className="gap-0 py-0">
                  <CardContent className="space-y-1.5 p-2.5 text-xs">
                    {!props.compact && (
                      <p className="text-muted-foreground">{t("workspace.permissionModeDesc")}</p>
                    )}
                    <div className="flex items-center gap-1.5">
                      <PermissionModeIcon
                        mode={effectiveWorkspacePermission}
                        className={effectiveWorkspacePermission === "ask" ? "text-muted-foreground" : undefined}
                      />
                      <Select
                        disabled={busy}
                        items={workspacePermissionItems}
                        value={workspacePermissionValue}
                        onValueChange={(value) => {
                          if (!value) return;
                          const next = value === "inherit" ? null : (value as PermissionMode);
                          void run(
                            async () => {
                              upsertAcpWorkspace(
                                await updateAcpWorkspace(workspace.id, { permission_mode: next }),
                              );
                            },
                            () => {
                              toast.success(t("workspace.permissionModeSaved"));
                            },
                          );
                        }}
                      >
                        <SelectTrigger
                          aria-label={t("workspace.permissionMode")}
                          className={cn(
                            sel,
                            effectiveWorkspacePermission === "auto_allow_all" &&
                              "text-amber-600 dark:text-amber-400",
                          )}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {workspacePermissionItems.map((item) => (
                            <SelectItem key={item.value} value={item.value}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </CardContent>
                </Card>
              </section>
            )
          )}

          {!workspace.archived && !workspace.remote_root_path && (
            page ? (
              <SettingsSection heading={t("workspace.lsp")}>
                <SettingsCard>
                  <SettingsRow title={t("workspace.lsp")} description={t("workspace.lspDescription")}>
                    <Select
                      disabled={busy}
                      items={lspOptions}
                      value={workspace.lsp_access ?? "disabled"}
                      onValueChange={(value) => {
                        if (value) void run(async () => {
                          upsertAcpWorkspace(await updateAcpWorkspace(workspace.id, { lsp_access: value }));
                        });
                      }}
                    >
                      <SelectTrigger aria-label={t("workspace.lsp")} className={sel}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {lspOptions.map((item) => (
                          <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </SettingsRow>
                </SettingsCard>
                {workspace.lsp_access && workspace.lsp_access !== "disabled" && <LanguageServerRegistry key={workspace.id} workspaceId={workspace.id} />}
              </SettingsSection>
            ) : (
              <section>
                <InspectorHeading>{t("workspace.lsp")}</InspectorHeading>
                <Card size="sm" className="gap-0 py-0">
                  <CardContent className="space-y-1.5 p-2.5 text-xs">
                    <p className="text-muted-foreground" id={`lsp-description-${workspace.id}`}>
                      {t("workspace.lspDescription")}
                    </p>
                    <Select
                      disabled={busy}
                      items={lspOptions}
                      value={workspace.lsp_access ?? "disabled"}
                      onValueChange={(value) => {
                        if (value) void run(async () => {
                          upsertAcpWorkspace(await updateAcpWorkspace(workspace.id, { lsp_access: value }));
                        });
                      }}
                    >
                      <SelectTrigger aria-label={t("workspace.lsp")} aria-describedby={`lsp-description-${workspace.id}`} className={sel}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {lspOptions.map((item) => (
                          <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {workspace.lsp_access && workspace.lsp_access !== "disabled" && <LanguageServerRegistry key={workspace.id} workspaceId={workspace.id} />}
                  </CardContent>
                </Card>
              </section>
            )
          )}

          {page ? (
            <div data-testid="acp-workspace-target"><SettingsSection heading={t("workspace.target")}>
              <SettingsCard>
                <SettingsRow title={t("workspace.target")} description={t("workspace.targetDesc")}>
                  <Select
                    disabled={busy}
                    items={targetLocationItems}
                    value={targetLocationId}
                    onValueChange={(value) => setTargetLocationId(value ?? "")}
                  >
                    <SelectTrigger aria-label={t("workspace.target")} className={sel}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {targetLocationItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </SettingsRow>
                {remoteTarget && (
                  <SettingsRow title={t("workspace.targetRoot")}>
                    <Input
                      aria-label={t("workspace.targetRoot")}
                      className={cn(inp, "w-full sm:w-72")}
                      disabled={busy}
                      placeholder="/scratch/workspaces/..."
                      value={remoteRootPath}
                      onChange={(event) => setRemoteRootPath(event.target.value)}
                    />
                  </SettingsRow>
                )}
                <SettingsCardFooter>
                  <Button
                    disabled={busy || !targetChanged}
                    onClick={() =>
                      void run(
                        () =>
                          updateAcpWorkspace(workspace.id, {
                            target_location_id: targetLocationId || null,
                            remote_root_path: targetRoot,
                          }),
                        () => {
                          toast.success(t("workspace.targetSaved"));
                        },
                      )
                    }
                  >
                    {t("workspace.targetSave")}
                  </Button>
                </SettingsCardFooter>
              </SettingsCard>
            </SettingsSection></div>
          ) : (
            <section data-testid="acp-workspace-target">
              <InspectorHeading><span className="inline-flex items-center gap-1"><Server className="size-3" />{t("workspace.target")}</span></InspectorHeading>
              <Card size="sm" className="gap-0 py-0">
                <CardContent className="space-y-1.5 p-2.5 text-xs">
                  <Select
                    disabled={busy}
                    items={targetLocationItems}
                    value={targetLocationId}
                    onValueChange={(value) => setTargetLocationId(value ?? "")}
                  >
                    <SelectTrigger aria-label={t("workspace.target")} className={sel}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {targetLocationItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {remoteTarget && (
                    <Input
                      aria-label={t("workspace.targetRoot")}
                      className={inp}
                      disabled={busy}
                      placeholder="/scratch/workspaces/..."
                      value={remoteRootPath}
                      onChange={(event) => setRemoteRootPath(event.target.value)}
                    />
                  )}
                  <Button
                    size="xs"
                    variant="secondary"
                    className="w-full"
                    disabled={busy || !targetChanged}
                    onClick={() =>
                      void run(
                        () =>
                          updateAcpWorkspace(workspace.id, {
                            target_location_id: targetLocationId || null,
                            remote_root_path: targetRoot,
                          }),
                        () => {
                          toast.success(t("workspace.targetSaved"));
                        },
                      )
                    }
                  >
                    {t("workspace.targetSave")}
                  </Button>
                </CardContent>
              </Card>
            </section>
          )}

          {mountSection}
        </>
      )}

      {showFiles && page && (
        <SettingsSection heading={t("workspace.files")} description={t("workspace.fileManagerDesc")}>
          <SettingsCard><div className="p-2"><AcpWorkspaceFiles
            workspaceId={workspace.id}
            sourceEditorId={props.sourceEditorId}
            dir={dir}
            onDirChange={(next) => {
              setDir(next);
              setRequestedPath(null);
            }}
            reloadKey={props.reloadKey}
            requestedPath={requestedPath}
            onBusyChange={setBusy}
          /></div></SettingsCard>
        </SettingsSection>
      )}

      {showFiles && page && workspace.kind === "managed" && (
        <SettingsSection heading={t("workspace.outputs")}>
          <SettingsCard divided={false}>
            <div className="space-y-1 p-2 text-xs" data-testid="acp-workspace-outputs">
              {outputs === null ? (
                <SettingsEmptyRow>{t("workspace.outputsUnavailable")}</SettingsEmptyRow>
              ) : outputs.length === 0 ? (
                <SettingsEmptyRow>{t("workspace.outputsEmpty")}</SettingsEmptyRow>
              ) : (
                outputs.map((entry) => (
                  <button
                    key={entry.rel_path}
                    type="button"
                    className="flex w-full items-center gap-1.5 rounded-md px-3 py-2 text-left hover:bg-accent"
                    title={entry.rel_path}
                    data-testid="acp-workspace-output"
                    onClick={() => {
                      setDir(entry.rel_path.split("/").slice(0, -1).join("/"));
                      setRequestedPath(entry.rel_path);
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate font-mono">{entry.rel_path.replace(/^outputs\//, "")}</span>
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{entry.size} B</span>
                  </button>
                ))
              )}
            </div>
            <SettingsCardFooter>
              <Button
                variant="outline"
                data-testid="acp-workspace-promote"
                disabled={busy || outputs === null || outputs.length === 0}
                onClick={() =>
                  void run(async () => {
                    const result = await promoteToDatalake({
                      workspace_id: workspace.id,
                      namespace: workspace.tags[0] || "promoted",
                    });
                    const uri = result.logical_uri ?? (result.asset?.id ? `datalake://${result.asset.id}` : "");
                    toast.success(`Promoted to data lake: ${uri}`);
                    return result;
                  })
                }
              >
                <Database /> Promote to Data Lake
              </Button>
            </SettingsCardFooter>
          </SettingsCard>
        </SettingsSection>
      )}

      {page && props.includeGit !== false && (
        <SettingsSection heading={t("workspace.changes")}>
          <SettingsCard><div className="h-[30rem]"><AcpWorkspaceGit key={gitRevision} workspaceId={workspace.id} reloadKey={props.reloadKey} /></div></SettingsCard>
        </SettingsSection>
      )}

      {showFiles && !page && (
        <section className={fillHeight ? "flex min-h-0 flex-1 flex-col" : undefined}>
          <AcpWorkspaceFiles
            fillHeight={fillHeight}
            workspaceId={workspace.id}
            sourceEditorId={props.sourceEditorId}
            dir={dir}
            onDirChange={(next) => {
              setDir(next);
              setRequestedPath(null);
            }}
            reloadKey={props.reloadKey}
            requestedPath={requestedPath}
            onBusyChange={setBusy}
          />
        </section>
      )}

      {showFiles && !page && workspace.kind === "managed" && (
        <section className={fillHeight ? "max-h-1/3 shrink-0 overflow-y-auto" : undefined} data-testid="acp-workspace-outputs">
          <InspectorHeading>{t("workspace.outputs")}</InspectorHeading>
          <Card size="sm" className="gap-0 py-0">
            <CardContent className="space-y-1 p-2 text-xs">
              {outputs === null ? (
                <p className="text-[11px] text-muted-foreground">{t("workspace.outputsUnavailable")}</p>
              ) : outputs.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">{t("workspace.outputsEmpty")}</p>
              ) : (
                outputs.map((entry) => (
                  <button
                    key={entry.rel_path}
                    type="button"
                    className="flex w-full items-center gap-1.5 rounded-sm px-1 py-0.5 text-left hover:bg-accent"
                    title={entry.rel_path}
                    data-testid="acp-workspace-output"
                    onClick={() => {
                      setDir(entry.rel_path.split("/").slice(0, -1).join("/"));
                      setRequestedPath(entry.rel_path);
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate font-mono">{entry.rel_path.replace(/^outputs\//, "")}</span>
                    <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{entry.size} B</span>
                  </button>
                ))
              )}
              <Button
                size="xs"
                variant="secondary"
                className="mt-1.5 w-full"
                data-testid="acp-workspace-promote"
                disabled={busy || outputs === null || outputs.length === 0}
                onClick={() =>
                  void run(async () => {
                    const result = await promoteToDatalake({
                      workspace_id: workspace.id,
                      namespace: workspace.tags[0] || "promoted",
                    });
                    const uri = result.logical_uri ?? (result.asset?.id ? `datalake://${result.asset.id}` : "");
                    toast.success(`Promoted to data lake: ${uri}`);
                    return result;
                  })
                }
              >
                <Database className="size-3" /> Promote to Data Lake
              </Button>
            </CardContent>
          </Card>
        </section>
      )}

      {props.includeGit !== false && !page && (
        <AcpWorkspaceGit key={gitRevision} workspaceId={workspace.id} reloadKey={props.reloadKey} />
      )}

      {showSettings && deleting && (
        <AcpWorkspaceDeleteDialog workspace={workspace} onClose={() => setDeleting(false)}
          // The list follows at once instead of waiting for the next push.
          onDeleted={() => Promise.all([refreshAcpWorkspaces(), refreshAcpOverview()]).then(() => undefined)} />
      )}
    </div>
  );
}

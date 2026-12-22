import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  fetchAcpDiscoveredSkillManifest, fetchAcpHarnesses, fetchAcpSkillInventory, fetchAcpSkillProviders, fetchAcpSkills, fetchAcpSystemSkills,
} from "./acp-api";
import { Button } from "@/components/ui/button";
import { AcpSkillCatalog } from "./acp-skill-catalog";
import { openAcpSkillBrowser, type SkillBrowserTarget } from "./acp-store";
import { AcpBundledSkillSettings } from "./acp-bundled-skill-settings";
import { AcpSkillFiles } from "./acp-skill-files";
import { AcpSkillLibrarySheet, type SkillLibrarySelection } from "./acp-skill-library-sheet";
import { AcpInstalledSkillSource } from "./acp-skill-monaco";
import { AcpSkillSidebarLayout, AcpSkillSidebarProvider } from "./acp-skill-sidebar";
import { AcpSkillStudio } from "./acp-skill-studio";
import type { AcpSystemSkill, DiscoveredSkill, HarnessConfig, SkillCandidate, SkillInventoryItem, SkillProviderView } from "./acp-types";

type SkillBrowserData = {
  providers: SkillProviderView[];
  harnesses: HarnessConfig[];
  item?: SkillInventoryItem;
  system?: AcpSystemSkill;
  discovered: DiscoveredSkill[];
  manifest?: string | null;
};

export function AcpSkillBrowser({ editorId, target, onClose, onCloseStateChange }: {
  editorId: string;
  target?: SkillBrowserTarget;
  onClose: () => void;
  onCloseStateChange: (dirty: boolean, saving: boolean) => void;
}) {
  const { t } = useTranslation("acp");
  if (!target) return <div className="h-full overflow-auto p-4"><AcpSkillCatalog /></div>;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="shrink-0 border-b px-2 py-1">
        <Button size="sm" variant="ghost" onClick={() => openAcpSkillBrowser()}>{t("skills.browser.title")}</Button>
      </header>
      <AcpSkillSidebarProvider editorId={editorId}>
        <SkillBrowserDetail target={target} onClose={onClose} onCloseStateChange={onCloseStateChange} />
      </AcpSkillSidebarProvider>
    </div>
  );
}

function SkillBrowserDetail({ target, onClose, onCloseStateChange }: {
  target: SkillBrowserTarget;
  onClose: () => void;
  onCloseStateChange: (dirty: boolean, saving: boolean) => void;
}) {
  const { name, destination, bundled, installationId, discoveryId, cwd, preset } = target;
  const { t } = useTranslation("acp");
  const [data, setData] = useState<SkillBrowserData | null>(null);
  const [file, setFile] = useState<string | null>("SKILL.md");
  const [error, setError] = useState("");
  const [fork, setFork] = useState<SkillInventoryItem | null>(null);
  const [candidate, setCandidate] = useState<{ skill: SkillCandidate; manifest?: string | null } | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    const context = { cwd, preset };
    const scanByName = !bundled && destination === undefined && !installationId;
    void Promise.all([
      fetchAcpSkillProviders(),
      bundled ? Promise.resolve([]) : fetchAcpHarnesses(),
      bundled || scanByName ? fetchAcpSystemSkills(abort.signal) : Promise.resolve([]),
      discoveryId ? Promise.resolve([]) : fetchAcpSkillInventory(name, abort.signal),
      scanByName ? fetchAcpSkills(context) : Promise.resolve(null),
    ]).then(async ([providers, harnesses, systems, items, scan]) => {
      if (abort.signal.aborted) return;
      const matches = items.filter(item => item.name === name);
      const item = matches.find(item => bundled ? !!item.source && "system" in item.source
        : installationId ? item.installation_id === installationId
        : destination !== undefined && item.destination_identity === destination);
      const system = systems.find(skill => skill.id === name);
      const discovered = (scan?.skills ?? []).filter(skill => skill.name === name && (!discoveryId || skill.id === discoveryId));
      const local = discovered.length === 1 ? discovered[0] : undefined;
      const installed = item ?? (local && matches.find(item =>
        [item.canonical_path, ...item.placements.map(place => place.skill_path)]
          .some(path => path === local.directory_path || path === local.canonical_directory_path)))
        ?? (!discoveryId && !installationId && destination === undefined && discovered.length === 0 && matches.length === 1
          ? matches[0] : undefined);
      const manifest = local && !installed
        ? (await fetchAcpDiscoveredSkillManifest(local.id, context, abort.signal)).content : undefined;
      if (abort.signal.aborted) return;
      setData({
        providers,
        harnesses: harnesses.filter(harness => harness.enabled && providers.some(provider => provider.id === harness.preset)),
        item: installed,
        system: bundled || (installed?.source && "system" in installed.source) || (!installed && !discovered.length) ? system : undefined,
        discovered,
        manifest,
      });
    }).catch(cause => {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => abort.abort();
  }, [name, destination, bundled, installationId, discoveryId, cwd, preset]);

  const selection = useMemo<SkillLibrarySelection | null>(() => data?.item ? {
    kind: "manage", item: data.item, visibleTo: data.item.visible_to ?? [],
  } : null, [data]);
  const installSelection = useMemo<SkillLibrarySelection | null>(() => candidate ? {
    kind: "add", candidate: candidate.skill,
  } : null, [candidate]);

  if (data && !data.item && !data.system && data.discovered.length === 1) {
    const local = data.discovered[0];
    return (
      <AcpSkillSidebarLayout title={name} testId="acp-skill-editor" sections={{ files: <>
        <AcpSkillFiles name={name} files={["SKILL.md"]} activePath="SKILL.md" onOpen={setFile} />
        <p className="break-all text-muted-foreground">{local.directory_path}</p>
      </> }}>
        <AcpInstalledSkillSource previewManifest={data.manifest} />
      </AcpSkillSidebarLayout>
    );
  }
  if (data && !data.item && !data.system && data.discovered.length > 1) {
    return <div className="space-y-2 overflow-auto p-4 text-sm">
      <p>{t("skills.browser.chooseSource", { name })}</p>
      {data.discovered.map(skill => (
        <Button key={skill.id} variant="outline" className="block h-auto whitespace-normal break-all text-left"
          onClick={() => openAcpSkillBrowser({ name, discoveryId: skill.id, cwd, preset })}>{skill.directory_path}</Button>
      ))}
    </div>;
  }
  if (!data || (!data.item && !data.system)) {
    return <div className="p-6 text-sm text-muted-foreground" role={error ? "alert" : "status"}>
      {error || t(data ? "skills.browser.unavailable" : "skills.adoption.bulk.scanning")}
    </div>;
  }
  if (data.system) {
    return (
      <AcpSkillSidebarLayout title={name} testId="acp-skill-editor"
        sections={{
          files: <>
            <AcpSkillFiles name={name} files={data.item?.files ?? data.system.file_paths} activePath={file} onOpen={setFile} />
            <p className="text-muted-foreground">{t("skills.system.manageDescription")}</p>
          </>,
          installation: <AcpBundledSkillSettings providers={data.providers} skill={data.system} />,
        }}>
        <AcpInstalledSkillSource item={data.item} bundledName={name} file={file} onFileChange={setFile} />
      </AcpSkillSidebarLayout>
    );
  }

  const installed = new Map([[name, data.item]]);
  return (
    <>
      {!fork && !installSelection && selection && <AcpSkillLibrarySheet inTab selection={selection} providers={data.providers}
        harnesses={data.harnesses} installed={installed} onClose={onClose} onFork={setFork} />}
      {fork && <AcpSkillStudio inTab onCloseStateChange={onCloseStateChange} from={fork} harnesses={data.harnesses} onClose={() => setFork(null)}
        onInstall={(skill, manifest) => { setFork(null); setCandidate({ skill, manifest }); }} />}
      {installSelection && <AcpSkillLibrarySheet inTab previewManifest={candidate?.manifest} selection={installSelection} providers={data.providers}
        harnesses={data.harnesses} installed={installed} onClose={() => setCandidate(null)} />}
    </>
  );
}

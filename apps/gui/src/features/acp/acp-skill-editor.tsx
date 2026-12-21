import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  fetchAcpHarnesses, fetchAcpSkillInventory, fetchAcpSkillProviders, fetchAcpSystemSkills,
} from "./acp-api";
import { AcpBundledSkillSettings } from "./acp-bundled-skill-settings";
import { AcpSkillFiles } from "./acp-skill-files";
import { AcpSkillLibrarySheet, type SkillLibrarySelection } from "./acp-skill-library-sheet";
import { AcpInstalledSkillSource } from "./acp-skill-monaco";
import { AcpSkillSidebarLayout, AcpSkillSidebarProvider } from "./acp-skill-sidebar";
import { AcpSkillStudio } from "./acp-skill-studio";
import type { AcpSystemSkill, HarnessConfig, SkillCandidate, SkillInventoryItem, SkillProviderView } from "./acp-types";

type SkillEditorData = {
  providers: SkillProviderView[];
  harnesses: HarnessConfig[];
  item?: SkillInventoryItem;
  system?: AcpSystemSkill;
};

export function AcpSkillEditor({ editorId, ...props }: Parameters<typeof SkillEditorContent>[0] & { editorId: string }) {
  return <AcpSkillSidebarProvider editorId={editorId}><SkillEditorContent {...props} /></AcpSkillSidebarProvider>;
}

function SkillEditorContent({ name, destination, bundled, onClose, onCloseStateChange }: {
  name: string;
  destination: string;
  bundled: boolean;
  onClose: () => void;
  onCloseStateChange?: (dirty: boolean, saving: boolean) => void;
}) {
  const { t } = useTranslation("acp");
  const [data, setData] = useState<SkillEditorData | null>(null);
  const [file, setFile] = useState<string | null>("SKILL.md");
  const [error, setError] = useState("");
  const [fork, setFork] = useState<SkillInventoryItem | null>(null);
  const [candidate, setCandidate] = useState<{ skill: SkillCandidate; manifest?: string | null } | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    void Promise.all([
      fetchAcpSkillProviders(),
      bundled ? Promise.resolve([]) : fetchAcpHarnesses(),
      bundled ? fetchAcpSystemSkills(abort.signal) : Promise.resolve([]),
      fetchAcpSkillInventory(name, abort.signal),
    ]).then(([providers, harnesses, systems, items]) => {
      if (abort.signal.aborted) return;
      setData({
        providers,
        harnesses: harnesses.filter(harness => harness.enabled && providers.some(provider => provider.id === harness.preset)),
        item: items.find(item => item.name === name && (bundled ? !!item.source && "system" in item.source : item.destination_identity === destination)),
        system: systems.find(skill => skill.id === name),
      });
    }).catch(cause => {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => abort.abort();
  }, [name, destination, bundled]);

  const selection = useMemo<SkillLibrarySelection | null>(() => data?.item ? {
    kind: "manage", item: data.item, visibleTo: data.item.visible_to ?? [],
  } : null, [data]);
  const installSelection = useMemo<SkillLibrarySelection | null>(() => candidate ? {
    kind: "add", candidate: candidate.skill,
  } : null, [candidate]);

  if (!data || (!data.item && !data.system)) {
    return <div className="p-6 text-sm text-muted-foreground" role={error ? "alert" : "status"}>
      {error || t(data ? "skills.empty" : "skills.adoption.bulk.scanning")}
    </div>;
  }
  if (data.system) {
    return (
      <AcpSkillSidebarLayout title={name} testId="acp-skill-editor"
        sections={{
          files: <>
            <AcpSkillFiles name={name} files={data.item?.files ?? ["SKILL.md"]} activePath={file} onOpen={setFile} />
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

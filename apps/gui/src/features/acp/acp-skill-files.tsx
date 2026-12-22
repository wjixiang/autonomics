import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Maximize2 } from "lucide-react";
import { FileManager, type FileManagerEntry, type FileManagerSource } from "@/components/file-manager";
import { Button } from "@/components/ui/button";
import { useContainerSidebar } from "@/components/ui/container-sidebar";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

// Package and draft inventories list files only. Synthesize their parent folders
// without exposing any of the surrounding workspace or host filesystem.
function skillFileSource(files: readonly string[] = []): FileManagerSource {
  const folders = new Map<string, FileManagerEntry[]>();
  folders.set("", []);
  for (const file of files) {
    const parts = file.split("/");
    let parent = "";
    for (const [index, part] of parts.entries()) {
      const path = parent ? parent + "/" + part : part;
      const isDir = index < parts.length - 1;
      if (!folders.has(path)) {
        folders.get(parent)!.push({ path, isDir });
        if (isDir) folders.set(path, []);
      }
      parent = path;
    }
  }
  return { list: async dir => folders.get(dir) ?? [], searchEntries: [...folders.values()].flat() };
}

export function AcpSkillFiles({ name, files, activePath, onOpen, actions, executable, disabled }: {
  name: string;
  files?: string[] | null;
  activePath?: string | null;
  onOpen: (path: string) => void;
  actions?: ReactNode;
  executable?: string[];
  disabled?: boolean;
}) {
  const { t } = useTranslation("acp");
  const { closeIfDrawer } = useContainerSidebar();
  const [expanded, setExpanded] = useState(false);
  const fileList = useMemo(() => (Array.isArray(files) ? files : []), [files]);
  const source = useMemo(() => skillFileSource(fileList), [fileList]);
  const decorations = useMemo(() => new Map(executable?.map(path => [
    path, { badge: "+x", label: t("skills.studio.executable"), color: "var(--muted-foreground)" },
  ])), [executable, t]);
  const count = t("skills.library.files", { count: fileList.length });
  const browser = (compact: boolean) => (
    <FileManager source={source} resetKey={name} reloadKey={source}
      rootLabel={name} compact={compact} readOnly preview={false}
      fileDecorations={decorations} requestedPath={activePath}
      openFilesOnClick onOpenFile={({ path }) => {
        if (disabled) return;
        setExpanded(false);
        onOpen(path);
        closeIfDrawer();
      }} />
  );
  return (
    <div className="flex min-h-40 min-w-0 flex-1 flex-col gap-2" data-testid="acp-skill-files">
      <div className="flex shrink-0 items-center gap-1 px-1">
        <span className="min-w-0 flex-1 truncate font-medium text-muted-foreground">{count}</span>
        {actions}
        <Button size="icon-xs" variant="ghost" aria-label={t("workspace.openFileManager")}
          title={t("workspace.openFileManager")} onClick={() => setExpanded(true)}>
          <Maximize2 aria-hidden className="size-3.5" />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden" inert={disabled}>
        {browser(true)}
      </div>
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="flex h-[min(48rem,88vh)] w-[min(76rem,94vw)] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(76rem,94vw)]">
          <DialogHeader className="shrink-0 border-b px-4 py-3">
            <DialogTitle className="truncate pr-8 text-sm font-semibold">{name} · {count}</DialogTitle>
          </DialogHeader>
          {expanded && browser(false)}
        </DialogContent>
      </Dialog>
    </div>
  );
}

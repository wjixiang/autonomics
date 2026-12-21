import { createContext, useContext, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FolderTree, GitBranch, Package, PanelRight } from "lucide-react";
import { useEditorSidebarToggle } from "@/app/workbench/sidebar-toggle-registry";
import { Button } from "@/components/ui/button";
import { ContainerSidebarLayout } from "@/components/ui/container-sidebar";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const tabs = [
  { id: "files", icon: FolderTree },
  { id: "versions", icon: GitBranch },
  { id: "installation", icon: Package },
] as const;

type SkillSidebarTab = typeof tabs[number]["id"];
const SkillSidebarContext = createContext<{
  open: boolean;
  setOpen: (open: boolean) => void;
  selected: SkillSidebarTab;
  setSelected: (tab: SkillSidebarTab) => void;
} | null>(null);

export function AcpSkillSidebarProvider({ editorId, children }: { editorId: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  const [selected, setSelected] = useState<SkillSidebarTab>("files");
  useEditorSidebarToggle(editorId, () => setOpen(value => !value));
  return <SkillSidebarContext.Provider value={{ open, setOpen, selected, setSelected }}>
    {children}
  </SkillSidebarContext.Provider>;
}

export function AcpSkillSidebarLayout({ title, children, sidebar, sections, testId }: {
  title: string;
  children: ReactNode;
  sidebar?: ReactNode;
  sections?: Partial<Record<SkillSidebarTab, ReactNode>>;
  testId: string;
}) {
  const { t } = useTranslation("acp");
  const state = useContext(SkillSidebarContext);
  if (!state) throw new Error("AcpSkillSidebarLayout requires AcpSkillSidebarProvider");
  const label = t("skills.editor.management");
  const available = tabs.filter(tab => !!sections?.[tab.id]);
  const selected = available.find(tab => tab.id === state.selected)?.id ?? available[0]?.id;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid={testId}>
      <ContainerSidebarLayout open={false} onOpenChange={() => {}} sidebar={null} sidebarLabel={label}
        rightOpen={state.open} onRightOpenChange={state.setOpen}
        rightSidebarLabel={label} rightStorageKey="autonomics.acp.skillSidebar.width" rightDefaultWidth={360}
        rightSidebar={
          <div className="flex min-h-0 flex-1 flex-col text-xs">
            {selected ? (
              <Tabs value={selected} onValueChange={value => state.setSelected(value as SkillSidebarTab)}
                className="min-h-0 flex-1 gap-0">
                <div className="tab-header flex shrink-0 items-center border-b px-2">
                  <TabsList aria-label={label} className="h-auto gap-0.5 rounded-none bg-transparent p-0">
                    {available.map(({ id, icon: Icon }) => {
                      const title = t(`skills.editor.${id}`);
                      return <TabsTrigger key={id} value={id} aria-label={title} title={title}
                        className="size-8 flex-none rounded-md border-0 p-0 hover:bg-accent data-active:bg-secondary data-active:text-secondary-foreground data-active:shadow-none">
                        <Icon aria-hidden />
                      </TabsTrigger>;
                    })}
                  </TabsList>
                </div>
                {available.map(({ id }) => (
                  <TabsContent key={id} value={id} keepMounted
                    className="min-h-0 overflow-y-auto p-3 text-xs data-[hidden]:hidden">
                    <div className="flex min-h-full flex-col gap-3">{sections?.[id]}</div>
                  </TabsContent>
                ))}
              </Tabs>
            ) : <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">{sidebar}</div>}
          </div>
        }
      >
        <header className="tab-header flex shrink-0 items-center justify-between gap-2 border-b px-3">
          <h1 className="min-w-0 truncate text-xs font-semibold" title={title}>{title}</h1>
          <Button variant={state.open ? "secondary" : "ghost"} size="icon-xs"
            aria-label={t("skills.editor.toggle")} aria-pressed={state.open} title={t("skills.editor.toggle")}
            onClick={() => state.setOpen(!state.open)}><PanelRight /></Button>
        </header>
        {children}
      </ContainerSidebarLayout>
    </div>
  );
}

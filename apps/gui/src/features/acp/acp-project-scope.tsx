import { useTranslation } from "react-i18next";
import { updateProjectAcp } from "@/app/workbench/workbench-store";
import { useAcpScope } from "./acp-project";

export function AcpProjectScope() {
  const { t } = useTranslation("workbench");
  const { project, scope } = useAcpScope();
  if (!project) return null;
  return (
    <div role="group" aria-label={project.name} className="flex gap-1 rounded-md bg-muted p-1 text-xs">
      {[false, true].map(all => (
        <button key={String(all)} type="button" aria-pressed={all === !scope}
          className="flex-1 whitespace-nowrap rounded px-2 py-1 text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-xs"
          onClick={() => updateProjectAcp(project.id, { showAllAcp: all })}>
          {t(all ? "projects.all" : "projects.only")}
        </button>
      ))}
    </div>
  );
}

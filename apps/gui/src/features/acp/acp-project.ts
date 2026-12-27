import { useActiveProject } from "@/app/workbench/workbench-store";

export function useAcpScope() {
  const project = useActiveProject();
  return { project, scope: project?.showAllAcp ? undefined : project };
}

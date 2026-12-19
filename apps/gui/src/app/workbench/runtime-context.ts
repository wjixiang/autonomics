/**
 * Runtime context: the single useGatewayRuntime() instance lives in App; the
 * workbench shell provides it here so editor bodies (config/agents/acp and
 * feature editors) can read agent state without prop drilling.
 */

import { createContext, useContext } from "react";
import type { useGatewayRuntime } from "@/app/use-gateway-runtime";

export type GatewayRuntime = ReturnType<typeof useGatewayRuntime>;

export const WorkbenchRuntimeContext = createContext<GatewayRuntime | null>(null);

export function useWorkbenchRuntime(): GatewayRuntime {
  const runtime = useContext(WorkbenchRuntimeContext);
  if (!runtime) throw new Error("useWorkbenchRuntime used outside WorkbenchShell");
  return runtime;
}

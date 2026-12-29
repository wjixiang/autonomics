import { activeProjectId, currentProject } from "@/app/workbench/workbench-store";
import { useState, type ReactElement, type ReactNode } from "react";
import i18next from "i18next";
import { useTranslation } from "react-i18next";
import { Check, Plus, Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { leafName } from "@/features/agent";
import { createAcpSession } from "./acp-api";
import { AcpAgentIcon } from "./acp-agent-icon";
import { cacheAcpSessionDetail, openAcpSessionTab } from "./acp-store";
import type { AcpWorkspace, HarnessConfig, SessionDetail } from "./acp-types";

/** Above this many harnesses the picker gets a filter box. */
const FILTER_THRESHOLD = 8;

/** Where a one-click session with this harness runs: the workspace, else the harness default. */
export function quickLaunchDir(harness: HarnessConfig, workspace?: AcpWorkspace): string {
  return (workspace?.root_path || harness.default_cwd || "").trim();
}

/**
 * Start a session with the harness's launch settings and inherited permission
 * policy (workspace override > harness override > global default) and MCP access.
 */
export async function launchHarnessSession(
  harness: HarnessConfig,
  workspace?: AcpWorkspace,
): Promise<SessionDetail> {
  try {
    const origin = activeProjectId();
    const project = currentProject();
    if (project && !project.workspaceId) throw new Error(i18next.t("workbench:projects.unavailable"));
    const detail = await createAcpSession({
      harness_id: harness.id,
      workspace_id: project?.workspaceId ?? workspace?.id,
      attach_mcp: harness.attach_mcp,
      auto_start: true,
    });
    cacheAcpSessionDetail(detail);
    if (activeProjectId() === origin) openAcpSessionTab(detail.id, detail.title);
    return detail;
  } catch (cause) {
    toast.error(cause instanceof Error ? cause.message : String(cause));
    throw cause;
  }
}

/**
 * Orca-style launch picker: "+" unfolds the configured harnesses, and clicking
 * one starts a session right away in `workspace` (or the harness's default
 * folder). The full form stays one item away.
 */
export function AcpHarnessPicker(props: {
  harnesses: HarnessConfig[];
  workspace?: AcpWorkspace;
  /** Id of the harness whose session is being created, to hold its row still. */
  creatingHarnessId?: string | null;
  onCreatingChange?: (harnessId: string | null) => void;
  onLaunched?: () => void;
  onCustom: () => void;
  className?: string;
  iconClassName?: string;
  label: string;
}) {
  const { t } = useTranslation("acp");
  return <AcpHarnessMenu
    harnesses={props.harnesses}
    workspace={props.workspace}
    heading={props.workspace ? t("picker.inWorkspace", { name: props.workspace.name }) : t("picker.pickHarness")}
    creatingHarnessId={props.creatingHarnessId}
    trigger={
      <Button size="icon-xs" variant="ghost" aria-label={props.label} title={props.label} className={props.className}>
        <Plus className={props.iconClassName ?? "size-3"} />
      </Button>
    }
    onPick={harness => {
      props.onCreatingChange?.(harness.id);
      launchHarnessSession(harness, props.workspace)
        .then(() => props.onLaunched?.())
        .finally(() => props.onCreatingChange?.(null));
    }}
    onCustom={props.onCustom}
  />;
}

type HarnessMenuProps = {
  harnesses: HarnessConfig[];
  workspace?: AcpWorkspace;
  heading: string;
  trigger: ReactElement;
  disabled?: boolean;
  selectedId?: string;
  creatingHarnessId?: string | null;
  onPick: (harness: HarnessConfig) => void;
  onCustom?: () => void;
  beforeHarnesses?: (query: string) => ReactNode;
  groupLabel?: string;
};

/** The caller decides whether a choice starts a session or only updates a draft. */
export function AcpHarnessMenu(props: HarnessMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={props.trigger} disabled={props.disabled} />
      <DropdownMenuContent align="start" className="w-64 p-0" data-acp-harness-picker={props.workspace?.id ?? ""}>
        <HarnessChoices {...props} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Only build choices for an open popup. A dispatch form can have a picker
// for every row, and reopening one should start with a fresh search.
function HarnessChoices(props: HarnessMenuProps) {
  const { t } = useTranslation("acp");
  const [query, setQuery] = useState("");
  const enabled = props.harnesses.filter(h => h.enabled);
  const searchable = enabled.length > FILTER_THRESHOLD;
  const needle = searchable ? query.trim().toLowerCase() : "";
  const visible = needle ? enabled.filter(h =>
    h.name.toLowerCase().includes(needle) || h.command?.toLowerCase().includes(needle)
  ) : enabled;
  const extra = props.beforeHarnesses?.(needle);

  return (
    <>
      <div className="sticky top-0 z-10 bg-popover">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="px-2 py-1.5">
            {props.heading}
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        {searchable && (
          <div className="relative px-1.5 pb-1">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(event) => {
                if (!["Escape", "Tab", "ArrowDown", "ArrowUp"].includes(event.key)) event.stopPropagation();
              }}
              placeholder={t("newSessionDialog.searchHarnesses")}
              aria-label={t("newSessionDialog.searchHarnesses")}
              className="h-7 pl-7 text-xs"
              autoFocus
            />
          </div>
        )}
      </div>
      {extra}
      {extra && visible.length > 0 && props.groupLabel && (
        <DropdownMenuGroup>
          <DropdownMenuLabel>{props.groupLabel}</DropdownMenuLabel>
        </DropdownMenuGroup>
      )}
      {visible.length === 0 ? (
        !extra && <p className="px-2 py-1.5 text-xs text-muted-foreground">
          {enabled.length === 0 ? t("newSessionDialog.noEnabledHarness") : t("newSessionDialog.noHarnessMatch")}
        </p>
      ) : (
        visible.map((harness) => {
          const dir = quickLaunchDir(harness, props.workspace);
          return (
            <DropdownMenuItem
              key={harness.id}
              data-acp-pick-harness={harness.id}
              disabled={props.creatingHarnessId === harness.id}
              onClick={() => props.onPick(harness)}
              data-selected={props.selectedId === harness.id || undefined}
              className="py-1.5"
            >
              {props.creatingHarnessId === harness.id ? (
                <span className="size-3.5 animate-spin rounded-full border border-current border-t-transparent" />
              ) : (
                <AcpAgentIcon
                  preset={harness.preset}
                  name={harness.name}
                  variant="inline"
                  size={14}
                  custom={!harness.preset}
                />
              )}
              <span className="min-w-0 flex-1 truncate">{harness.name}</span>
              {dir && (
                <span className="max-w-24 truncate font-mono text-[10px] text-muted-foreground" title={dir}>
                  {leafName(dir) || dir}
                </span>
              )}
              {props.selectedId === harness.id && <Check className="size-3.5 text-primary" />}
            </DropdownMenuItem>
          );
        })
      )}
      {props.onCustom && enabled.length > 0 && <>
        <DropdownMenuSeparator className="my-1" />
        <DropdownMenuItem onClick={props.onCustom} className="text-muted-foreground">
          {t("picker.custom")}
        </DropdownMenuItem>
      </>}
    </>
  );
}

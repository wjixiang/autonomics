import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, CornerDownRight, Layers, MessageSquare } from "lucide-react";
import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel } from "@/components/ui/dropdown-menu";
import { AcpAgentIcon, AcpHarnessMenu, type AcpWorkspace, type HarnessConfig, type SessionSummary } from "@/features/acp";

type Props = {
  label: string;
  name: string;
  harnesses: HarnessConfig[];
  workspace?: AcpWorkspace;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  allowAny?: boolean;
  target?: {
    fallback: string;
    sessions: { session: SessionSummary; value: string; disabled: boolean }[];
  };
};

export function TaskHarnessPicker({ label, name, harnesses, workspace, value, onChange, disabled, invalid, allowAny, target }: Props) {
  const { t } = useTranslation("work");
  const description = useId();
  const selectedId = !target ? value : value.startsWith("new:") ? value.slice(4) : undefined;
  const linked = target?.sessions.find(item => item.value === value)?.session;
  const inherit = target && value === "default";
  const fallback = target && harnesses.find(h => h.id === target.fallback);
  const harness = inherit ? fallback : harnesses.find(h => h.id === (linked?.harness_id ?? selectedId));
  const defaultName = t("dispatchInherit", { name: fallback?.name ?? t("choose") });
  const title = inherit ? defaultName
    : linked ? t("dispatchSession", { name: linked.title || linked.harness_name }) + " · " + linked.harness_name
    : !value ? t(allowAny ? "anyHarness" : "choose") : harness?.name ?? t("dispatchUnavailable");

  function beforeHarnesses(query: string) {
    if (!target) return allowAny && !query && <DropdownMenuItem onClick={() => onChange("")} className="py-1.5">
      <Layers /><span className="flex-1">{t("anyHarness")}</span>{!value && <Check className="text-primary" />}
    </DropdownMenuItem>;
    const matches = target.sessions.filter(({ session }) => !query ||
      [session.title, session.harness_name].some(text => text.toLowerCase().includes(query)));
    if (query && !matches.length) return null;
    return <>
      {!query && <DropdownMenuItem onClick={() => onChange("default")} className="py-1.5">
        <CornerDownRight /><span className="flex-1 truncate">{defaultName}</span>
        {inherit && <Check className="text-primary" />}
      </DropdownMenuItem>}
      {matches.length > 0 && <DropdownMenuGroup>
        <DropdownMenuLabel>{t("dispatchBound")}</DropdownMenuLabel>
        {matches.map(({ session, value: choice, disabled }) => <DropdownMenuItem key={session.id}
          data-pick-session={session.id} disabled={disabled} onClick={() => onChange(choice)} className="py-1.5"
          title={disabled ? t("dispatchUnavailable") : session.title}>
          <MessageSquare />
          <span className="min-w-0 flex-1 truncate">{session.title || session.harness_name}</span>
          <span className="max-w-24 truncate text-[11px] text-muted-foreground">{disabled ? t("dispatchUnavailable") : session.harness_name}</span>
          {value === choice && <Check className="text-primary" />}
        </DropdownMenuItem>)}
      </DropdownMenuGroup>}
    </>;
  }

  return <AcpHarnessMenu harnesses={harnesses} workspace={workspace} disabled={disabled}
    heading={workspace ? t("pickHarnessIn", { name: workspace.name }) : t("harness")}
    beforeHarnesses={beforeHarnesses} groupLabel={target ? t("dispatchNew") : undefined}
    selectedId={selectedId} onPick={h => onChange(target ? "new:" + h.id : h.id)}
    trigger={<button type="button" className="task-harness" name={name} value={value} aria-label={label}
      aria-describedby={description} title={title} aria-invalid={invalid}>
      {harness ? <AcpAgentIcon preset={harness.preset} name={harness.name} variant="inline" size={15} custom={!harness.preset} />
        : <Layers size={14} className="text-muted-foreground" />}
      <span className="flex-1 truncate" id={description}>{title}</span>
      <ChevronDown size={14} className="text-muted-foreground" />
    </button>}
  />;
}

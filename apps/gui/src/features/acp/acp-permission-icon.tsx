import { ShieldCheck, ShieldOff, ShieldQuestionMark } from "lucide-react";
import { cn } from "@/lib/utils";
import type { PermissionMode } from "./acp-types";

const PERMISSION_MODE_STYLE: Record<
  PermissionMode,
  { Icon: typeof ShieldQuestionMark; tone?: string }
> = {
  ask: { Icon: ShieldQuestionMark },
  auto_allow_workspace: {
    Icon: ShieldCheck,
    tone: "text-sky-600 dark:text-sky-400",
  },
  auto_allow_all: {
    Icon: ShieldOff,
    tone: "text-amber-600 dark:text-amber-400",
  },
};

export function PermissionModeIcon({
  mode,
  className,
}: {
  mode: PermissionMode;
  className?: string;
}) {
  const { Icon, tone } = PERMISSION_MODE_STYLE[mode];
  return (
    <Icon
      aria-hidden="true"
      className={cn("size-3.5 shrink-0", tone, className)}
    />
  );
}

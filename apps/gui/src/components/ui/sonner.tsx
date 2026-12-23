import { X } from "lucide-react";
import type { MouseEvent } from "react";
import { toast, Toaster as Sonner, type ToasterProps } from "sonner";

import { useTheme } from "@/hooks/use-theme";
import { cn } from "@/lib/utils";
import "./sonner.css";

/**
 * Toast action that turns the whole card into the trigger. The button itself is
 * visually hidden (still focusable); clicks anywhere on the card are forwarded
 * to it by `Toaster`; the caller dismisses the card afterwards.
 */
const toastCardAction = (label: string, onClick: () => void) => (
  <button type="button" className="toast-card-action sr-only" onClick={onClick}>
    {label}
  </button>
);

const handleToasterClickCapture = (event: MouseEvent<HTMLDivElement>) => {
  const target = event.target;
  if (
    !(target instanceof Element) ||
    target.closest("button, a, input, textarea, select, [role='button']")
  )
    return;
  const card = target.closest("[data-sonner-toast]");
  const trigger = card?.querySelector<HTMLButtonElement>(".toast-card-action");
  if (!card || !trigger) return;
  const selection = window.getSelection();
  if (
    selection &&
    !selection.isCollapsed &&
    card.contains(selection.anchorNode)
  )
    return;
  trigger.click();
};

/** Global toast host that follows the resolved app theme. */
const Toaster = ({
  className,
  closeButton = true,
  icons,
  ...props
}: ToasterProps) => {
  const { resolved } = useTheme();
  return (
    <div
      className="app-toaster-host"
      onClickCapture={handleToasterClickCapture}
    >
      <Sonner
        {...props}
        closeButton={closeButton}
        icons={{
          close: <X className="size-3.5" aria-hidden="true" />,
          ...icons,
        }}
        className={cn("app-toaster", className)}
        theme={resolved}
      />
    </div>
  );
};

export { Toaster, toast, toastCardAction };

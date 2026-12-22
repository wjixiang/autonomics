import { X } from "lucide-react";
import { Toaster as Sonner, type ToasterProps } from "sonner";

import { useTheme } from "@/hooks/use-theme";
import { cn } from "@/lib/utils";
import "./sonner.css";

/** Global toast host that follows the resolved app theme. */
const Toaster = ({
  className,
  closeButton = true,
  icons,
  ...props
}: ToasterProps) => {
  const { resolved } = useTheme();
  return (
    <Sonner
      {...props}
      closeButton={closeButton}
      icons={{ close: <X className="size-3.5" aria-hidden="true" />, ...icons }}
      className={cn("app-toaster", className)}
      theme={resolved}
    />
  );
};

export { Toaster };

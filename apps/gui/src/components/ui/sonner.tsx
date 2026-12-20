import { Toaster as Sonner, type ToasterProps } from "sonner";

import { useTheme } from "@/hooks/use-theme";
import { cn } from "@/lib/utils";
import "./sonner.css";

/** Global toast host that follows the resolved app theme. */
const Toaster = ({ className, ...props }: ToasterProps) => {
  const { resolved } = useTheme();
  return <Sonner {...props} className={cn("app-toaster", className)} theme={resolved} />;
};

export { Toaster };

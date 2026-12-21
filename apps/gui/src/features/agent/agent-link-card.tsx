import { createContext, type ReactNode } from "react";
import { BookOpen, Copy, ExternalLink, Library, Mail } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button, buttonVariants } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import i18next from "@/i18n";
import { copyText } from "./agent";
import { openResourceLink } from "./resource-links";

export type AgentLinkAction = {
  label: string;
  icon?: ReactNode;
  group?: "primary" | "external";
  run: () => void;
};

export type AgentFileLink = {
  address: string;
  actions?: AgentLinkAction[];
  hint?: string;
};

export const AgentFileLinks = createContext<((href: string) => AgentFileLink | undefined) | undefined>(undefined);

const menuItemClass =
  "h-8 w-full justify-start gap-2 rounded-md px-2 text-[0.8125rem] font-normal text-popover-foreground hover:bg-accent hover:text-accent-foreground focus-visible:border-transparent focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:ring-0 dark:hover:bg-accent [&_svg]:size-3.5 [&_svg]:text-muted-foreground hover:[&_svg]:text-accent-foreground focus-visible:[&_svg]:text-accent-foreground";

export function AgentLinkCard({ anchor, file, onClose }: {
  anchor: HTMLAnchorElement;
  file?: AgentFileLink;
  onClose: () => void;
}) {
  const { t } = useTranslation("agent", { keyPrefix: "links" });
  const href = anchor.dataset.agentFileLink ?? anchor.getAttribute("href") ?? "";
  const wiki = /^wiki:\/\//i.test(href);
  const bibliography = /^bib:\/\//i.test(href);
  const protocol = anchor.protocol;
  const web = protocol === "http:" || protocol === "https:";
  const email = protocol === "mailto:";
  const address = file?.address ?? (web && !wiki && !bibliography && !href.startsWith("#") ? anchor.href : href);
  const title = file ? t("file") : wiki ? t("wiki") : bibliography ? t("bibliography") : email ? t("email") : t("link");
  const desktopOpen = window.autonomicsDesktop?.openExternalLink;
  const actionLabel = email ? t("openEmail") : href.startsWith("#") ? t("openLink") : t("openWeb");
  const primaryActions = file?.actions?.filter((action) => action.group !== "external") ?? [];
  const externalActions = file?.actions?.filter((action) => action.group === "external") ?? [];

  function copyAddress() {
    void copyText(address).then((message) => {
      if (message === i18next.t("agent:copy.copied")) toast.success(message);
      else toast.error(message);
    }).catch((error: unknown) => toast.error(i18next.t("agent:copy.failed", { reason: String(error) })));
  }

  function openResource() {
    onClose();
    if (!openResourceLink(href, anchor.textContent?.trim() ?? "")) toast.error(t("openFailed"));
  }

  function renderFileAction({ label, icon, run }: AgentLinkAction) {
    return (
      <Button
        key={label}
        type="button"
        size="sm"
        variant="ghost"
        className={menuItemClass}
        onClick={() => { onClose(); run(); }}
      >
        {icon}
        <span className="truncate">{label}</span>
      </Button>
    );
  }

  return (
    <Popover open onOpenChange={(open) => { if (!open) onClose(); }}>
      <PopoverContent
        anchor={anchor}
        align="start"
        className="w-80 max-w-[calc(100vw-16px)] gap-0 overflow-hidden p-0"
        finalFocus={() => anchor.isConnected ? anchor : false}
      >
        <div className="flex flex-col gap-2 p-2.5">
          <PopoverTitle className="text-xs font-medium text-muted-foreground">{title}</PopoverTitle>
          <div className="max-h-24 select-text overflow-auto rounded-md border border-border/60 bg-muted px-2.5 py-1.5 font-mono text-xs leading-relaxed text-popover-foreground [overflow-wrap:anywhere] dark:bg-background/70">
            {address}
          </div>
          {file?.hint && <p className="text-xs text-muted-foreground">{file.hint}</p>}
        </div>
        <Separator />
        <div className="flex flex-col gap-0.5 p-1">
          {file ? (
            <>
              {primaryActions.map(renderFileAction)}
              {primaryActions.length > 0 && externalActions.length > 0 && (
                <Separator className="my-1 bg-border/60" />
              )}
              {externalActions.map(renderFileAction)}
              {externalActions.length > 0 && (
                <Separator className="my-1 bg-border/60" />
              )}
            </>
          ) : wiki || bibliography ? (
            <Button type="button" size="sm" variant="ghost" className={menuItemClass} onClick={openResource}>
              {wiki ? <BookOpen /> : <Library />}
              <span className="truncate">{wiki ? t("openWiki") : t("openBibliography")}</span>
            </Button>
          ) : (web || email) && (
            desktopOpen && !href.startsWith("#") ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={menuItemClass}
                onClick={() => {
                  onClose();
                  void desktopOpen(anchor.href).catch(() => toast.error(t("openFailed")));
                }}
              >
                {email ? <Mail /> : <ExternalLink />}
                <span className="truncate">{actionLabel}</span>
              </Button>
            ) : (
              <a
                href={anchor.href}
                target={web && !href.startsWith("#") ? "_blank" : undefined}
                rel="noopener noreferrer"
                className={buttonVariants({ size: "sm", variant: "ghost", className: menuItemClass })}
                onClick={onClose}
              >
                {email ? <Mail /> : <ExternalLink />}
                <span className="truncate">{actionLabel}</span>
              </a>
            )
          )}
          <Button type="button" size="sm" variant="ghost" className={menuItemClass} onClick={copyAddress}>
            <Copy />
            <span className="truncate">{file ? t("copyPath") : t("copyLink")}</span>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

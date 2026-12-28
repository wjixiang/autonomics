import { memo, useEffect, useState } from "react";
import { ChevronDown, Copy, FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AgentMarkdownBody, copyText, renderAgentMarkdown } from "@/features/agent";

// A saved run may outlive its session. Render the snapshot without resolving
// paths against the currently open workspace or launching live visual frames.
export const WorkReport = memo(function WorkReport({ text, evidence = false, initialOpen = true }: {
  text: string;
  evidence?: boolean;
  initialOpen?: boolean;
}) {
  const { t } = useTranslation("work");
  const [expanded, setExpanded] = useState(initialOpen);
  const [source, setSource] = useState(false);
  const [rendered, setRendered] = useState<{ text: string; html: string }>();
  const html = rendered?.text === text ? rendered.html : undefined;
  useEffect(() => {
    if (!expanded || html !== undefined) return;
    let current = true;
    void renderAgentMarkdown(text, { enableLocalImages: false, enableImageLinkPreviews: false })
      .catch(() => "")
      .then(value => { if (current) setRendered({ text, html: value }); });
    return () => { current = false; };
  }, [expanded, html, text]);

  const copy = (value: string) => void copyText(value).then(message => toast(message))
    .catch(reason => toast.error(t("agent:copy.failed", { reason: String(reason) })));
  return <div className="work-report">
    <div className="work-report-bar">
      <Button type="button" size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <ChevronDown className={expanded ? "" : "-rotate-90"} />{t(evidence ? "evidence" : "runOutput")}
      </Button>
      <div className="flex-1" />
      {expanded && html && <Button type="button" size="xs" variant="ghost" onClick={() => setSource(!source)}>
        <FileText />{t(source ? "showReport" : "showSource")}
      </Button>}
      <Button type="button" size="icon-xs" variant="ghost" title={t("copyReport")} aria-label={t("copyReport")} onClick={() => copy(text)}>
        <Copy />
      </Button>
    </div>
    {expanded && <div className="work-report-body" onClick={event => {
      const button = event.target instanceof Element && event.target.closest("[data-copy-code]");
      if (!button) return;
      const code = button.closest(".md-code")?.querySelector("pre code");
      if (code) copy(code.textContent ?? "");
    }}>
      {html === undefined ? <p className="work-note" role="status">{t("loading")}</p>
        : source || !html ? <pre className="work-report-source">{text}</pre>
        : <AgentMarkdownBody className="md" html={html} />}
    </div>}
  </div>;
});

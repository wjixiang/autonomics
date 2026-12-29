import { memo, useEffect, useState } from "react";
import { ChevronDown, Copy, FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AgentMarkdownBody, copyText, renderAgentMarkdown } from "@/features/agent";

function useCopyReport() {
  const { t } = useTranslation("work");
  return (value: string) => void copyText(value).then(message => toast(message))
    .catch(reason => toast.error(t("agent:copy.failed", { reason: String(reason) })));
}

export function CopyReportButton({ text }: { text: string }) {
  const { t } = useTranslation("work");
  const copy = useCopyReport();
  return <Button type="button" size="icon-xs" variant="ghost" title={t("copyReport")} aria-label={t("copyReport")}
    disabled={!text} onClick={() => copy(text)}>
    <Copy />
  </Button>;
}

// A saved run may outlive its session. Render the snapshot without resolving
// paths against the currently open workspace or launching live visual frames.
export const ReportBody = memo(function ReportBody({ text, source = false }: { text: string; source?: boolean }) {
  const { t } = useTranslation("work");
  const copy = useCopyReport();
  const [rendered, setRendered] = useState<{ text: string; html: string }>();
  const html = rendered?.text === text ? rendered.html : undefined;
  useEffect(() => {
    if (source || html !== undefined) return;
    let current = true;
    void renderAgentMarkdown(text, { enableLocalImages: false, enableImageLinkPreviews: false })
      .catch(() => "")
      .then(value => { if (current) setRendered({ text, html: value }); });
    return () => { current = false; };
  }, [source, html, text]);

  return <div className="work-report-body" onClick={event => {
    const button = event.target instanceof Element && event.target.closest("[data-copy-code]");
    if (!button) return;
    const code = button.closest(".md-code")?.querySelector("pre code");
    if (code) copy(code.textContent ?? "");
  }}>
    {source || html === "" ? <pre className="work-report-source">{text}</pre>
      : html === undefined ? <p className="work-note" role="status">{t("loading")}</p>
      : <AgentMarkdownBody className="md" html={html} />}
  </div>;
});

export const WorkReport = memo(function WorkReport({ text, evidence = false, initialOpen = true, inline = false }: {
  text: string;
  evidence?: boolean;
  initialOpen?: boolean;
  inline?: boolean;
}) {
  const { t } = useTranslation("work");
  const [expanded, setExpanded] = useState(initialOpen);
  const [source, setSource] = useState(false);
  return <div className="work-report">
    <div className="work-report-bar">
      {!inline && <Button type="button" size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <ChevronDown className={expanded ? "" : "-rotate-90"} />{t(evidence ? "evidence" : "runOutput")}
      </Button>}
      <div className="flex-1" />
      {expanded && <Button type="button" size="xs" variant="ghost" onClick={() => setSource(!source)}>
        <FileText />{t(source ? "showReport" : "showSource")}
      </Button>}
      <CopyReportButton text={text} />
    </div>
    {expanded && <ReportBody text={text} source={source} />}
  </div>;
});

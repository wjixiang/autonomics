import { useEffect, useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Bot, Check, ClipboardCheck, Eye, FileText, LoaderCircle, Pencil, RotateCcw, Sparkles, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { completeAcp } from "@/features/acp";
import { auditPrompt } from "./audit-prompt";
import type { DialogContext } from "./action-dialog";
import { useSessionAvailable } from "./run-record";
import { date, harnessName, type Task } from "./model";
import { CopyReportButton, ReportBody } from "./work-report";
import "./review-dialog.css";

type Props = DialogContext & {
  task: Task;
};

function ReviewDocument({ workspaceId, label, text, edit, writing }: {
  workspaceId: string;
  label: string; text: string; edit?: (value: string) => void; writing: boolean;
}) {
  const { t } = useTranslation("work");
  const [editing, setEditing] = useState(() => !text.trim());
  const [raw, setRaw] = useState(false);
  const source = edit ? editing : raw;
  return <section className="review-document" aria-label={label}>
    <div className="review-toolbar">
      <h3><FileText size={15} />{label}</h3>
      <Button size="xs" variant="ghost" onClick={() => edit ? setEditing(!editing) : setRaw(!raw)}>
        {source ? <Eye /> : edit ? <Pencil /> : <FileText />}
        {t(source ? "showReport" : edit ? "editSource" : "showSource")}
      </Button>
      <CopyReportButton text={text} />
    </div>
    {source && edit
      ? <Textarea className="review-editor" name="evidence" aria-label={label} value={text}
          placeholder={t("writeEvidence")} spellCheck={false} disabled={writing} onChange={e => edit(e.target.value)} />
      : <div className="review-preview" tabIndex={0} role="region" aria-label={t("showReport")}>
          {text.trim() ? <ReportBody workspaceId={workspaceId} text={text} source={source} />
            : <p className="work-note p-4">{t(edit ? "emptyEvidence" : "noRunOutput")}</p>}
        </div>}
  </section>;
}

export function ReviewDialog({ task, data, dismiss, navigate, write, writing }: Props) {
  const { t, i18n } = useTranslation("work");
  const run = task.current;
  const original = run?.result?.assistant_text ?? "";
  const [draft, setDraft] = useState(original);
  const [error, setError] = useState("");
  const stale = data.tasks.find(node => node.id === task.id)?.version !== task.version;
  const [decision, setDecision] = useState<"accept" | "return">();
  const [notes, setNotes] = useState({ accept: "", return: "" });
  const returning = decision === "return";
  const sessionId = run?.binding?.session_id;
  const available = useSessionAvailable(sessionId);
  const [redispatch, setRedispatch] = useState(true);
  const autoReturn = returning && !!sessionId && available !== false && redispatch;
  const editable = decision === "accept";
  const noteLabel = t(returning ? "feedback" : "auditNote");
  // Textareas normalize newlines. Keep the exact original bytes if the reviewer
  // made no effective edits, including when switching between preview and source.
  const snapshot = draft === original.replace(/\r\n?/g, "\n") ? original : draft;
  const title = t("audit");

  const noteId = useId();
  const [generation, setGeneration] = useState<AbortController | null>(null);
  const [suggestion, setSuggestion] = useState("");
  const evidence = editable ? snapshot : original;

  useEffect(() => () => generation?.abort(), [generation, stale, task.id, run?.id]);

  function cancelGeneration() {
    generation?.abort();
    setSuggestion("");
  }

  function editEvidence(value: string) {
    cancelGeneration();
    setDraft(value);
  }

  async function generateNote() {
    if (!decision || !run || generation || stale || writing) return;
    const controller = new AbortController();
    setGeneration(controller);
    setError("");
    setSuggestion("");
    try {
      const prompt = auditPrompt(task, decision, evidence, i18n.resolvedLanguage ?? i18n.language);
      const result = await completeAcp(prompt, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const text = result.text.trim();
      if (!text || result.stop_reason !== "end_turn") {
        setError(t("auditIncomplete"));
      } else if (notes[decision].trim()) {
        setSuggestion(text);
      } else {
        setNotes(previous => ({ ...previous, [decision]: text }));
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(t("auditGenerationFailed", { reason: cause instanceof Error ? cause.message : String(cause) }));
      }
    } finally {
      setGeneration(null);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writing || stale || generation || !decision) return;
    const note = notes[decision].trim();
    if (editable && !snapshot.trim()) return setError(t("emptyEvidence"));
    if (!note) return setError(t("reviewRequired", { field: noteLabel }));
    setError("");
    try {
      const path = "/tasks/" + task.id;
      const version = task.version;
      if (!run) return setError(t("stale"));
      await write("POST", path + "/runs/" + run.id + "/review", {
        version, decision, note, evidence: returning ? null : snapshot,
        ...(autoReturn ? { redispatch: true } : {}),
      });
      navigate("tasks", task.id);
      dismiss();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !writing) dismiss(); }}>
    <DialogContent className="work-review" showCloseButton={!writing}>
      <form className="review-layout" onSubmit={submit} onChange={() => setError("")}>
        <DialogHeader className="review-title">
          <DialogTitle><ClipboardCheck size={17} />{title}</DialogTitle>
        </DialogHeader>
        <ReviewDocument workspaceId={task.input.workspace_id} label={t(!editable ? "runOutput" : "evidence")}
          text={evidence}
          edit={editable ? editEvidence : undefined} writing={writing} />
        <div className="work-form review-fields">
          <div className="review-context">
            <p>{task.title}</p>
            {run && <div className="review-run">
              <Bot size={14} />
              <span>{harnessName(data, run.harness_id ?? task.input.harness_id)}{run.model && " · " + run.model}</span>
              <span>{t("attempt", { n: run.attempt })}</span>
              {run.finished_at && <time>{date(run.finished_at)}</time>}
            </div>}
          </div>
          <fieldset className="audit-decision" disabled={writing}>
            <legend>{t("auditDecision")}</legend>
            {(["accept", "return"] as const).map(value => <label key={value}>
              <input type="radio" name="decision" value={value} required checked={decision === value}
                onChange={() => { cancelGeneration(); setDecision(value); }} />
              {t(value)}
            </label>)}
          </fieldset>
          {returning && (sessionId && available !== false
            ? <label className="work-check">
                <input type="checkbox" name="redispatch" checked={redispatch} disabled={writing}
                  onChange={event => setRedispatch(event.target.checked)} />
                {t("redispatch")}
              </label>
            : <p className="work-note">{t("manualReturn")}</p>)}
          {decision && <div className="grid min-w-0 gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <label htmlFor={noteId}>{noteLabel}</label>
              <Button type="button" size="xs" variant="ghost" className="text-primary"
                disabled={!generation && (writing || stale || !run || (editable && !evidence.trim()))}
                onClick={() => generation ? cancelGeneration() : void generateNote()}>
                {generation ? <LoaderCircle className="motion-safe:animate-spin" /> : <Sparkles />}
                {t(generation ? "cancelAuditGeneration" : "generateAudit")}
              </Button>
            </div>
            <Textarea id={noteId} name="note" required disabled={writing} value={notes[decision]}
              onChange={event => {
                cancelGeneration();
                setNotes({ ...notes, [decision]: event.target.value });
              }}
              placeholder={t(returning ? "feedbackHint" : "reviewNoteHint")} />
            {suggestion && !stale && <div className="grid gap-2 rounded-md border bg-muted/40 p-2">
              <p className="max-h-40 overflow-auto whitespace-pre-wrap text-[13px] leading-relaxed" role="status">{suggestion}</p>
              <div className="flex flex-wrap justify-end gap-1">
                <Button type="button" size="xs" variant="ghost" disabled={writing}
                  onClick={() => setSuggestion("")}>{t("keepAuditNote")}</Button>
                <Button type="button" size="xs" variant="outline" disabled={writing}
                  onClick={() => { setNotes({ ...notes, [decision]: suggestion }); setSuggestion(""); }}>
                  {t("useAuditNote")}
                </Button>
              </div>
            </div>}
          </div>}
          {decision === "accept" && snapshot !== original && <Button className="justify-self-start" size="xs" variant="outline"
            disabled={writing} onClick={() => { editEvidence(original); setError(""); }}><RotateCcw />{t("restoreEvidence")}</Button>}
        </div>
        <div className="review-footer">
          {(stale || error) && <p role="alert" className="text-destructive">{stale ? t("stale") : error}</p>}
          <div>
            <Button variant="outline" disabled={writing} onClick={dismiss}>{t("back")}</Button>
            <Button type="submit" disabled={writing || stale || !!generation || !decision}>
              {returning ? <Undo2 /> : <Check />}{t(writing ? "saving" : autoReturn ? "returnAndRun" : "submitAudit")}
            </Button>
          </div>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

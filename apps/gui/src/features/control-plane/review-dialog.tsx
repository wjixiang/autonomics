import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Bot, Check, CircleCheck, ClipboardCheck, Eye, FileText, Pencil, RotateCcw, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import type { DialogContext } from "./action-dialog";
import { useSessionAvailable } from "./run-record";
import { date, harnessName, type Criterion, type Task } from "./model";
import { CopyReportButton, ReportBody } from "./work-report";
import "./review-dialog.css";

type Props = DialogContext & {
  task: Task;
  kind: "audit" | "verify";
  criterion?: Criterion;
};

function ReviewDocument({ label, text, edit, writing, sourceId }: {
  label: string; text: string; sourceId: string; edit?: (value: string) => void; writing: boolean;
}) {
  const { t } = useTranslation("work");
  // Selecting a linked run must not change the manual draft or its editing mode.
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
      : <div key={sourceId} className="review-preview" tabIndex={0} role="region" aria-label={t("showReport")}>
          {text.trim() ? <ReportBody text={text} source={source} />
            : <p className="work-note p-4">{t(edit ? "emptyEvidence" : "noRunOutput")}</p>}
        </div>}
  </section>;
}

export function ReviewDialog({ task, kind, criterion, data, dismiss, navigate, write, writing }: Props) {
  const { t } = useTranslation("work");
  const run = task.current;
  const original = kind === "verify" ? "" : run?.result?.assistant_text ?? "";
  const [draft, setDraft] = useState(original);
  const [sourceId, setSourceId] = useState("");
  const [error, setError] = useState("");
  const sources = kind === "verify" ? data.tasks.filter(node =>
    (node.id === task.id || node.parent_id === task.id) &&
    node.current?.review?.decision === "accept" && node.current.review.evidence) : [];
  const source = sources.find(node => node.current?.id === sourceId);
  const stale = data.tasks.find(node => node.id === task.id)?.version !== task.version || (!!sourceId && !source);
  const [decision, setDecision] = useState<"accept" | "return">();
  const [notes, setNotes] = useState({ accept: "", return: "", verify: "" });
  const returning = decision === "return";
  const sessionId = run?.binding?.session_id;
  const available = useSessionAvailable(sessionId);
  const [redispatch, setRedispatch] = useState(true);
  const autoReturn = returning && !!sessionId && available !== false && redispatch;
  const editable = kind === "verify" ? !sourceId : decision === "accept";
  const noteKey = kind === "verify" ? "verify" : decision;
  const noteLabel = t(returning ? "feedback" : kind === "audit" ? "auditNote" : "note");
  // Textareas normalize newlines. Keep the exact original bytes if the reviewer
  // made no effective edits, including when switching between preview and source.
  const snapshot = draft === original.replace(/\r\n?/g, "\n") ? original : draft;
  const title = t(kind);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writing || stale || !noteKey) return;
    const note = notes[noteKey].trim();
    if (editable && !snapshot.trim()) return setError(t("emptyEvidence"));
    if (!note) return setError(t("reviewRequired", { field: noteLabel }));
    setError("");
    try {
      const path = "/tasks/" + task.id;
      const version = task.version;
      if (kind === "verify") {
        const proof = source ? { kind: "accept", task_id: source.id, run_id: sourceId }
          : { kind: "verify", evidence: snapshot };
        await write("POST", path + "/actions", { version, action: { ...proof, criterion_id: criterion?.id, note } });
      } else {
        if (!run) return setError(t("stale"));
        await write("POST", path + "/runs/" + run.id + "/review", {
          version, decision, note, evidence: returning ? null : snapshot,
          ...(autoReturn ? { redispatch: true } : {}),
        });
      }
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
          <DialogTitle>{kind === "audit" ? <ClipboardCheck size={17} /> : <CircleCheck size={17} />}{title}</DialogTitle>
        </DialogHeader>
        <ReviewDocument sourceId={sourceId} label={t(kind === "audit" && !editable ? "runOutput" : "evidence")}
          text={kind === "audit" && !editable ? original : sourceId ? source?.current?.review?.evidence ?? "" : snapshot}
          edit={editable ? setDraft : undefined} writing={writing} />
        <div className="work-form review-fields">
          <div className="review-context">
            <p>{criterion?.description ?? task.title}</p>
            {!criterion && run && <div className="review-run">
              <Bot size={14} />
              <span>{harnessName(data, run.harness_id ?? task.input.harness_id)}{run.model && " · " + run.model}</span>
              <span>{t("attempt", { n: run.attempt })}</span>
              {run.finished_at && <time>{date(run.finished_at)}</time>}
            </div>}
          </div>
          {criterion && <label>{t("source")}
            <select value={sourceId} onChange={event => setSourceId(event.target.value)} disabled={writing}>
              <option value="">{t("manual")}</option>
              {sources.map(node => <option key={node.id} value={node.current?.id}>{node.title} · #{node.current?.attempt}</option>)}
            </select>
          </label>}
          {kind === "audit" && <fieldset className="audit-decision" disabled={writing}>
            <legend>{t("auditDecision")}</legend>
            {(["accept", "return"] as const).map(value => <label key={value}>
              <input type="radio" name="decision" value={value} required checked={decision === value}
                onChange={() => setDecision(value)} />
              {t(value)}
            </label>)}
          </fieldset>}
          {returning && (sessionId && available !== false
            ? <label className="work-check">
                <input type="checkbox" name="redispatch" checked={redispatch} disabled={writing}
                  onChange={event => setRedispatch(event.target.checked)} />
                {t("redispatch")}
              </label>
            : <p className="work-note">{t("manualReturn")}</p>)}
          {noteKey && <label>{noteLabel}
            <Textarea name="note" required disabled={writing} value={notes[noteKey]}
              onChange={event => setNotes({ ...notes, [noteKey]: event.target.value })}
              placeholder={t(returning ? "feedbackHint" : "reviewNoteHint")} />
          </label>}
          {decision === "accept" && snapshot !== original && <Button className="justify-self-start" size="xs" variant="outline"
            disabled={writing} onClick={() => { setDraft(original); setError(""); }}><RotateCcw />{t("restoreEvidence")}</Button>}
        </div>
        <div className="review-footer">
          {(stale || error) && <p role="alert" className="text-destructive">{stale ? t("stale") : error}</p>}
          <div>
            <Button variant="outline" disabled={writing} onClick={dismiss}>{t("back")}</Button>
            <Button type="submit" disabled={writing || stale || !noteKey}>
              {returning ? <Undo2 /> : <Check />}{t(writing ? "saving" : autoReturn ? "returnAndRun" : kind === "audit" ? "submitAudit" : "verify")}
            </Button>
          </div>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

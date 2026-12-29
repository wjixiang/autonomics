import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Bot, Check, ClipboardCheck, Eye, FileText, LoaderCircle, Pencil, RotateCcw, Sparkles, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { completeAcp } from "@/features/acp";
import { fetchTurn } from "./task-turn";
import { auditPrompt } from "./audit-prompt";
import type { DialogContext } from "./action-dialog";
import { useSessionAvailable } from "./run-record";
import { date, harnessName, type Task } from "./model";
import { CopyReportButton, ReportBody } from "./work-report";
import "./review-dialog.css";

type Props = DialogContext & {
  task: Task;
};

function ReviewDocument({ workspaceId, label, text, edit, writing, children }: {
  children?: ReactNode;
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
    {children}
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
  const turns = run?.turns ?? [];
  const latest = turns.filter(turn => turn.status === "succeeded").at(-1);
  // An empty successful turn can still be reviewed with hand-written evidence.
  const candidate = run?.candidate_turn_id ?? latest?.turn_id;
  const candidateIndex = turns.findIndex(turn => turn.turn_id === candidate);
  const [sources, setSources] = useState<string[]>(() => candidate ? [candidate] : []);
  const [replies, setReplies] = useState<Record<string, string>>(() => candidate
    ? { [candidate]: run?.result?.assistant_text ?? "" } : {});
  const [sourceError, setSourceError] = useState("");
  const loading = sources.some(id => replies[id] === undefined);
  const unavailable = loading || (!!turns.length && !sources.length);
  const original = turns.length ? sources.map(id => {
    const heading = sources.length < 2 ? "" : "## " + t("turnNumber", { n: turns.findIndex(turn => turn.turn_id === id) + 1 }) + "\n\n";
    return replies[id]?.trim() ? heading + replies[id] : "";
  }).filter(Boolean).join("\n\n") : run?.result?.assistant_text ?? "";
  const [edited, setEdited] = useState<string>();
  const draft = edited ?? original;
  const drafts = useRef(new Map<string, { edited?: string; notes: { accept: string; return: string } }>());
  useEffect(() => {
    if (!run || !loading) return;
    const controller = new AbortController();
    const missing = sources.filter(id => replies[id] === undefined);
    void Promise.all(missing.map(async id => {
      const detail = await fetchTurn(task.id, run.id, id, controller.signal);
      return [id, detail.result?.assistant_text ?? ""] as const;
    })).then(entries => {
      if (!controller.signal.aborted) setReplies(prev => ({ ...prev, ...Object.fromEntries(entries) }));
    }).catch(reason => {
      if (!controller.signal.aborted) setSourceError(String(reason));
    });
    return () => controller.abort();
  }, [task.id, run, sources, replies, loading]);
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
    setEdited(value);
  }

  function toggleTurn(id: string) {
    const selected = new Set(sources);
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    chooseTurns(turns.map(turn => turn.turn_id).filter(key => selected.has(key)));
  }

  function chooseTurns(next: string[]) {
    cancelGeneration();
    setSourceError("");
    setError("");
    drafts.current.set(sources.join(), { edited, notes });
    const saved = drafts.current.get(next.join());
    setSources(next);
    setEdited(saved?.edited);
    setNotes(saved?.notes ?? { accept: "", return: "" });
  }

  async function generateNote() {
    if (unavailable || !decision || !run || generation || stale || writing) return;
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
    if (unavailable || writing || stale || generation || !decision) return;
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
        ...(turns.length ? { source_turn_ids: sources, through_turn_id: run.binding?.turn_id } : {}),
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
          text={unavailable ? "" : evidence}
          edit={editable ? editEvidence : undefined} writing={writing || unavailable}>
          {turns.length > 1 && <fieldset className="review-turns" disabled={writing || stale}>
            <legend>{t("turnChoose")}</legend>
            {turns.map((turn, i) => <label key={turn.turn_id} title={turn.prompt_preview}>
              <input type="checkbox" disabled={turn.status !== "succeeded"} checked={sources.includes(turn.turn_id)}
                onChange={() => toggleTurn(turn.turn_id)} />
              <span>{t("turnNumber", { n: i + 1 })}</span>
              <span className="truncate">{turn.prompt_preview || task.title}</span>
              {turn.turn_id === run?.candidate_turn_id ? <span className="text-primary">{t("turnCandidate")}</span>
                : turn.status !== "succeeded" && <span>{t("status." + turn.status)}</span>}
            </label>)}
            {sourceError ? <p role="alert" className="text-destructive">{sourceError}</p>
              : loading ? <p role="status">{t("turnLoading")}</p>
              : run && turns.at(-1)?.turn_id !== candidate && sources.length === 1 && sources[0] === candidate &&
                <div className="flex flex-wrap items-center gap-1 pt-1">
                  {t("turnLater", { n: candidateIndex + 1, count: turns.length - candidateIndex - 1 })}
                  {latest && latest.turn_id !== candidate && <Button size="xs" variant="ghost" className="text-primary" type="button"
                    onClick={() => chooseTurns([latest.turn_id])}>{t("turnUseLatest")}</Button>}
                </div>}
            {(edited !== undefined || notes.accept || notes.return) && <p>{t("turnChanged")}</p>}
          </fieldset>}
        </ReviewDocument>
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
                disabled={!generation && (unavailable || writing || stale || !run || (editable && !evidence.trim()))}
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
            <Button type="submit" disabled={unavailable || writing || stale || !!generation || !decision}>
              {returning ? <Undo2 /> : <Check />}{t(writing ? "saving" : autoReturn ? "returnAndRun" : "submitAudit")}
            </Button>
          </div>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

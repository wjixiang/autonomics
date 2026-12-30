import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Bot, Check, ClipboardCheck, Eye, FileDiff, FileText, LoaderCircle, Pencil, RotateCcw, Sparkles, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { completeAcp } from "@/features/acp";
import { fetchTurn } from "./task-turn";
import { auditPrompt } from "./audit-prompt";
import type { DialogContext } from "./action-dialog";
import { RunFiles } from "./run-files";
import { useSessionAvailable } from "./run-record";
import { date, harnessName, type Run, type Task } from "./model";
import { CopyReportButton, ReportBody } from "./work-report";
import "./review-dialog.css";

type Props = DialogContext & {
  task: Task;
  initialDecision?: "accept" | "return";
  initialTurnId?: string;
};

type TurnResults = Record<string, Run["result"]>;

function ReviewChanges({ task, sources, results }: {
  task: Task; sources: string[]; results: TurnResults;
}) {
  const { t } = useTranslation("work");
  const run = task.current;
  if (!run) return null;
  const turns = run.turns ?? [];
  const shared = {
    taskId: task.id, workspaceId: task.input.workspace_id, runId: run.id,
    sessionId: run.binding?.session_id, expandFirstFile: true,
  };
  if (!turns.length) {
    const paths = run.result?.touched_paths ?? [];
    if (!run.result?.diff_turn_id && !paths.length) return <p className="work-note">{t("noDiff")}</p>;
    return <RunFiles {...shared} turnId={run.result?.diff_turn_id ?? run.binding?.turn_id} paths={paths} />;
  }
  if (!sources.length) return <p className="work-note">{t("turnChoose")}</p>;
  // The session binding follows the latest turn, which may not be a review source.
  return turns.map((turn, index) => {
    if (!sources.includes(turn.turn_id)) return null;
    const result = results[turn.turn_id];
    if (result === undefined) return null;
    const paths = result?.touched_paths ?? [];
    return <section className="work-run" key={turn.turn_id}>
      {turns.length > 1 && <h4 className="flex min-w-0 items-center gap-2 text-[13px] font-medium">
        <span className="shrink-0">{t("turnNumber", { n: index + 1 })}</span>
        <span className="truncate font-normal text-muted-foreground" title={turn.prompt_preview}>{turn.prompt_preview}</span>
      </h4>}
      {turn.files || paths.length || result?.diff_turn_id
        ? <RunFiles {...shared} turnId={turn.turn_id} paths={paths} />
        : <p className="work-note">{t("noDiff")}</p>}
    </section>;
  });
}

function ReviewDocument({ workspaceId, label, text, edit, writing, changes, children }: {
  children?: ReactNode;
  changes: ReactNode;
  workspaceId: string;
  label: string; text: string; edit?: (value: string) => void; writing: boolean;
}) {
  const { t } = useTranslation("work");
  const [editing, setEditing] = useState<boolean>();
  const [raw, setRaw] = useState(false);
  // Mount diffs on first use, then preserve expanded files and both scroll positions.
  const [tab, setTab] = useState<"report" | "changes">();
  const source = edit ? editing ?? !text.trim() : raw;
  const sourceAction = t(source ? "showReport" : edit ? "editSource" : "showSource");
  return <Tabs className="review-document" value={tab ?? "report"}
    onValueChange={value => setTab(value === "changes" ? "changes" : "report")}>
    <div className="review-toolbar">
      <TabsList variant="line" aria-label={t("audit")}>
        <TabsTrigger value="report"><FileText />{label}</TabsTrigger>
        <TabsTrigger value="changes"><FileDiff />{t("fileChanges")}</TabsTrigger>
      </TabsList>
      {tab !== "changes" && <>
        <Button size="xs" variant="ghost" aria-label={sourceAction} title={sourceAction}
          onClick={() => edit ? setEditing(!source) : setRaw(!raw)}>
          {source ? <Eye /> : edit ? <Pencil /> : <FileText />}
          <span>{sourceAction}</span>
        </Button>
        <CopyReportButton text={text} />
      </>}
    </div>
    {children}
    <TabsContent value="report" keepMounted className="review-preview data-[hidden]:hidden">
      {source && edit
        ? <Textarea className="review-editor" name="evidence" aria-label={label} value={text}
          placeholder={t("writeEvidence")} spellCheck={false} disabled={writing} onChange={e => {
            setEditing(true);
            edit(e.target.value);
          }} />
        : text.trim() ? <ReportBody workspaceId={workspaceId} text={text} source={source} />
          : <p className="work-note p-4">{t(edit ? "emptyEvidence" : "noRunOutput")}</p>}
    </TabsContent>
    <TabsContent value="changes" keepMounted={tab !== undefined} className="review-changes data-[hidden]:hidden">
      {changes}
    </TabsContent>
  </Tabs>;
}

export function ReviewDialog({ task, data, dismiss, navigate, write, writing, invalidated, initialDecision, initialTurnId }: Props) {
  const { t, i18n } = useTranslation("work");
  const run = task.current;
  const turns = run?.turns ?? [];
  const latest = turns.filter(turn => turn.status === "succeeded").at(-1);
  // An empty successful turn can still be reviewed with hand-written evidence.
  const candidate = run?.candidate_turn_id ?? latest?.turn_id;
  const candidateIndex = turns.findIndex(turn => turn.turn_id === candidate);
  // The stored result belongs only to the candidate. Fetch any other selected turn independently.
  const initialSource = initialTurnId ?? candidate;
  const [sources, setSources] = useState<string[]>(() => initialSource ? [initialSource] : []);
  const [results, setResults] = useState<TurnResults>(() => candidate ? { [candidate]: run?.result ?? null } : {});
  const [sourceError, setSourceError] = useState("");
  const loading = sources.some(id => results[id] === undefined);
  const unavailable = loading || (!!turns.length && !sources.length);
  const original = turns.length ? sources.map(id => {
    const heading = sources.length < 2 ? "" : "## " + t("turnNumber", { n: turns.findIndex(turn => turn.turn_id === id) + 1 }) + "\n\n";
    const reply = results[id]?.assistant_text;
    return reply?.trim() ? heading + reply : "";
  }).filter(Boolean).join("\n\n") : run?.result?.assistant_text ?? "";
  const [edited, setEdited] = useState<string>();
  const draft = edited ?? original;
  const drafts = useRef(new Map<string, { edited?: string; notes: { accept: string; return: string } }>());
  useEffect(() => {
    if (!run || !loading) return;
    const controller = new AbortController();
    const missing = sources.filter(id => results[id] === undefined);
    void Promise.all(missing.map(async id => {
      const detail = await fetchTurn(task.id, run.id, id, controller.signal);
      return [id, detail.result ?? null] as const;
    })).then(entries => {
      if (!controller.signal.aborted) setResults(prev => ({ ...prev, ...Object.fromEntries(entries) }));
    }).catch(reason => {
      if (!controller.signal.aborted) setSourceError(String(reason));
    });
    return () => controller.abort();
  }, [task.id, run, sources, results, loading]);
  const [error, setError] = useState("");
  const current = data.tasks.find(node => node.id === task.id);
  const stale = invalidated || current?.version !== task.version || current.current?.id !== run?.id
    || current.current?.binding?.turn_id !== run?.binding?.turn_id;
  const [decision, setDecision] = useState(initialDecision);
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
          changes={<ReviewChanges task={task} sources={sources} results={results} />}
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
              <label htmlFor={noteId} className="grid-flow-col items-baseline">
                {noteLabel}<span className="text-xs text-muted-foreground">{t("optional")}</span>
              </label>
              <Button type="button" size="xs" variant="ghost" className="text-primary"
                disabled={!generation && (unavailable || writing || stale || !run || (editable && !evidence.trim()))}
                onClick={() => generation ? cancelGeneration() : void generateNote()}>
                {generation ? <LoaderCircle className="motion-safe:animate-spin" /> : <Sparkles />}
                {t(generation ? "cancelAuditGeneration" : "generateAudit")}
              </Button>
            </div>
            <Textarea id={noteId} name="note" disabled={writing} value={notes[decision]}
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

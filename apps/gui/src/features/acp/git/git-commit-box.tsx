// The commit message box and the commit action button, ported from VS Code's
// `ActionButton` and its `scm/inputBox`:
//
//   Commit Changes (enabled) -> Publish Branch -> Sync Changes -> Commit (disabled)
//
// meaning the button commits when there is something to commit, otherwise it
// offers to publish a branch without an upstream or to sync one that is
// behind, and only shows a disabled Commit when there is nothing to do. The
// arrow lists the other ways to commit. A merge, rebase or cherry-pick that
// stopped half way turns the button into "Continue" and adds an abort.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, CloudUpload, LoaderCircle, RefreshCw, Sparkles, Square } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import {
  changeAcpGitFiles,
  commitAcpGit,
  continueAbortAcpGit,
  publishAcpGit,
  syncAcpGit,
  undoAcpGitCommit,
} from "./git-api";
import { draftCommitMessage } from "./git-commit-message";
import { GitConfirmDialog, gitErrorText } from "./git-dialogs";
import type { GitRepository } from "./use-git-repository";

/** `all` takes the whole working tree, `staged` only the index. */
type CommitKind = "all" | "staged" | "signed-off";
type CommitAfter = "none" | "push" | "sync" | "pull_rebase_push";

const draftKey = (workspaceId: string) => `autonomics.acp.gitMessage.${workspaceId}`;

function loadDraft(workspaceId: string): string {
  try {
    return window.localStorage.getItem(draftKey(workspaceId)) ?? "";
  } catch {
    return "";
  }
}

export function AcpGitCommitBox(props: {
  workspaceId: string;
  repo: GitRepository;
  /** Whether the index or the working tree holds anything to commit. */
  hasChanges: boolean;
  /** Whether anything is staged; nothing staged asks before staging all. */
  hasStaged: boolean;
}) {
  const { workspaceId, repo } = props;
  const { t } = repo;
  const [message, setMessage] = useState(() => loadDraft(workspaceId));
  const [askStageAll, setAskStageAll] = useState<{ kind: CommitKind; after: CommitAfter } | null>(
    null,
  );
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const { i18n } = useTranslation("acp");
  const [generation, setGeneration] = useState<AbortController | null>(null);
  const [suggestion, setSuggestion] = useState("");

  // Repository refreshes can replace the status object even when nothing changed.
  const snapshot = generation ? JSON.stringify(repo.status) : "";
  useEffect(() => () => generation?.abort(), [generation, repo.busy, snapshot]);

  // The draft survives leaving the tab, like VS Code's commit input.
  useEffect(() => {
    try {
      window.localStorage.setItem(draftKey(workspaceId), message);
    } catch {
      // A draft that cannot be kept is still in the box.
    }
  }, [workspaceId, message]);

  const info = repo.info ?? null;
  const progress = repo.status?.progress ?? null;
  const branch = info?.branch ?? null;
  const hasUpstream = Boolean(repo.status?.upstream);
  const behind = info?.behind ?? 0;
  const disabled = repo.busy !== null || !!generation;
  const canGenerate = props.hasChanges && !progress && !repo.busy &&
    !repo.status?.files.some(file => file.status === "conflicted");
  const generateLabel = t(generation ? "workspace.git.cancelGenerate" : "workspace.git.generateMessage");

  const generate = async (scope: "all" | "staged") => {
    if (!canGenerate || generation || !repo.status) return;
    const controller = new AbortController();
    setGeneration(controller);
    try {
      const draft = await draftCommitMessage(workspaceId, repo.status, scope,
        i18n.resolvedLanguage ?? i18n.language, controller.signal);
      if (controller.signal.aborted) return;
      if (!draft) {
        toast.error(t("workspace.git.incompleteMessage"));
      } else if (message.trim()) {
        setSuggestion(draft);
      } else {
        setMessage(draft);
        inputRef.current?.focus();
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        toast.error(t("workspace.git.generateFailed"), { description: gitErrorText(cause) });
      }
    } finally {
      setGeneration(null);
    }
  };

  const commitNow = async (kind: CommitKind, after: CommitAfter) => {
    if (!message.trim()) {
      toast.error(t("workspace.git.commitNeedsMessage"));
      inputRef.current?.focus();
      return;
    }
    const done = await repo.run(t("workspace.git.committing"), async () => {
      // "Commit" takes the whole working tree; "Commit Staged" only the index.
      if (kind !== "staged") await changeAcpGitFiles(workspaceId, "stage", []);
      const { hash } = await commitAcpGit(workspaceId, {
        message,
        signoff: kind === "signed-off",
        after,
      });
      setMessage("");
      toast.success(t("workspace.git.committed", { hash }));
    });
    if (done) inputRef.current?.focus();
  };

  const commitOrAsk = async (kind: CommitKind, after: CommitAfter) => {
    // Smart commit: nothing is staged, so ask before staging everything.
    if (kind !== "staged" && !props.hasStaged) {
      setAskStageAll({ kind, after });
      return;
    }
    return commitNow(kind, after);
  };

  const action = {
    label: "",
    icon: RefreshCw,
    enabled: !disabled,
    run: () => {},
  };
  if (progress) {
    action.label =
      progress === "merge"
        ? t("workspace.git.continueMerge")
        : progress === "rebase"
          ? t("workspace.git.continueRebase")
          : t("workspace.git.continueCherryPick");
    action.run = () => void repo.run(action.label, () => continueAbortAcpGit(workspaceId, "continue"));
  } else if (props.hasChanges) {
    action.label = t("workspace.git.commit");
    action.run = () => void commitOrAsk("all", "none");
  } else if (info && !hasUpstream && (repo.refs?.remotes.length ?? 0) > 0) {
    action.label = t("workspace.git.publishBranch");
    action.icon = CloudUpload;
    action.run = () => void repo.run(action.label, () => publishAcpGit(workspaceId));
  } else if (info && behind > 0) {
    action.label = t("workspace.git.syncChanges", { behind });
    action.run = () => void repo.run(action.label, () => syncAcpGit(workspaceId));
  } else {
    // Nothing to commit, nothing to publish or sync.
    action.label = t("workspace.git.commit");
    action.enabled = false;
  }

  const placeholder = branch
    ? t("workspace.git.commitPlaceholder", { branch })
    : t("workspace.git.commitPlaceholderDetached");
  const progressLabel =
    progress === "merge"
      ? t("workspace.git.mergeInProgress")
      : progress === "rebase"
        ? t("workspace.git.rebaseInProgress")
        : progress
          ? t("workspace.git.cherryPickInProgress")
          : "";

  return (
    <div data-testid="acp-git-commit-box" className="shrink-0 space-y-1.5 px-2 pt-2">
      {progress ? (
        <div
          data-testid="acp-git-progress"
          data-progress={progress}
          className="flex items-center gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1"
        >
          <span className="min-w-0 flex-1 text-xs text-foreground">{progressLabel}</span>
          {progress !== "merge" ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={disabled}
              className="text-muted-foreground"
              onClick={() =>
                void repo.run(t("workspace.git.skipCommit"), () =>
                  continueAbortAcpGit(workspaceId, "skip"),
                )
              }
            >
              {t("workspace.git.skipCommit")}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            data-testid="acp-git-abort"
            className="text-muted-foreground"
            onClick={() =>
              void repo.run(t("workspace.git.abort"), () =>
                continueAbortAcpGit(workspaceId, "abort"),
              )
            }
          >
            {t("workspace.git.abort")}
          </Button>
        </div>
      ) : null}
      <div className="relative">
        <Textarea
          ref={inputRef}
          data-testid="acp-git-commit-input"
          value={message}
          rows={3}
          placeholder={placeholder}
          aria-label={t("workspace.git.commitMessage")}
          disabled={progress !== null}
          className="pr-9 min-h-[52px] max-h-44 resize-none text-xs"
          onChange={(event) => {
            generation?.abort();
            setMessage(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
            event.preventDefault();
            if (action.enabled) action.run();
          }}
        />
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          data-testid="acp-git-generate"
          title={generateLabel}
          aria-label={generateLabel}
          disabled={!generation && !canGenerate}
          className="group/generate absolute right-1.5 top-1.5 text-muted-foreground hover:text-primary"
          onClick={() => generation ? generation.abort() : void generate("all")}
        >
          {generation ? (
            <>
              <LoaderCircle className="size-3.5 motion-safe:animate-spin group-hover/generate:hidden" />
              <Square className="hidden size-3 fill-current group-hover/generate:block" />
            </>
          ) : <Sparkles className="size-3.5" />}
        </Button>
      </div>
      <div className="flex items-stretch gap-px">
        <Button
          type="button"
          size="xs"
          data-testid="acp-git-commit"
          disabled={!action.enabled}
          onClick={action.run}
          className="h-7 min-w-0 flex-1 rounded-r-none text-xs"
        >
          {repo.busy !== null ? (
            <span
              data-testid="acp-git-busy"
              className="inline-block size-2 animate-pulse rounded-full bg-primary-foreground/60"
            />
          ) : (
            <action.icon className="size-3" aria-hidden />
          )}
          <span className="truncate">{action.label}</span>
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
            <Button
              type="button"
              size="xs"
              disabled={disabled || progress !== null}
              aria-label={t("workspace.git.moreCommitActions")}
              title={t("workspace.git.moreCommitActions")}
              data-testid="acp-git-commit-menu"
              className="h-7 rounded-l-none px-1.5"
            >
              <ChevronDown className="size-3" />
            </Button>
                      }
          />
          <DropdownMenuContent align="end" className="min-w-52" data-testid="acp-git-commit-options">
            <DropdownMenuItem disabled={disabled || !canGenerate || !props.hasStaged}
              data-testid="acp-git-generate-staged" onClick={() => void generate("staged")}>
              <Sparkles className="size-3.5" />
              {t("workspace.git.generateStaged")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={disabled} onClick={() => void commitOrAsk("all", "none")}>
              {t("workspace.git.commit")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={disabled} onClick={() => void commitNow("staged", "none")}>
              {t("workspace.git.commitStaged")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={disabled} onClick={() => void commitOrAsk("all", "push")}>
              {t("workspace.git.commitAndPush")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={disabled} onClick={() => void commitOrAsk("all", "sync")}>
              {t("workspace.git.commitAndSync")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={disabled} onClick={() => void commitNow("staged", "push")}>
              {t("workspace.git.commitStagedAndPush")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={disabled} onClick={() => void commitNow("staged", "sync")}>
              {t("workspace.git.commitStagedAndSync")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={disabled}
              onClick={() => void commitOrAsk("signed-off", "push")}
            >
              {t("workspace.git.commitSignedOffPush")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={disabled}
              onClick={() => void commitOrAsk("signed-off", "sync")}
            >
              {t("workspace.git.commitSignedOffSync")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={disabled}
              data-testid="acp-git-undo-commit"
              onClick={() =>
                void repo.run(t("workspace.git.undoLastCommit"), () =>
                  undoAcpGitCommit(workspaceId),
                )
              }
            >
              {t("workspace.git.undoLastCommit")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <GitConfirmDialog
        open={!!suggestion}
        onOpenChange={open => { if (!open) setSuggestion(""); }}
        title={t("workspace.git.replaceMessage")}
        description={<span className="block max-h-64 overflow-auto whitespace-pre-wrap break-words">{suggestion}</span>}
        actionLabel={t("workspace.git.useMessage")}
        tone="default"
        onConfirm={async () => { setMessage(suggestion); }}
      />
      <GitConfirmDialog
        open={askStageAll !== null}
        onOpenChange={(open) => {
          if (!open) setAskStageAll(null);
        }}
        title={t("workspace.git.noStagedTitle")}
        description={t("workspace.git.noStagedHint")}
        actionLabel={t("workspace.git.stageAllAndCommit")}
        tone="default"
        onConfirm={() => commitNow(askStageAll?.kind ?? "all", askStageAll?.after ?? "none")}
      />
    </div>
  );
}

import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  LayoutList,
  LoaderCircle,
  MessageCircleQuestion,
  PencilLine,
  Rows3,
  Send,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { respondAcpPermission } from "./acp-api";
import type { PendingPermission, PermissionDecision, QuestionField, QuestionValue } from "./acp-types";

type QuestionGroup = {
  primary: QuestionField;
  other?: QuestionField;
  note?: QuestionField;
  headerTag?: string;
};

const GENERIC_COUNT_TITLE_RE = /^the agent has (\d+) questions?\.?$/i;
const FREE_FORM_PREFIX_RE = /^optional free-form answer to:\s*/i;
const LEADING_RECOMMENDED_RE =
  /^\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|[（(]\s*推荐\s*[）)]|【\s*推荐\s*】)\s*[:：\-–—]?\s*/i;
const TRAILING_RECOMMENDED_RE =
  /\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|[（(]\s*推荐\s*[）)]|【\s*推荐\s*】)\s*$/i;

function isCompanionOtherField(primary: QuestionField, candidate: QuestionField): boolean {
  if (candidate.key === `${primary.key}_other`) return true;
  const label = candidate.label.trim().toLowerCase();
  const isOtherLabel = label === "other" || label === "custom" || label === "其他";
  if (!isOtherLabel) return false;
  if (candidate.key.toLowerCase().includes("other")) return true;
  const description = candidate.description?.trim() ?? "";
  return FREE_FORM_PREFIX_RE.test(description) || (description.length > 0 && description.includes(primary.label));
}

function groupQuestionFields(fields: QuestionField[]): QuestionGroup[] {
  const groups: QuestionGroup[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const primary = fields[index];
    const next = fields[index + 1];
    if (
      !next || primary.choices.length === 0 || next.kind !== "string" ||
      next.choices.length > 0 || next.secret || next.required
    ) {
      groups.push({ primary });
      continue;
    }
    // A note can accompany a selected answer, unlike a single-select "Other".
    if (next.label.trim().toLowerCase() === "additional answer or note") {
      groups.push({ primary, note: next });
      index += 1;
      continue;
    }
    if (isCompanionOtherField(primary, next)) {
      const rawDesc = next.description?.trim() ?? "";
      const headerTag =
        rawDesc &&
        !FREE_FORM_PREFIX_RE.test(rawDesc) &&
        rawDesc !== primary.label.trim() &&
        rawDesc.length <= 28
          ? rawDesc
          : undefined;
      groups.push({ primary, other: next, headerTag });
      index += 1;
      continue;
    }
    groups.push({ primary });
  }
  return groups;
}

function parseChoiceLabel(label: string): { text: string; recommended: boolean } {
  const strippedLeading = label.replace(LEADING_RECOMMENDED_RE, "");
  if (strippedLeading !== label && strippedLeading.trim().length > 0) {
    return { text: strippedLeading.trim(), recommended: true };
  }
  const strippedTrailing = label.replace(TRAILING_RECOMMENDED_RE, "");
  if (strippedTrailing !== label && strippedTrailing.trim().length > 0) {
    return { text: strippedTrailing.trim(), recommended: true };
  }
  return { text: label, recommended: false };
}

function isFieldValueAnswered(value: QuestionValue | undefined): boolean {
  if (value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  return true;
}

function isGroupAnswered(group: QuestionGroup, answers: Record<string, QuestionValue>): boolean {
  const primaryValue = Object.hasOwn(answers, group.primary.key) ? answers[group.primary.key] : undefined;
  if (isFieldValueAnswered(primaryValue)) return true;
  const companion = group.other ?? group.note;
  return !!companion && Object.hasOwn(answers, companion.key) && isFieldValueAnswered(answers[companion.key]);
}

function isFieldValid(field: QuestionField, value: QuestionValue | undefined): boolean {
  if (value === undefined) return !field.required;
  if (Array.isArray(value)) {
    return value.length >= (field.min_items ?? 0) && value.length <= (field.max_items ?? Infinity);
  }
  if (typeof value === "string") {
    const length = Array.from(value).length;
    return length >= (field.min_length ?? 0) && length <= (field.max_length ?? Infinity);
  }
  if (typeof value === "number") {
    return (
      Number.isFinite(value) &&
      (field.kind !== "integer" || Number.isInteger(value)) &&
      value >= (field.minimum ?? -Infinity) &&
      value <= (field.maximum ?? Infinity)
    );
  }
  return true;
}

export function AcpQuestionCard({ request, onDecision }: {
  request: PendingPermission;
  onDecision?: (decision: PermissionDecision) => Promise<void>;
}) {
  const { t } = useTranslation("acp");
  const fields = useMemo(() => request.question?.fields ?? [], [request.question]);
  const groups = useMemo(() => groupQuestionFields(fields), [fields]);
  const choiceGroupCount = useMemo(
    () => groups.filter((group) => group.primary.choices.length > 0).length,
    [groups],
  );
  const canStep = groups.length >= 2 && choiceGroupCount >= 2;

  const [answers, setAnswers] = useState<Record<string, QuestionValue>>(() =>
    Object.fromEntries(fields.flatMap((field) => (field.default == null ? [] : [[field.key, field.default]]))),
  );
  const [otherSelectedKeys, setOtherSelectedKeys] = useState<Record<string, boolean>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [activeIndex, setActiveIndex] = useState(0);
  const [viewAll, setViewAll] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const otherInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const safeIndex = Math.min(activeIndex, Math.max(0, groups.length - 1));
  const stepped = canStep && !viewAll;

  const ready = fields.every((field) =>
    isFieldValid(field, Object.hasOwn(answers, field.key) ? answers[field.key] : undefined),
  );
  const answeredCount = groups.filter((group) => isGroupAnswered(group, answers)).length;
  const allAnswered = groups.length > 0 && answeredCount === groups.length;

  const cardTitle = useMemo(() => {
    const raw = request.title?.trim() ?? "";
    if (!raw) return t("question.label");
    const genericMatch = GENERIC_COUNT_TITLE_RE.exec(raw);
    if (genericMatch) {
      const count = Number(genericMatch[1]);
      return count === 1 ? t("question.singleTitle") : t("question.multiTitle", { count });
    }
    return raw;
  }, [request.title, t]);

  const update = (key: string, value: QuestionValue | undefined) => {
    setAnswers((current) => {
      if (value !== undefined) return { ...current, [key]: value };
      if (!Object.hasOwn(current, key)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const selectSingleChoice = (group: QuestionGroup, choiceValue: string) => {
    setAnswers((current) => {
      const next: Record<string, QuestionValue> = { ...current, [group.primary.key]: choiceValue };
      if (group.other) delete next[group.other.key];
      return next;
    });
    if (group.other) {
      setOtherSelectedKeys((current) => (current[group.primary.key] ? { ...current, [group.primary.key]: false } : current));
    }
  };

  const activateSingleOther = (group: QuestionGroup) => {
    if (!group.other) return;
    setAnswers((current) => {
      if (!Object.hasOwn(current, group.primary.key)) return current;
      const next = { ...current };
      delete next[group.primary.key];
      return next;
    });
    setOtherSelectedKeys((current) => (current[group.primary.key] ? current : { ...current, [group.primary.key]: true }));
    otherInputRefs.current[group.other.key]?.focus();
  };

  const respond = async (decision: PermissionDecision) => {
    setPending(true);
    setError(undefined);
    try {
      if (onDecision) await onDecision(decision);
      else await respondAcpPermission(request.session_id, request.request_id, decision);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setPending(false);
    }
  };

  const submit = () => void respond({ outcome: "answered", content: answers });

  const handleInputKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (pending) return;
    if (stepped && safeIndex < groups.length - 1) {
      setActiveIndex((current) => Math.min(groups.length - 1, current + 1));
      return;
    }
    if (ready) submit();
  };

  const renderGroup = (group: QuestionGroup, groupIndex: number) => {
    const { primary, other, note, headerTag } = group;
    const noteValue = note && Object.hasOwn(answers, note.key) ? answers[note.key] : undefined;
    const value = Object.hasOwn(answers, primary.key) ? answers[primary.key] : undefined;
    const otherValue = other && Object.hasOwn(answers, other.key) ? answers[other.key] : undefined;
    const otherText = typeof otherValue === "string" ? otherValue : "";
    const id = `acp-question-${request.request_id}-${groupIndex}`;
    const multiple = primary.kind === "array";
    const choiceField = primary.choices.length > 0;
    const duplicateTitle = groups.length === 1 && primary.label.trim() === cardTitle.trim();
    const otherSelected = !multiple && (Boolean(otherSelectedKeys[primary.key]) || otherText.trim().length > 0);
    const multiOtherFilled = multiple && otherText.trim().length > 0;

    return (
      <fieldset key={primary.key} className="space-y-2.5">
        <legend className={cn(duplicateTitle ? "sr-only" : "w-full")}>
          <span className="flex flex-wrap items-start gap-2 text-[13px] font-medium leading-relaxed text-foreground">
            {groups.length > 1 && (
              <span
                aria-hidden="true"
                className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md border border-primary/25 bg-primary/10 font-mono text-[11px] font-medium tabular-nums text-primary"
              >
                {groupIndex + 1}
              </span>
            )}
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
              {primary.label}
            </span>
            <span className="mt-0.5 flex shrink-0 items-center gap-1">
              {headerTag && (
                <span className="rounded-full border border-border/70 bg-muted/50 px-2 py-px text-[10px] font-medium text-muted-foreground">
                  {headerTag}
                </span>
              )}
              {multiple && (
                <span className="rounded-full border border-border/70 bg-muted/50 px-2 py-px text-[10px] font-medium text-muted-foreground">
                  {t("question.multiSelect")}
                </span>
              )}
              {primary.required && (
                <span className="rounded-full border border-primary/25 bg-primary/10 px-2 py-px text-[10px] font-medium text-primary">
                  {t("question.required")}
                </span>
              )}
            </span>
          </span>
        </legend>

        {primary.description && (
          <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
            {primary.description}
          </p>
        )}

        {choiceField ? (
          <div className="space-y-1.5">
            {primary.choices.map((choice) => {
              const selected = Array.isArray(value) ? value.includes(choice.value) : value === choice.value;
              const parsed = parseChoiceLabel(choice.label);
              const noneOfTheAbove = parsed.text.trim().toLowerCase() === "none of the above";
              const description =
                noneOfTheAbove && choice.description?.trim() === "Provide a different answer in the note field."
                  ? t("question.noneOfTheAboveHint")
                  : choice.description;
              return (
                <label
                  key={choice.value}
                  className={cn(
                    "group/opt relative flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-[13px] leading-snug transition-all",
                    selected
                      ? "border-primary/50 bg-primary/[0.08] text-foreground shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--primary)_16%,transparent)]"
                      : "border-border/65 bg-background/60 text-foreground/90 hover:border-border hover:bg-muted/45",
                  )}
                >
                  <input
                    type={multiple ? "checkbox" : "radio"}
                    name={id}
                    className="peer absolute inset-0 m-0 size-full cursor-pointer opacity-0"
                    checked={selected}
                    onClick={() => {
                      if (!multiple && !primary.required && selected) {
                        update(primary.key, undefined);
                      }
                    }}
                    onChange={(event) => {
                      if (!multiple) {
                        selectSingleChoice(group, choice.value);
                        return;
                      }
                      const current = Array.isArray(value) ? value : [];
                      const next = event.target.checked
                        ? [...current, choice.value]
                        : current.filter((item) => item !== choice.value);
                      update(primary.key, next.length || primary.required ? next : undefined);
                    }}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      "mt-0.5 grid size-4 shrink-0 place-items-center border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-ring/60",
                      multiple ? "rounded-[4px]" : "rounded-full",
                      selected
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-muted-foreground/45 bg-background group-hover/opt:border-muted-foreground/75",
                    )}
                  >
                    {selected &&
                      (multiple ? (
                        <Check className="size-2.5 stroke-[3]" />
                      ) : (
                        <span className="size-1.5 rounded-full bg-primary-foreground" />
                      ))}
                  </span>
                  <span className="min-w-0 flex-1 break-words leading-snug">
                    {parsed.recommended && (
                      <span className="mr-1.5 inline-flex align-[0.06em] items-center rounded-full border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-px text-[10px] font-medium leading-tight text-emerald-700 dark:text-emerald-300">
                        {t("question.recommended")}
                      </span>
                    )}
                    <span>{noneOfTheAbove ? t("question.noneOfTheAbove") : parsed.text}</span>
                    {description && (
                      <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                        {description}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}

            {note && (
              <Input
                aria-label={note.label}
                placeholder={t("question.notePlaceholder")}
                value={typeof noteValue === "string" ? noteValue : ""}
                onKeyDown={handleInputKey}
                onChange={(event) => update(note.key, event.target.value || undefined)}
                className="h-9 bg-background/70 text-[13px]"
              />
            )}

            {other && (
              <div
                onClick={() => {
                  if (!multiple) {
                    activateSingleOther(group);
                  } else {
                    otherInputRefs.current[other.key]?.focus();
                  }
                }}
                className={cn(
                  "flex cursor-text items-center gap-2.5 rounded-lg border px-3 py-1.5 transition-all",
                  otherSelected || multiOtherFilled
                    ? "border-primary/50 bg-primary/[0.08] shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--primary)_16%,transparent)]"
                    : "border-dashed border-border/75 bg-background/40 hover:border-border hover:bg-muted/35",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "grid size-4 shrink-0 place-items-center border transition-colors",
                    multiple ? "rounded-[4px]" : "rounded-full",
                    otherSelected || multiOtherFilled
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-muted-foreground/40 bg-background text-muted-foreground",
                  )}
                >
                  {otherSelected || multiOtherFilled ? (
                    multiple ? (
                      <Check className="size-2.5 stroke-[3]" />
                    ) : (
                      <span className="size-1.5 rounded-full bg-primary-foreground" />
                    )
                  ) : (
                    <PencilLine className="size-2.5 opacity-75" />
                  )}
                </span>
                <span className="shrink-0 text-xs font-medium text-muted-foreground">
                  {t("question.otherLabel")}
                </span>
                <input
                  ref={(node) => {
                    otherInputRefs.current[other.key] = node;
                  }}
                  type="text"
                  aria-label={other.label}
                  placeholder={t("question.otherPlaceholder")}
                  value={otherText}
                  onFocus={() => {
                    if (!multiple) {
                      setOtherSelectedKeys((current) =>
                        current[primary.key] ? current : { ...current, [primary.key]: true },
                      );
                    }
                  }}
                  onKeyDown={handleInputKey}
                  onChange={(event) => {
                    const text = event.target.value;
                    if (!multiple) {
                      setAnswers((current) => {
                        const next = { ...current };
                        delete next[primary.key];
                        if (text) {
                          next[other.key] = text;
                        } else {
                          delete next[other.key];
                        }
                        return next;
                      });
                      setOtherSelectedKeys((current) =>
                        current[primary.key] ? current : { ...current, [primary.key]: true },
                      );
                      return;
                    }
                    update(other.key, text ? text : undefined);
                  }}
                  className="min-w-0 flex-1 bg-transparent py-0.5 text-[13px] text-foreground placeholder:text-muted-foreground/65 focus:outline-none"
                />
                {otherText.length > 0 && (
                  <button
                    type="button"
                    aria-label={t("question.clearSelection")}
                    onClick={(event) => {
                      event.stopPropagation();
                      update(other.key, undefined);
                      if (!multiple) {
                        setOtherSelectedKeys((current) => ({ ...current, [primary.key]: false }));
                      }
                    }}
                    className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            )}
          </div>
        ) : primary.kind === "boolean" ? (
          <div className="grid grid-cols-2 gap-2 sm:max-w-xs">
            {[
              { boolValue: true, label: t("question.yes") },
              { boolValue: false, label: t("question.no") },
            ].map(({ boolValue, label }) => {
              const selected = value === boolValue;
              return (
                <label
                  key={String(boolValue)}
                  className={cn(
                    "relative flex cursor-pointer items-center justify-center gap-2 rounded-lg border px-3 py-2 text-[13px] font-medium transition-all",
                    selected
                      ? "border-primary/50 bg-primary/[0.08] text-foreground shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--primary)_16%,transparent)]"
                      : "border-border/65 bg-background/60 text-muted-foreground hover:border-border hover:bg-muted/45 hover:text-foreground",
                  )}
                >
                  <input
                    type="radio"
                    name={id}
                    className="peer absolute inset-0 m-0 size-full cursor-pointer opacity-0"
                    checked={selected}
                    onClick={() => {
                      if (!primary.required && selected) update(primary.key, undefined);
                    }}
                    onChange={() => update(primary.key, boolValue)}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      "grid size-3.5 shrink-0 place-items-center rounded-full border transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-ring/60",
                      selected ? "border-primary bg-primary" : "border-muted-foreground/45 bg-background",
                    )}
                  >
                    {selected && <span className="size-1.5 rounded-full bg-primary-foreground" />}
                  </span>
                  <span>{label}</span>
                </label>
              );
            })}
          </div>
        ) : (
          <div className="relative">
            <Input
              aria-label={primary.label}
              placeholder={t("question.inputPlaceholder")}
              type={
                primary.kind === "string"
                  ? primary.secret && !revealedSecrets[primary.key]
                    ? "password"
                    : "text"
                  : "number"
              }
              autoComplete={primary.secret ? "off" : undefined}
              step={primary.kind === "integer" ? 1 : "any"}
              value={typeof value === "string" || typeof value === "number" ? value : ""}
              onKeyDown={handleInputKey}
              onChange={(event) => {
                const text = event.target.value;
                update(
                  primary.key,
                  primary.kind === "string"
                    ? text || primary.required
                      ? text
                      : undefined
                    : text === ""
                      ? undefined
                      : event.target.valueAsNumber,
                );
              }}
              className={cn("h-9 bg-background/70 text-[13px]", primary.secret && "pr-9")}
            />
            {primary.secret && (
              <button
                type="button"
                tabIndex={-1}
                onClick={() =>
                  setRevealedSecrets((current) => ({ ...current, [primary.key]: !current[primary.key] }))
                }
                className="absolute right-2 top-1/2 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded text-muted-foreground hover:text-foreground"
              >
                {revealedSecrets[primary.key] ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </button>
            )}
          </div>
        )}
      </fieldset>
    );
  };

  return (
    <section
      aria-label={t("question.label")}
      className="mb-2.5 overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-sm"
    >
      {/* Accent hairline distinguishing an interactive question from permission gates */}
      <div
        aria-hidden="true"
        className="h-[2px] w-full bg-gradient-to-r from-primary/80 via-primary/35 to-transparent"
      />

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <div className="grid size-6 shrink-0 place-items-center rounded-md border border-primary/25 bg-primary/10 text-primary">
            <MessageCircleQuestion className="size-3.5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="whitespace-pre-wrap break-words text-[13px] font-medium leading-snug text-foreground">
              {cardTitle}
            </p>
            {!request.turn_id && (
              <p className="mt-0.5 break-words text-[11px] leading-snug text-muted-foreground">
                {request.question_source
                  ? t("question.subagent", { name: request.question_source })
                  : t("question.background")}
              </p>
            )}
          </div>
        </div>

        {canStep && (
          <div className="flex shrink-0 items-center gap-1.5">
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 font-mono text-[11px] tabular-nums transition-colors",
                allAnswered
                  ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                  : "border-border/70 bg-muted/50 text-muted-foreground",
              )}
            >
              {t("question.answeredProgress", { answered: answeredCount, total: groups.length })}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={pending}
              onClick={() => setViewAll((current) => !current)}
              className="gap-1 text-muted-foreground hover:text-foreground"
            >
              {viewAll ? (
                <>
                  <Rows3 className="size-3" aria-hidden="true" />
                  <span>{t("question.stepByStep")}</span>
                </>
              ) : (
                <>
                  <LayoutList className="size-3" aria-hidden="true" />
                  <span>{t("question.showAll")}</span>
                </>
              )}
            </Button>
          </div>
        )}
      </div>

      {/* Multi-question stepper bar */}
      {stepped && (
        <div
          role="tablist"
          aria-label={t("question.label")}
          className="flex items-center gap-1.5 overflow-x-auto border-b border-border/50 bg-muted/10 px-3.5 py-1.5 [scrollbar-width:none]"
        >
          {groups.map((group, index) => {
            const active = index === safeIndex;
            const answered = isGroupAnswered(group, answers);
            return (
              <button
                key={group.primary.key}
                type="button"
                role="tab"
                aria-selected={active}
                title={group.primary.label}
                disabled={pending}
                onClick={() => setActiveIndex(index)}
                className={cn(
                  "inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-all",
                  active
                    ? "border-primary/50 bg-primary/15 font-medium text-foreground shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--primary)_18%,transparent)]"
                    : answered
                      ? "border-border/70 bg-background/70 text-foreground/90 hover:bg-muted/60"
                      : "border-border/45 bg-transparent text-muted-foreground hover:border-border/80 hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "grid size-4 place-items-center rounded-full font-mono text-[10px] tabular-nums",
                    answered
                      ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300"
                      : active
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted text-muted-foreground",
                  )}
                >
                  {answered ? <Check className="size-2.5 stroke-[3]" /> : index + 1}
                </span>
                <span className="max-w-[13rem] truncate">
                  {group.headerTag ?? group.primary.label}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Body */}
      <fieldset
        disabled={pending}
        className={cn(
          "px-3.5 py-3",
          stepped ? "max-h-[50vh] overflow-y-auto" : "max-h-[52vh] space-y-4 overflow-y-auto",
        )}
      >
        {stepped ? (
          renderGroup(groups[safeIndex], safeIndex)
        ) : (
          groups.map((group, index) => (
            <div
              key={group.primary.key}
              className={index > 0 ? "border-t border-border/50 pt-4" : undefined}
            >
              {renderGroup(group, index)}
            </div>
          ))
        )}
      </fieldset>

      {error && (
        <p
          role="alert"
          className="border-t border-destructive/25 bg-destructive/10 px-3.5 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      )}

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-3.5 py-2.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pending}
          className="text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
          onClick={() => void respond({ outcome: "cancelled" })}
        >
          {t("question.decline")}
        </Button>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {stepped && (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending || safeIndex === 0}
                onClick={() => setActiveIndex((current) => Math.max(0, current - 1))}
              >
                <ChevronLeft className="size-3.5" aria-hidden="true" />
                {t("question.previous")}
              </Button>
              {safeIndex < groups.length - 1 && (
                <Button
                  type="button"
                  variant={allAnswered ? "outline" : "default"}
                  size="sm"
                  disabled={pending}
                  onClick={() => setActiveIndex((current) => Math.min(groups.length - 1, current + 1))}
                >
                  {t("question.next")}
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                </Button>
              )}
            </>
          )}
          <Button
            type="button"
            variant={!stepped || safeIndex === groups.length - 1 || allAnswered ? "default" : "outline"}
            size="sm"
            disabled={!ready || pending}
            onClick={submit}
          >
            {pending ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="size-3.5" aria-hidden="true" />
            )}
            {t("question.reply")}
          </Button>
        </div>
      </div>
    </section>
  );
}

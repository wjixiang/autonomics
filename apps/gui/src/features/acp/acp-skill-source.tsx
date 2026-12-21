import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Folder, GitBranch, Loader2, Package, Search, Star } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { pickSystemFolder } from "@/gateway";
import { cn } from "@/lib/utils";
import { resolveAcpSkills } from "./acp-api";
import { SKILL_BATCH_LIMIT, type SkillCandidate, type SkillInstallSource } from "./acp-types";

const sourceTypes = [
  { id: "git_hub", icon: GitBranch },
  { id: "local_dir", icon: Folder },
  { id: "archive", icon: Package },
] as const;
const savedSourcesKey = "autonomics.skills.repositories";

function savedRepositories(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(savedSourcesKey) ?? "[]");
    if (Array.isArray(value)) return value.filter(item => typeof item === "string");
  } catch { /* Browser storage may be unavailable. */ }
  return [];
}

function candidatePath({ source }: SkillCandidate) {
  if ("git_hub" in source) return source.git_hub.path ?? source.git_hub.repo;
  return "local_dir" in source ? source.local_dir.path : source.archive.path;
}

export function AcpSkillSource({ installed, onSelect }: {
  installed: ReadonlyMap<string, unknown>;
  onSelect: (candidates: SkillCandidate[]) => void;
}) {
  const { t } = useTranslation("acp");
  const [kind, setKind] = useState<string>("git_hub");
  const [value, setValue] = useState("");
  const [path, setPath] = useState("");
  const [reference, setReference] = useState("");
  const [saved, setSaved] = useState(savedRepositories);
  const [candidates, setCandidates] = useState<SkillCandidate[]>([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<SkillCandidate>>(new Set());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  async function browse() {
    if (!value.trim() || pending) return;
    const source: SkillInstallSource = kind === "git_hub"
      ? { git_hub: { repo: value.trim(), path: path.trim() || null, reference: reference.trim() || null } }
      : kind === "local_dir" ? { local_dir: { path: value.trim() } } : { archive: { path: value.trim() } };
    const abort = new AbortController();
    controller.current = abort;
    setPending(true);
    setError("");
    try {
      const items = await resolveAcpSkills(source, abort.signal);
      if (abort.signal.aborted) return;
      if (!items.length) {
        setError(t("skills.library.noCandidates"));
        return;
      }
      setQuery("");
      setCandidates(items);
      const eligible = items.filter(item => (items.length === 1 || item.selected) && !installed.has(item.name) && !item.error);
      setSelected(new Set(eligible));
      if (items.length === 1 && eligible.length) onSelect(eligible);
    } catch (cause) {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  function toggleSaved(repo: string) {
    const next = saved.includes(repo) ? saved.filter(item => item !== repo) : [repo, ...saved];
    try {
      localStorage.setItem(savedSourcesKey, JSON.stringify(next));
      setSaved(next);
    } catch (cause) {
      setError(String(cause));
    }
  }

  const source = candidates[0]?.source;
  const repo = source && "git_hub" in source ? source.git_hub.repo : "";
  const needle = query.trim().toLowerCase();
  const filtered = candidates.filter(item =>
    [item.name, item.description, candidatePath(item)].some(text => text?.toLowerCase().includes(needle)),
  );
  const available = filtered.filter(item => !installed.has(item.name) && !item.error);
  const count = available.filter(item => selected.has(item)).length;
  const duplicates = new Set(Array.from(selected, item => item.name)).size < selected.size;
  const tooMany = selected.size > SKILL_BATCH_LIMIT;
  const failure = error && <p className="break-words text-destructive" role="alert">{error}</p>;

  if (!candidates.length) return (
    <form className="space-y-4" onSubmit={event => { event.preventDefault(); void browse(); }}>
      <Tabs value={kind} onValueChange={next => {
        setKind(next);
        setValue("");
        setError("");
      }}>
        <TabsList
          aria-label={t("skills.library.source")}
          className="w-full gap-1 rounded-xl border border-border bg-muted/60 p-1 group-data-horizontal/tabs:h-auto"
        >
          {sourceTypes.map(({ id, icon: Icon }) => (
            <TabsTrigger
              key={id}
              value={id}
              disabled={pending}
              className="h-auto min-h-9 min-w-0 flex-auto self-stretch whitespace-normal rounded-lg px-2 py-1.5 text-center text-xs leading-tight hover:bg-background/60 data-active:border-primary/25 data-active:bg-primary/10 data-active:text-primary dark:data-active:border-primary/25 dark:data-active:bg-primary/15 dark:data-active:text-primary"
            >
              <Icon aria-hidden="true" className="size-3.5 max-[380px]:hidden" />
              <span className="min-w-0 wrap-anywhere">{t(`skills.source.${id}`)}</span>
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div className="flex items-center gap-2">
        <Input value={value} onChange={e => setValue(e.target.value)} disabled={pending}
          aria-label={t("skills.library.source")}
          placeholder={kind === "git_hub" ? t("skills.library.githubPlaceholder")
            : kind === "local_dir" ? "/path/to/skill-folder" : "/path/to/skill.zip"} />
        {kind === "local_dir" && window.autonomicsDesktop?.pickFolder && (
          <Button variant="outline" disabled={pending} aria-label={t("skills.source.local_dir")}
            onClick={() => void pickSystemFolder().then(folder => { if (folder) setValue(folder); }).catch(cause => setError(String(cause)))}>
            <Folder className="size-4" />
          </Button>
        )}
      </div>
      <p className="text-muted-foreground">{t(kind === "git_hub" ? "skills.library.cliHint" : "skills.library.localHint")}</p>
      {kind === "git_hub" && (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            <Input value={reference} onChange={e => setReference(e.target.value)} disabled={pending}
              aria-label={t("skills.library.ref")} placeholder={t("skills.library.ref")} />
            <Input value={path} onChange={e => setPath(e.target.value)} disabled={pending}
              aria-label={t("skills.githubSubpathPlaceholder")} placeholder={t("skills.githubSubpathPlaceholder")} />
          </div>
          {saved.length > 0 && (
            <div className="grid gap-1">
              <div className="font-medium text-muted-foreground">{t("skills.library.saved")}</div>
              {saved.map(repo => (
                <div className="flex items-center gap-2" key={repo}>
                  <button type="button" disabled={pending} className="truncate text-left text-primary hover:underline"
                    onClick={() => { setValue(repo); setReference(""); setPath(""); }}>
                    {repo}
                  </button>
                  <Button variant="ghost" size="icon-xs" disabled={pending} aria-label={t("skills.library.forget")}
                    onClick={() => toggleSaved(repo)}><Star className="fill-current text-amber-500" /></Button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {failure}
      <div className="flex justify-end gap-2">
        {pending && <Button variant="outline" onClick={() => controller.current?.abort()}>{t("skills.adoption.bulk.cancel")}</Button>}
        <Button type="submit" disabled={!value.trim() || pending}>
          {pending ? <Loader2 className="animate-spin" /> : <Search />}{t("skills.library.browse")}
        </Button>
      </div>
    </form>
  );

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Button size="icon-sm" variant="ghost" aria-label={t("skills.library.back")}
          onClick={() => { setCandidates([]); setError(""); }}><ArrowLeft /></Button>
        <div className="min-w-0 flex-1">
          <p className="break-all font-medium">{repo || value}</p>
          {candidates[0].commit && <code title={candidates[0].commit} className="text-muted-foreground">{candidates[0].commit.slice(0, 12)}</code>}
        </div>
        {repo && <Button size="icon-sm" variant="ghost"
          aria-label={t(saved.includes(repo) ? "skills.library.forget" : "skills.library.save")}
          onClick={() => toggleSaved(repo)}>
          <Star className={cn(saved.includes(repo) && "fill-current text-amber-500")} />
        </Button>}
      </div>
      {candidates.length > 1 && (
        <>
          <Input value={query} onChange={event => setQuery(event.target.value)}
            placeholder={t("skills.adoption.bulk.searchPlaceholder")} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex cursor-pointer items-center gap-2">
              <Checkbox disabled={!available.length} checked={!!count && count === available.length}
                indeterminate={count > 0 && count < available.length}
                onCheckedChange={checked => {
                  const next = new Set(selected);
                  for (const item of available) {
                    if (checked) next.add(item);
                    else next.delete(item);
                  }
                  setSelected(next);
                }} />
              {t("skills.library.selectFiltered", { count: available.length })}
            </label>
            <span className="text-muted-foreground">{t("skills.resultsCount", { count: filtered.length })}</span>
          </div>
        </>
      )}
      <div className="max-h-[45dvh] divide-y overflow-y-auto rounded-lg border">
        {!filtered.length && <p className="p-3 text-muted-foreground">{t("skills.adoption.bulk.noMatches")}</p>}
        {filtered.map(item => {
          const exists = installed.has(item.name);
          const checked = selected.has(item);
          return (
            <label key={candidatePath(item)} className={cn("flex gap-3 p-3", checked && "bg-primary/5",
              exists || item.error ? "text-muted-foreground" : "cursor-pointer hover:bg-muted/60")}>
              <Checkbox className="mt-0.5" disabled={exists || !!item.error} checked={checked} aria-label={item.name}
                onCheckedChange={on => {
                  const next = new Set(selected);
                  if (on) next.add(item);
                  else next.delete(item);
                  setSelected(next);
                }} />
              <span className="min-w-0 flex-1">
                <span className="break-all font-semibold">{item.name}</span>
                {item.version && <span className="ml-2 text-muted-foreground">{item.version}</span>}
                {exists && <span className="ml-2">{t("skills.library.inUse")}</span>}
                <code className="block break-all text-[11px] text-muted-foreground">{candidatePath(item)}</code>
                {item.error && <span className="mt-1 block break-words text-destructive">{item.error}</span>}
                {item.description && <span className="mt-1 block break-words">{item.description}</span>}
              </span>
            </label>
          );
        })}
      </div>
      {failure}
      {duplicates && <p role="alert" className="text-destructive">{t("skills.library.duplicates")}</p>}
      {tooMany && <p role="alert" className="text-destructive">{t("skills.library.limit", { count: SKILL_BATCH_LIMIT })}</p>}
      <div className="flex items-center justify-between gap-2">
        <span aria-live="polite">{t("skills.adoption.bulk.filterSelected", { count: selected.size })}</span>
        <Button disabled={!selected.size || duplicates || tooMany} onClick={() => onSelect([...selected])}>{t("skills.library.targets")}</Button>
      </div>
    </div>
  );
}

import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, CheckCircle2, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Circle, Pencil, Plus, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { groupCriteria, type CriterionRow } from "./explorer-rows";
import { date, reviewerName, type Open, type Task } from "./model";

type Filter = "all" | "unverified" | "verified";

type Props = { task: Task; active: boolean; open: Open };

export function CriterionBody({ task, active, open, row, id }: Props & { row: CriterionRow; id?: string }) {
  const { t } = useTranslation("work");
  const { criterion, metadata, requirement } = row;
  const accepted = criterion.accepted_at_version != null;
  const record = accepted && task.decisions.find(d => d.version === criterion.accepted_at_version);
  return <div id={id} className="criterion-body">
    {metadata && <p className="text-xs text-muted-foreground">{metadata}</p>}
    {requirement && <p className="criterion-requirement"><strong>{t("requirement")}</strong>{requirement}</p>}
    {record && <div className="criterion-note">
      <p>{record.action.note}</p>
      <small>{reviewerName(record.reviewer, t)} · {date(record.at)}</small>
    </div>}
    <div className="work-actions">
      <small className="mr-auto">{t(accepted ? "verified" : "unverified")} · v{criterion.revision}</small>
      {active && !accepted && <Button variant="ghost" size="xs" onClick={() => open({ kind: "split", task, seed: criterion })}>
        <Plus />{t("makeTask")}
      </Button>}
      {active && <Button variant="ghost" size="xs" onClick={() => open({ kind: "revise", task, criterion })}>
        <Pencil />{t("revise")}
      </Button>}
      {active && !accepted && <Button variant="outline" size="sm" onClick={() => open({ kind: "verify", task, criterion })}>
        <Check />{t("verify")}
      </Button>}
    </div>
  </div>;
}

export function CriteriaPanel({ task, active, open, revealSections }: Props & { revealSections: () => void }) {
  const { t } = useTranslation("work");
  const { criteria } = task;
  const groups = useMemo(() => groupCriteria(criteria), [criteria]);
  const [expanded, setExpanded] = useState<string | null>();
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const prefix = useId();
  const term = query.trim().toLocaleLowerCase();
  const verified = criteria.filter(c => c.accepted_at_version != null).length;
  const counts = { all: criteria.length, unverified: criteria.length - verified, verified };
  // An exact identifier takes priority over references in other rows' instructions.
  const exactCode = term && groups.some(g => g.rows.some(r => r.code?.toLocaleLowerCase() === term));
  const filtered = groups.map(group => ({
    name: group.name,
    key: group.rows[0].criterion.id,
    total: group.rows.length,
    verified: group.rows.filter(r => r.criterion.accepted_at_version != null).length,
    rows: group.rows.filter(({ criterion, number, code }) => {
      if (filter !== "all" && (filter === "verified") !== (criterion.accepted_at_version != null)) return false;
      if (exactCode) return code?.toLocaleLowerCase() === term;
      return !term || criterion.description.toLocaleLowerCase().includes(term) || String(number) === term;
    }),
  })).filter(group => group.rows.length);
  const foldable = filtered.filter(group => group.name).map(group => group.key);
  const allClosed = foldable.every(id => closed.has(id));
  const foldLabel = t(allClosed ? "expandGroups" : "collapseGroups");
  const onlyRow = filtered.length === 1 && filtered[0].rows.length === 1 ? filtered[0].rows[0] : undefined;
  const openId = expanded === undefined ? onlyRow?.criterion.id : expanded;

  function applyFilter(status: Filter, text: string) {
    revealSections();
    setFilter(status);
    setQuery(text);
    setClosed(new Set());
    setExpanded(undefined);
  }

  function toggleGroup(id: string) {
    setClosed(prev => {
      const next = new Set(prev);
      if (prev.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return <div className="criteria-panel">
    {criteria.length > 3 && <div className="criteria-tools">
      <div className="criteria-filter" role="group" aria-label={t("criterionStatus")}>
        {(["all", "unverified", "verified"] as const).map(key =>
          <button key={key} aria-pressed={filter === key} onClick={() => applyFilter(key, query)}>
            {t(key)} <span>{counts[key]}</span>
          </button>)}
      </div>
      <div className="work-search">
        <Search size={14} />
        <input aria-label={t("searchCriteria")} placeholder={t("searchCriteria")} value={query}
          onChange={e => applyFilter(filter, e.target.value)} />
        {query && <button aria-label={t("clearSearch")} onClick={() => applyFilter(filter, "")}><X size={14} /></button>}
      </div>
      {foldable.length > 1 && <Button size="icon-sm" variant="ghost" title={foldLabel} aria-label={foldLabel}
        onClick={() => {
          revealSections();
          setClosed(new Set(allClosed ? [] : foldable));
        }}>{allClosed ? <ChevronsUpDown /> : <ChevronsDownUp />}</Button>}
      {active && <Button size="icon-sm" variant="outline" title={t("addCriterion")} aria-label={t("addCriterion")}
        onClick={() => open({ kind: "addCriterion", task })}><Plus /></Button>}
    </div>}
    {filtered.length === 0 && <div className="work-no-results">
      {t("noResults")}
      <Button variant="link" size="sm" onClick={() => applyFilter("all", "")}>{t("resetFilters")}</Button>
    </div>}
    {filtered.map(group => {
      const folded = closed.has(group.key);
      return <section className="criteria-group" key={group.key}>
        {group.name && <button className="criteria-heading" aria-expanded={!folded} onClick={() => toggleGroup(group.key)}>
          <ChevronRight size={14} className={folded ? "" : "rotate-90"} />
          <span className="min-w-0 flex-1 truncate">{group.name}</span>
          <span className="work-progress"><span style={{ width: (group.verified / group.total * 100) + "%" }} /></span>
          <small>{group.verified} / {group.total}</small>
        </button>}
        {!folded && group.rows.map(row => {
          const { criterion, number, code, summary, metadata } = row;
          const accepted = criterion.accepted_at_version != null;
          const shown = openId === criterion.id;
          const contentId = prefix + "-" + criterion.id;
          return <div key={criterion.id} className="criterion" data-expanded={shown} data-accepted={accepted}>
            <button className="criterion-summary" aria-expanded={shown} aria-controls={shown ? contentId : undefined}
              onClick={() => setExpanded(shown ? null : criterion.id)}>
              {accepted ? <CheckCircle2 size={15} aria-label={t("verified")} /> : <Circle size={15} aria-label={t("unverified")} />}
              <span className="criterion-code">{code ?? String(number).padStart(2, "0")}</span>
              <span className="criterion-text">{summary}</span>
              {metadata && !shown && <span className="criterion-meta">{metadata}</span>}
              <ChevronDown className={shown ? "rotate-180" : ""} size={15} />
            </button>
            {shown && <CriterionBody id={contentId} task={task} row={row} open={open} active={active} />}
          </div>;
        })}
      </section>;
    })}
    {active && criteria.length <= 3 && <Button className="mt-2" variant="ghost" size="sm"
      onClick={() => open({ kind: "addCriterion", task })}><Plus />{t("addCriterion")}</Button>}
  </div>;
}

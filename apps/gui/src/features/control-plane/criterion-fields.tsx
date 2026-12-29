import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { newGatewayRequestId } from "@/gateway";

export type CriterionDraft = { id: string; description: string };

export function CriterionFields({ criteria, update }: { criteria: CriterionDraft[]; update: (items: CriterionDraft[]) => void }) {
  const { t } = useTranslation("work");
  const list = useRef<HTMLDivElement>(null);
  const focus = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (focus.current === null) return;
    list.current?.querySelectorAll("textarea")[focus.current]?.focus();
    focus.current = null;
  }, [criteria]);

  function add(index: number) {
    const next = criteria.slice();
    next.splice(index, 0, { id: newGatewayRequestId(), description: "" });
    focus.current = index;
    update(next);
  }

  function change(index: number, value: string) {
    const next = criteria.slice();
    const lines = value.split("\n");
    const items = lines.length === 1 ? lines : lines.map(line => line.trim()).filter(Boolean);
    if (!items.length) items.push("");
    next.splice(index, 1, ...items.map((description, i) => ({
      id: i === 0 ? criteria[index].id : newGatewayRequestId(), description,
    })));
    if (items.length > 1) focus.current = index + items.length - 1;
    update(next);
  }

  return (
    <div ref={list} className="grid min-w-0 gap-2">
      <div className="flex items-center justify-between">
        <span className="text-[13px] font-medium">{t("criteria")}</span>
        <Button type="button" variant="ghost" size="xs" className="text-primary" onClick={() => add(criteria.length)}>
          <Plus />{t("addCriterion")}
        </Button>
      </div>
      {criteria.map((row, index) => <div key={row.id} className="relative">
        <span className="absolute top-2.5 left-3 text-xs tabular-nums text-muted-foreground">{index + 1}.</span>
        <Textarea name="criteria" rows={1} aria-label={t("criteria") + " " + (index + 1)}
          className="min-h-10 resize-none px-9" placeholder={t("criterionExample")} value={row.description}
          onChange={e => change(index, e.target.value)}
          onKeyDown={e => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (row.description.trim()) add(index + 1);
          }} />
        <Button type="button" variant="ghost" size="icon-xs"
          className="absolute top-2 right-1.5 text-muted-foreground" aria-label={t("removeCriterion", { number: index + 1 })}
          onClick={() => {
            focus.current = criteria.length > 1 ? Math.min(index, criteria.length - 2) : null;
            update(criteria.filter(item => item.id !== row.id));
          }}><X /></Button>
      </div>)}
      {!!criteria.length && <p className="text-xs text-muted-foreground">{t("criteriaHint")}</p>}
    </div>
  );
}

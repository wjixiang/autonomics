import { useState } from "react";
import { useTranslation } from "react-i18next";
import { defaultFilter } from "cmdk";
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";

export type SessionModelChoice = {
  value: string;
  name: string;
};

type ModelPickerProps = {
  models: SessionModelChoice[];
  current: string | null;
  error: string | null;
  autoFocus?: boolean;
  onSelect: (id: string) => void;
  onClose: () => void;
};

function matchesQuery(model: SessionModelChoice, query: string): boolean {
  const candidate = `${model.name} ${model.value}`.toLowerCase();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  return tokens.every(token => candidate.includes(token)) || defaultFilter(candidate, query) > 0;
}

export function ModelPicker({ models, current, error, autoFocus = true, onSelect, onClose }: ModelPickerProps) {
  const { t } = useTranslation("agent");
  const [search, setSearch] = useState("");
  const visible = models.filter(model => matchesQuery(model, search.trim()));

  return (
    <Command loop shouldFilter={false} defaultValue={current ?? undefined} onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    }}>
      <div className="flex h-10 items-center px-2 md:h-9 md:px-1.5">
        <div className="min-w-0 flex-1 [&>div]:p-0">
          <CommandInput autoFocus={autoFocus} value={search} onValueChange={setSearch} placeholder={t("modelPicker.placeholder")} />
        </div>
      </div>
      <CommandList className="max-h-[55dvh] md:max-h-72">
        {error ? <p className="p-4 text-xs text-destructive">{t("modelPicker.loadFailed", { error })}</p>
          : visible.length ? <CommandGroup>
            {visible.map(model => {
              const active = model.value === current;
              return (
                <CommandItem key={model.value} value={model.value} data-model-option={model.value}
                  data-checked={active ? "true" : undefined} className="py-2.5 md:py-1.5"
                  onSelect={() => { onClose(); if (!active) onSelect(model.value); }}>
                  <span className="min-w-0 flex-1 truncate">{model.name}</span>
                </CommandItem>
              );
            })}
          </CommandGroup> : (
            <p className="p-4 text-center text-sm text-muted-foreground">
              {t(models.length ? "modelPicker.noMatches" : "modelPicker.empty")}
            </p>
          )}
      </CommandList>
    </Command>
  );
}

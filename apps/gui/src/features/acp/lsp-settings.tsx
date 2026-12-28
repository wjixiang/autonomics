import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { LanguageServerRegistry } from "@/features/lsp";
import { SettingsCard, SettingsRow, SettingsSection } from "@/features/system";
import type { LspAccess } from "./acp-types";
import { ensureAcpLoaded, updateLspAccess, useAcpSelector } from "./acp-store";

export function LspSettings() {
  const { t } = useTranslation("acp");
  const [saving, setSaving] = useState(false);
  const access = useAcpSelector(state => state.lspAccess);
  useEffect(() => { ensureAcpLoaded(); }, []);
  const items = (["disabled", "editor", "editor_and_agent"] satisfies LspAccess[])
    .map(value => ({ value, label: t(`workspace.lspAccess.${value}`) }));

  async function change(value: LspAccess) {
    setSaving(true);
    try {
      await updateLspAccess(value);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsSection heading={t("workspace.lsp")}>
      <SettingsCard>
        <SettingsRow title={t("workspace.lspGlobal")} description={t("workspace.lspDescription")}>
          <Select items={items} value={access} disabled={saving}
            onValueChange={value => { if (value) void change(value); }}>
            <SelectTrigger aria-label={t("workspace.lspGlobal")}><SelectValue /></SelectTrigger>
            <SelectContent>
              {items.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </SettingsRow>
      </SettingsCard>
      <p className="text-sm text-muted-foreground">{t("workspace.lspUsage")}</p>
      {access !== "disabled" && <LanguageServerRegistry />}
    </SettingsSection>
  );
}

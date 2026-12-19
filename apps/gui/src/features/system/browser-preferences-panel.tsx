import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { parseBrowserAddress, readBrowserPreferences, saveBrowserPreferences, searchEngines } from "@/features/browser";
import { SettingsCard, SettingsCardFooter, SettingsRow, SettingsSection } from "./settings-layout";

export function BrowserPreferencesPanel({ highlightedId }: { highlightedId?: string | null }) {
  const { t } = useTranslation("system");
  const [preferences, setPreferences] = useState(readBrowserPreferences);
  const [invalidHome, setInvalidHome] = useState(false);
  return (
    <SettingsSection heading={t("browser.title")}>
      <form onSubmit={(event) => {
        event.preventDefault();
        const homePage = preferences.homePage.trim() ? parseBrowserAddress(preferences.homePage) : "";
        if (homePage === null) {
          setInvalidHome(true);
          return;
        }
        try {
          const next = { ...preferences, homePage };
          saveBrowserPreferences(next);
          setPreferences(next);
          toast.success(t("browser.saved"));
        } catch {
          toast.error(t("browser.saveFailed"));
        }
      }}>
        <SettingsCard>
          <SettingsRow id="browser-home" highlighted={highlightedId === "browser-home"}
            title={t("browser.home")} description={t("browser.homeHint")}>
            <div className="w-full sm:w-64">
              <Input aria-label={t("browser.home")} aria-invalid={invalidHome} placeholder="https://example.com"
                aria-describedby={invalidHome ? "browser-home-error" : undefined}
                value={preferences.homePage} onChange={(event) => {
                  setPreferences({ ...preferences, homePage: event.target.value });
                  setInvalidHome(false);
                }} />
              {invalidHome && <p id="browser-home-error" role="alert" className="mt-1 text-sm text-destructive">{t("browser.invalidHome")}</p>}
            </div>
          </SettingsRow>
          <SettingsRow id="browser-search" highlighted={highlightedId === "browser-search"}
            title={t("browser.engine")} description={t("browser.engineHint")}>
            <Select value={preferences.searchEngine} onValueChange={(value) => {
              if (value) setPreferences({ ...preferences, searchEngine: value });
            }}>
              <SelectTrigger aria-label={t("browser.engine")} className="min-w-36">
                <SelectValue>{searchEngines[preferences.searchEngine].label}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {Object.entries(searchEngines).map(([id, engine]) => <SelectItem key={id} value={id}>{engine.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsCardFooter>
            <Button type="submit">{t("browser.save")}</Button>
          </SettingsCardFooter>
        </SettingsCard>
      </form>
    </SettingsSection>
  );
}

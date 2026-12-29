import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  builtInTones, defaultTones, getSoundLevel, getSoundTone, getCustomSound, playAgentSound,
  removeCustomSound, saveCustomSound, setSoundLevel, setSoundTone, soundLevels,
  type SoundEvent, type SoundTone,
} from "@/lib/agent-sound";
import { SettingsRow } from "./settings-layout";

export function AgentSoundSettings({ event, enabled, highlighted }: {
  event: SoundEvent;
  enabled: boolean;
  highlighted: boolean;
}) {
  const { t } = useTranslation("system");
  const [level, setLevel] = useState(() => getSoundLevel(event));
  const [tone, setTone] = useState(() => getSoundTone(event));
  const [filename, setFilename] = useState("");
  const [busy, setBusy] = useState(true);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    getCustomSound(event).then((file) => {
      if (!active) return;
      if (file) setFilename(file.name);
      else if (getSoundTone(event) === "custom") {
        setSoundTone(event, defaultTones[event]);
        setTone(defaultTones[event]);
      }
    }).catch(() => {
      if (active) toast.error(t("config.soundStorageError"));
    }).finally(() => {
      if (active) setBusy(false);
    });
    return () => { active = false; };
  }, [event, t]);

  function selectTone(value: SoundTone) {
    setSoundTone(event, value);
    setTone(value);
  }

  async function updateFile(file: File | null) {
    setBusy(true);
    try {
      if (file) {
        if (!await saveCustomSound(event, file)) {
          toast.error(t("config.invalidSound"));
          return;
        }
        setFilename(file.name);
        selectTone("custom");
      } else {
        await removeCustomSound(event);
        setFilename("");
        if (tone === "custom") selectTone(defaultTones[event]);
      }
    } catch {
      toast.error(t("config.soundStorageError"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsRow
      id={`${event}-sound`}
      controlClassName="flex-col items-start sm:items-end"
      highlighted={highlighted}
      title={t(`config.${event}Sound`)}
      description={t(`config.${event}SoundHint`)}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={level}
          onValueChange={(value) => {
            if (!value) return;
            setSoundLevel(event, value);
            setLevel(value);
          }}
        >
          <SelectTrigger aria-label={t(`config.${event}Sound`)} className="min-w-24">
            <SelectValue>{() => t(`config.soundLevels.${level}`)}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false}>
            {soundLevels.map((item) => (
              <SelectItem key={item} value={item}>{t(`config.soundLevels.${item}`)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select<SoundTone> value={tone} disabled={busy} onValueChange={(value) => value && selectTone(value)}>
          <SelectTrigger aria-label={t("config.soundTone")} className="min-w-24">
            <SelectValue>{() => t(`config.tones.${tone}`)}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false}>
            {builtInTones.map((item) => (
              <SelectItem key={item} value={item}>{t(`config.tones.${item}`)}</SelectItem>
            ))}
            {filename && <SelectItem value="custom">{t("config.tones.custom")}</SelectItem>}
          </SelectContent>
        </Select>
        <Button
          size="sm"
          variant="secondary"
          disabled={!enabled || level === "off" || busy}
          onClick={async () => {
            if (!await playAgentSound(event, level, tone)) toast.error(t("config.soundUnavailable"));
          }}
        >
          {t("config.previewSound")}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {filename && <span className="max-w-32 truncate text-xs text-muted-foreground" title={filename}>{filename}</span>}
        <input
          hidden
          ref={input}
          type="file"
          accept="audio/*"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void updateFile(file);
          }}
        />
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => input.current?.click()}>
          {filename ? t("config.replaceSound") : t("config.chooseSound")}
        </Button>
        {filename && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void updateFile(null)}>
            {t("config.removeSound")}
          </Button>
        )}
      </div>
    </SettingsRow>
  );
}

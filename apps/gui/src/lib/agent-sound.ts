import { del, get, set } from "idb-keyval";

export const soundLevels = ["off", "low", "medium", "high"] as const;
export type SoundLevel = (typeof soundLevels)[number];

export const soundEvents = ["completion", "failure", "attention"] as const;
export type SoundEvent = (typeof soundEvents)[number];
const gainByLevel = { low: 0.045, medium: 0.12, high: 0.28 };

const presets = {
  ping: { start: 880, end: 880, duration: 0.42, wave: "sine" },
  drop: { start: 1400, end: 460, duration: 0.25, wave: "sine" },
  knock: { start: 520, end: 240, duration: 0.14, wave: "triangle" },
  rise: { start: 440, end: 1050, duration: 0.62, wave: "sine" },
} as const;

export type SoundTone = keyof typeof presets | "custom";
export const builtInTones = Object.keys(presets) as (keyof typeof presets)[];
export const defaultTones = {
  completion: "ping",
  failure: "drop",
  attention: "rise",
} as const;

// Keep the original completion keys so existing selections and files survive upgrades.
const unsaved = new Map<string, string>();

function readPreference(key: string) {
  try {
    return unsaved.get(key) ?? localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePreference(key: string, value: string) {
  stopPlayback();
  try {
    localStorage.setItem(key, value);
    unsaved.delete(key);
  } catch {
    unsaved.set(key, value);
  }
}

const enabledKey = "autonomics.agentSoundsEnabled";

export function areAgentSoundsEnabled() {
  return readPreference(enabledKey) !== "false";
}

export function setAgentSoundsEnabled(enabled: boolean) {
  writePreference(enabledKey, String(enabled));
}

export function getSoundLevel(event: SoundEvent): SoundLevel {
  const stored = readPreference(`autonomics.${event}Sound`);
  return soundLevels.find((level) => level === stored) ?? "medium";
}

export function setSoundLevel(event: SoundEvent, level: SoundLevel) {
  writePreference(`autonomics.${event}Sound`, level);
}

export function getSoundTone(event: SoundEvent): SoundTone {
  const stored = readPreference(`autonomics.${event}Tone`);
  return stored === "custom" ? stored : builtInTones.find((tone) => tone === stored) ?? defaultTones[event];
}

export function setSoundTone(event: SoundEvent, tone: SoundTone) {
  writePreference(`autonomics.${event}Tone`, tone);
}

const fileKey = (event: SoundEvent) => `autonomics.${event}Audio`;
export const getCustomSound = (event: SoundEvent) => get<File>(fileKey(event));
export const removeCustomSound = (event: SoundEvent) => del(fileKey(event));

export async function saveCustomSound(event: SoundEvent, file: File) {
  if (!file.size || file.size > 5 * 1024 * 1024) return false;
  try {
    const decoder = new OfflineAudioContext(1, 1, 44100);
    const buffer = await decoder.decodeAudioData(await file.arrayBuffer());
    if (!buffer.duration || buffer.duration > 10) return false;
  } catch {
    return false;
  }
  await set(fileKey(event), file);
  return true;
}

// A new alert or preview replaces the previous one, including pending decoding.
let activeAudio: AudioContext | undefined;

function stopPlayback(audio = activeAudio) {
  if (!audio || audio !== activeAudio) return;
  activeAudio = undefined;
  void audio.close();
}

function playPreset(audio: AudioContext, tone: keyof typeof presets, gain: number) {
  const preset = presets[tone];
  const source = audio.createOscillator();
  const envelope = audio.createGain();
  const now = audio.currentTime;
  source.type = preset.wave;
  source.frequency.setValueAtTime(preset.start, now);
  source.frequency.exponentialRampToValueAtTime(preset.end, now + preset.duration * 0.45);
  envelope.gain.setValueAtTime(0, now);
  envelope.gain.linearRampToValueAtTime(gain, now + 0.012);
  envelope.gain.exponentialRampToValueAtTime(0.0001, now + preset.duration);
  source.connect(envelope).connect(audio.destination);
  source.onended = () => stopPlayback(audio);
  source.start(now);
  source.stop(now + preset.duration + 0.01);
}

export async function playAgentSound(event: SoundEvent, level = getSoundLevel(event), tone = getSoundTone(event)) {
  if (!areAgentSoundsEnabled() || level === "off") return false;
  stopPlayback();
  try {
    const audio = new AudioContext();
    activeAudio = audio;
    if (audio.state === "suspended") {
      stopPlayback(audio);
      return false;
    }
    const gain = gainByLevel[level];
    if (tone !== "custom") {
      playPreset(audio, tone, gain);
      return true;
    }
    try {
      const file = await getCustomSound(event);
      if (!file) throw new Error("Missing custom sound");
      const source = audio.createBufferSource();
      source.buffer = await audio.decodeAudioData(await file.arrayBuffer());
      if (activeAudio !== audio) return true;
      const volume = audio.createGain();
      volume.gain.value = gain;
      source.connect(volume).connect(audio.destination);
      source.onended = () => stopPlayback(audio);
      source.start();
      return true;
    } catch {
      if (activeAudio !== audio) return true;
      // Keep task notifications audible if the local file becomes unavailable.
      playPreset(audio, defaultTones[event], gain);
      return false;
    }
  } catch {
    stopPlayback();
    return false;
  }
}

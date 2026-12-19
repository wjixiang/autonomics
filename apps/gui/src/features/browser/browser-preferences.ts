export const searchEngines = {
  google: { label: "Google", url: "https://www.google.com/search", parameter: "q" },
  bing: { label: "Bing", url: "https://www.bing.com/search", parameter: "q" },
  duckduckgo: { label: "DuckDuckGo", url: "https://duckduckgo.com/", parameter: "q" },
  baidu: { label: "百度", url: "https://www.baidu.com/s", parameter: "wd" },
} as const;

type BrowserPreferences = { homePage: string; searchEngine: keyof typeof searchEngines };
const key = "autonomics.browser.preferences";

export function parseBrowserAddress(input: string): string | null {
  const address = input.trim();
  if (!address || /\s/.test(address)) return null;
  const explicit = /^https?:\/\//i.test(address);
  const url = URL.parse(explicit ? address : `https://${address}`);
  if (!url || url.username || url.password) return null;
  if (!explicit && !url.hostname.includes(".") && !url.hostname.startsWith("[") && url.hostname !== "localhost") {
    return null;
  }
  return url.href;
}

export function readBrowserPreferences(): BrowserPreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    return {
      homePage: typeof saved?.homePage === "string" ? parseBrowserAddress(saved.homePage) ?? "" : "",
      searchEngine: Object.hasOwn(searchEngines, saved?.searchEngine) ? saved.searchEngine : "google",
    };
  } catch {
    return { homePage: "", searchEngine: "google" };
  }
}

export function saveBrowserPreferences(preferences: BrowserPreferences): void {
  localStorage.setItem(key, JSON.stringify(preferences));
}

export function resolveBrowserInput(input: string): string {
  const address = parseBrowserAddress(input);
  if (address) return address;
  if (/^(?:https?:|[a-z][a-z\d+.-]*:\/\/)/i.test(input)) return input;
  const engine = searchEngines[readBrowserPreferences().searchEngine];
  const url = new URL(engine.url);
  url.searchParams.set(engine.parameter, input);
  return url.href;
}

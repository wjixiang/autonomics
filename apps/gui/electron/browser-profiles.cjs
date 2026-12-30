const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const TEMPORARY_PROFILE = "temporary";
const PROFILE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function loadBrowserProfiles(file, { session, partitionPrefix = "scifleet", allowedPage, onDownload }) {
  const profiles = new Map([[TEMPORARY_PROFILE, { id: TEMPORARY_PROFILE, name: "" }]]);
  try {
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    for (const item of Array.isArray(saved) ? saved : []) {
      if (typeof item?.id === "string" && PROFILE_ID.test(item.id) && typeof item.name === "string" &&
          item.name.trim() && item.name.length <= 48) {
        profiles.set(item.id, { id: item.id, name: item.name });
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Could not read browser profiles:", error.message);
  }

  const sessions = new Map();
  let writes = Promise.resolve();
  return {
    list: () => [...profiles.values()],
    has: id => profiles.has(id),
    create(name) {
      const clean = typeof name === "string" ? name.trim() : "";
      if (!clean || clean.length > 48) throw new Error("Enter a profile name of up to 48 characters.");
      const write = writes.catch(() => {}).then(async () => {
        if (profiles.size >= 33) throw new Error("Too many browser profiles.");
        if ([...profiles.values()].some(profile => profile.name.toLowerCase() === clean.toLowerCase())) {
          throw new Error("A browser profile already has this name.");
        }
        const profile = { id: randomUUID(), name: clean };
        const temporaryFile = `${file}.${profile.id}.tmp`;
        const saved = [...profiles.values()].filter(entry => entry.id !== TEMPORARY_PROFILE);
        try {
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(temporaryFile, JSON.stringify([...saved, profile]), { mode: 0o600 });
          await fs.rename(temporaryFile, file);
        } finally {
          await fs.rm(temporaryFile, { force: true });
        }
        profiles.set(profile.id, profile);
        return profile;
      });
      writes = write;
      return write;
    },
    sessionFor(id) {
      if (!profiles.has(id)) throw new Error("Unknown browser profile.");
      if (sessions.has(id)) return sessions.get(id);
      const partition = id === TEMPORARY_PROFILE ? "scifleet-browser" : `persist:${partitionPrefix}-browser-${id}`;
      const guest = session.fromPartition(partition);
      guest.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      guest.setPermissionCheckHandler(() => false);
      guest.webRequest.onBeforeRequest((details, callback) => {
        const url = URL.parse(details.url);
        const network = url && ["http:", "https:", "ws:", "wss:"].includes(url.protocol);
        if (url?.protocol === "ws:") url.protocol = "http:";
        if (url?.protocol === "wss:") url.protocol = "https:";
        callback({ cancel: url?.protocol === "file:" || Boolean(network && !allowedPage(url.href)) });
      });
      guest.on("will-download", (event, item, contents) => onDownload(event, item, contents, id));
      sessions.set(id, guest);
      return guest;
    },
  };
}

module.exports = { loadBrowserProfiles, TEMPORARY_PROFILE };

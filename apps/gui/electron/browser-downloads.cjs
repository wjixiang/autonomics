const { randomUUID } = require("node:crypto");
const path = require("node:path");

function createBrowserDownloads({ allowedPage, canDownload, notify, onBlocked, showInFolder, downloadsDirectory }) {
  const downloads = new Map();
  const list = () => [...downloads.values()].reverse().map(entry => entry.status);
  return {
    list,
    hasActiveFor: contents => [...downloads.values()].some(entry => entry.item && entry.contentsId === contents.id),
    receive(event, item, contents, profileId) {
      if (!canDownload(contents, profileId, item) || !item.getURLChain().every(allowedPage)
          || !allowedPage(item.getURL()) || [...downloads.values()].filter(entry => entry.item).length >= 4) {
        event.preventDefault();
        onBlocked?.(contents, item);
        return;
      }
      const id = randomUUID();
      const basename = path.win32.basename(path.posix.basename(item.getFilename()));
      const filename = basename && basename !== "." && basename !== ".." ? basename : "download";
      // Let Electron prompt for a destination and handle confirmation on overwrite.
      item.setSaveDialogOptions({
        defaultPath: path.join(downloadsDirectory, filename),
        properties: ["showOverwriteConfirmation"],
      });
      const entry = {
        item, contentsId: contents.id, filePath: null,
        status: { id, filename, profileId, state: "progressing", received: 0, total: item.getTotalBytes() },
      };
      downloads.set(id, entry);
      item.on("updated", (_event, state) => {
        entry.status = { ...entry.status, state, received: item.getReceivedBytes(), total: item.getTotalBytes() };
        notify(list());
      });
      item.once("done", (_event, state) => {
        const filePath = item.getSavePath();
        entry.filePath = state === "completed" && path.isAbsolute(filePath) ? filePath : null;
        entry.status = {
          ...entry.status, state: state === "interrupted" ? "failed" : state,
          received: item.getReceivedBytes(), total: item.getTotalBytes(),
          filename: entry.filePath ? path.basename(entry.filePath) : filename,
        };
        entry.item = null;
        while (downloads.size > 24) {
          const oldestFinished = [...downloads].find(([, candidate]) => !candidate.item);
          if (!oldestFinished) break;
          downloads.delete(oldestFinished[0]);
        }
        notify(list());
      });
      notify(list());
    },
    command(action, id) {
      const entry = downloads.get(id);
      if (!entry) return list();
      if (action === "cancel") entry.item?.cancel();
      else if (action === "dismiss" && !entry.item) downloads.delete(id);
      else if (action === "reveal" && entry.filePath) showInFolder(entry.filePath);
      notify(list());
      return list();
    },
  };
}

module.exports = { createBrowserDownloads };

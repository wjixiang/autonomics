// Run before i18n and the workbench read their settings. Leave old keys for rollback.
try {
  const storage = window.localStorage;
  if (!storage.getItem("scifleet.migrated.v1")) {
    for (const key of Object.keys(storage)) {
      if (!/^autonomics[.:-]/.test(key)) continue;
      const next = key.replace(/^autonomics/, "scifleet");
      const value = storage.getItem(key);
      if (value !== null && storage.getItem(next) === null) storage.setItem(next, value);
    }
    storage.setItem("scifleet.migrated.v1", "1");
  }
} catch {
  // Storage can be disabled or full. The workbench can still start.
}

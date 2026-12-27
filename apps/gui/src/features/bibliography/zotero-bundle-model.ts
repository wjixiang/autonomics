import i18next from "i18next";

export type ZoteroObject = Record<string, unknown>;
export type ZoteroChild = { annotations?: ZoteroChild[]; repaired?: boolean; key: string; data: ZoteroObject };
export type ZoteroRecord = {
  source: unknown;
  index: number;
  key: string;
  aliases: string[];
  notes: ZoteroChild[];
  attachments: ZoteroChild[];
  collections: string[];
};
export type ZoteroCollection = { key: string; name: string; parent: string | null; items: string[] };
export type ZoteroBundle = {
  standaloneNotes: ZoteroChild[];
  unmatched: ZoteroChild[];
  records: ZoteroRecord[];
  collections: ZoteroCollection[];
  warnings: string[];
};
const object = (value: unknown): ZoteroObject =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as ZoteroObject) : {};
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";
const data = (value: unknown): ZoteroObject => {
  const raw = object(value);
  return raw.data ? object(raw.data) : raw;
};
function aliases(value: unknown): string[] {
  const raw = object(value),
    item = data(value);
  return [...new Set([raw.key, item.key, item.itemKey, item.itemID, item.id, item.uri].map(text).filter(Boolean))];
}
/** Never resolves an exported path against the server or host filesystem. */
export function safeBundlePath(path: string): string | null {
  const normalized = path.replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[a-z][a-z\d+.-]*:/i.test(normalized) ||
    normalized.split("/").some((part) => part === ".." || part === "")
  )
    return null;
  return (
    normalized
      .split("/")
      .filter((part) => part !== ".")
      .join("/") || null
  );
}
export function matchBundleFile<T extends { name: string; webkitRelativePath?: string }>(
  path: string,
  files: readonly T[],
): T | null {
  const expected = safeBundlePath(path);
  if (!expected) return null;
  const matches = files.filter((file) => {
    const actual = safeBundlePath(file.webkitRelativePath || file.name);
    return actual === expected || (file.webkitRelativePath && actual?.split("/").slice(1).join("/") === expected);
  });
  if (matches.length > 1) throw new Error(i18next.t("bibliography:zoteroModel.ambiguousPath", { path }));
  return matches[0] || null;
}
export function parseZoteroBundle(contents: string): ZoteroBundle {
  return buildZoteroBundle(JSON.parse(contents));
}
export function buildZoteroBundle(raw: unknown): ZoteroBundle {
  const root = object(raw);
  const items = Array.isArray(raw) ? raw : array(root.items);
  if (!items.length) throw new Error(i18next.t("bibliography:zoteroModel.expectedItems"));
  const standaloneNotes: ZoteroChild[] = [];
  const unmatched: ZoteroChild[] = [];
  const warnings: string[] = [],
    records: ZoteroRecord[] = [],
    byAlias = new Map<string, ZoteroRecord>();
  for (const value of items) {
    const item = data(value);
    if (["note", "attachment", "annotation"].includes(text(item.itemType))) continue;
    const names = aliases(value),
      key = names[0] || `record-${records.length}`;
    const child = (value: unknown, index: number, kind: string): ZoteroChild => ({
      key: aliases(value)[0] || `${key}:${kind}:${index}`,
      data: data(value),
    });
    const record: ZoteroRecord = {
      source: value,
      index: records.length,
      key,
      aliases: names,
      collections: array(item.collections).map(text).filter(Boolean),
      notes: array(item.notes).map((value, index) =>
        child(typeof value === "string" ? { note: value } : value, index, "note"),
      ),
      attachments: array(item.attachments).map((value, index) => child(value, index, "attachment")),
    };
    records.push(record);
    for (const alias of names) {
      if (byAlias.has(alias)) throw new Error(i18next.t("bibliography:zoteroModel.duplicateItem", { alias }));
      byAlias.set(alias, record);
    }
  }
  for (const [sourceIndex, value] of items.entries()) {
    const item = data(value),
      kind = text(item.itemType);
    if (!["note", "attachment", "annotation"].includes(kind)) continue;
    if (kind === "annotation") continue;
    if (kind === "note" && !text(item.parentItem || item.parentKey) && typeof item.note === "string") {
      standaloneNotes.push({ key: aliases(value)[0] || "", data: item });
      continue;
    }
    const parent = byAlias.get(text(item.parentItem || item.parentKey));
    if (!parent) {
      unmatched.push({ key: aliases(value)[0] || `unmatched-${unmatched.length}`, data: item });
      warnings.push(i18next.t("bibliography:zoteroModel.unattachedWarning", { kind }));
      continue;
    }
    parent[kind === "note" ? "notes" : "attachments"].push({
      key: aliases(value)[0] || `${parent.key}:${kind}:row-${sourceIndex}`,
      data: item,
    });
  }
  const parents = new Map<string, ZoteroChild>();
  for (const record of records) {
    for (const file of record.attachments) {
      file.annotations = array(file.data.annotations).map((value, i) => ({
        key: aliases(value)[0] || `${file.key}:annotation:${i}`,
        data: data(value),
      }));
      for (const key of new Set([file.key, ...aliases(file.data)])) {
        if (parents.has(key)) throw new Error(i18next.t("bibliography:zoteroModel.duplicateItem", { alias: key }));
        parents.set(key, file);
      }
    }
  }
  for (const [sourceIndex, value] of items.entries()) {
    const item = data(value);
    if (item.itemType !== "annotation") continue;
    const parent = parents.get(text(item.parentItem || item.parentKey));
    const child = {
      key: aliases(value)[0] || `${parent?.key ?? "unmatched"}:annotation:row-${sourceIndex}`,
      data: item,
    };
    if (parent) parent.annotations!.push(child);
    else {
      unmatched.push(child);
      warnings.push(i18next.t("bibliography:zoteroModel.annotationWarning"));
    }
  }
  const collections: ZoteroCollection[] = [];
  const collectionKeys = new Set<string>();
  const addCollection = (rawValue: unknown, fallback: string, parent: string | null, depth = 0) => {
    if (depth > 64) throw new Error(i18next.t("bibliography:zoteroModel.hierarchyLimit"));
    const item = data(rawValue),
      key = aliases(rawValue)[0] || fallback;
    const children = array(item.children),
      name = text(item.name);
    if (!name.trim()) {
      warnings.push(i18next.t("bibliography:zoteroModel.unnamedCollection", { key }));
      return;
    }
    if (collectionKeys.has(key))
      throw new Error(i18next.t("bibliography:zoteroModel.duplicateCollection", { key }));
    collectionKeys.add(key);
    const itemRefs = array(item.items).map((value) =>
      typeof value === "object" ? text(object(value).id || object(value).key) : text(value),
    );
    itemRefs.push(
      ...children
        .filter((value) => text(object(value).type) === "item")
        .map((value) => text(object(value).id || object(value).key)),
    );
    collections.push({
      key,
      name,
      parent: text(item.parentCollection) || parent,
      items: itemRefs.filter(Boolean),
    });
    children
      .filter((value) => text(object(value).type) !== "item")
      .forEach((value, index) => addCollection(value, `${key}/${index}`, key, depth + 1));
  };
  const sourceCollections = root.collections;
  if (Array.isArray(sourceCollections))
    sourceCollections.forEach((value, index) => addCollection(value, `collection-${index}`, null));
  else for (const [key, value] of Object.entries(object(sourceCollections))) addCollection(value, key, null);
  const keys = new Map(collections.map((collection) => [collection.key, collection]));
  for (const collection of collections) {
    if (collection.parent && !keys.has(collection.parent))
      throw new Error(i18next.t("bibliography:zoteroModel.missingParent", { key: collection.parent }));
    const visited = new Set<string>();
    let current: ZoteroCollection | undefined = collection;
    while (current) {
      if (visited.size > 64) throw new Error(i18next.t("bibliography:zoteroModel.hierarchyLimit"));
      if (visited.has(current.key)) throw new Error(i18next.t("bibliography:zoteroModel.cycle"));
      visited.add(current.key);
      current = current.parent ? keys.get(current.parent) : undefined;
    }
  }
  for (const record of records)
    for (const key of record.collections)
      if (!keys.has(key)) warnings.push(i18next.t("bibliography:zoteroModel.unsuppliedCollection", { key }));

  return { standaloneNotes, unmatched, records, collections, warnings: [...new Set(warnings)] };
}

/** Resolve a broken parent explicitly without rewriting the archived source. */
export function repairZoteroParent(plan: ZoteroBundle, childKey: string, parentKey: string): ZoteroBundle | null {
  const child = plan.unmatched.find((item) => item.key === childKey);
  const parent = plan.records.find((record) => record.key === parentKey || record.aliases.includes(parentKey));
  if (!child || !parent || !["note", "attachment"].includes(text(child.data.itemType))) return null;
  const repaired = { ...child, repaired: true };
  let unmatched = plan.unmatched.filter((item) => item !== child);
  if (child.data.itemType === "attachment") {
    const attachmentAliases = new Set([child.key, ...aliases(child.data)]);
    const related = unmatched.filter((item) => item.data.itemType === "annotation"
      && attachmentAliases.has(text(item.data.parentItem || item.data.parentKey)));
    const embedded = array(child.data.annotations).map((item, index) => ({
      key: aliases(item)[0] || `${child.key}:annotation:${index}`,
      data: data(item),
    }));
    repaired.annotations = [...new Map([...embedded, ...related].map((item) => [item.key, item])).values()];
    unmatched = unmatched.filter((item) => !related.includes(item));
  }
  return {
    ...plan,
    unmatched,
    records: plan.records.map((record) => record !== parent ? record : child.data.itemType === "note"
      ? { ...record, notes: [...record.notes, repaired] }
      : { ...record, attachments: [...record.attachments, repaired] }),
  };
}

export function zoteroMetadataWarnings(
  records: Array<{ article?: { title?: string }; warnings?: string[] }>,
): string[] {
  return [
    ...new Set(
      records.flatMap((record, index) =>
        (record.warnings || []).map((warning) => `${record.article?.title || `Record ${index + 1}`}: ${warning}`),
      ),
    ),
  ];
}

// Keep both the decoded JSON and its escaped request envelope bounded.
// Never split a single source object or reorder children relative to their parent.
export function metadataBatches(plan: ZoteroBundle) {
  const batches: { offset: number; count: number; contents: string }[] = [];
  let items: string[] = [],
    bytes = 2,
    offset = 0;
  const encoder = new TextEncoder();
  const flush = () => {
    if (!items.length) return;
    batches.push({ offset, count: items.length, contents: `[${items.join(",")}]` });
    offset += items.length;
    items = [];
    bytes = 2;
  };
  for (const record of plan.records) {
    // Child objects supplied as separate top-level records must also round trip.
    const item = JSON.stringify({
      ...data(record.source),
      key: record.aliases[0],
      notes: record.notes.map((n) => ({ ...n.data, key: n.key })),
      attachments: record.attachments.map((a) => ({
        ...a.data,
        key: a.key,
        annotations: a.annotations?.map((n) => ({ ...n.data, key: n.key })),
      })),
    });
    const size = encoder.encode(item).length;
    if (size + 2 > 8 * 1024 * 1024)
      throw new Error(`${record.key}: ${i18next.t("bibliography:zoteroModel.itemTooLarge")}`);
    if (items.length >= 2000 || bytes + size + 1 > 8 * 1024 * 1024) flush();
    items.push(item);
    bytes += size + 1;
  }
  flush();
  if (!batches.length && !plan.standaloneNotes.length)
    throw new Error(i18next.t("bibliography:zoteroModel.expectedItems"));
  return batches;
}

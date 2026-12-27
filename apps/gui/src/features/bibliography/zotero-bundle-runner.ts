import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sourceDigest, streamBatches } from "./zotero-stream";
import { annotationPages, normalizeBoxes } from "./zotero-geometry";
import i18next from "i18next";
import type { MigrationAttachmentOptions } from "./zotero-chunk-upload";
import { openMigrationJournal } from "./zotero-migration-journal";
import { matchBundleFile, zoteroMetadataWarnings, type ZoteroBundle } from "./zotero-bundle-model";

type PreviewRow = { index: number; duplicate_id: string | null; article: { id: string } };
type Request = (method: string, path: string, body?: unknown, options?: { migration?: string }) => Promise<any>;
type Upload = (id: string, file: File, options: MigrationAttachmentOptions) => Promise<any>;
export type BundleReport = {
  sourceHash: string;
  counts: Record<string, Record<string, number>>;
  sourceLibrary: string;
  paused: boolean;
  unmatched: ZoteroBundle["unmatched"];
  mappings: { type: string; key: string; target?: string; status: string; reason?: string }[];
  articles: number;
  collections: number;
  notes: number;
  attachments: number;
  skipped: number;
  errors: string[];
  warnings: string[];
};
export async function migrateZoteroBundle({
  contents,
  plan,
  files,
  sourceLabel,
  request,
  upload,
  openPdf,
  noteText,
  progress,
  shouldPause,
  persistProgress = false,
}: {
  contents: string | Blob;
  plan: ZoteroBundle;
  files: File[];
  sourceLabel: string;
  request: Request;
  upload: Upload;
  persistProgress?: boolean;
  shouldPause?: () => boolean;
  openPdf?: (file: File) => Promise<{ view(page: number): Promise<number[]>; close(): Promise<void> }>;
  noteText: (html: string) => string;
  progress: (message: string) => void;
}): Promise<BundleReport> {
  const report: BundleReport = {
    counts: {},
    paused: false,
    sourceLibrary: sourceLabel.trim(),
    sourceHash: "",
    unmatched: plan.unmatched,
    mappings: [],
    articles: 0,
    collections: 0,
    notes: 0,
    attachments: 0,
    skipped: 0,
    errors: [],
    warnings: [...plan.warnings],
  };
  const digest = async (value: string | ArrayBuffer) =>
    Array.from(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", typeof value === "string" ? new TextEncoder().encode(value) : value),
      ),
    )
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  const scope = (await digest(sourceLabel.trim())).slice(0, 16);
  progress(i18next.t("bibliography:zoteroRunner.importingMetadata"));
  report.sourceHash = await sourceDigest(contents);
  const journal = persistProgress
    ? await openMigrationJournal(request, report.sourceLibrary, report.sourceHash, contents)
    : undefined;
  const checkpoint = journal?.checkpoint;
  const send: Request = (method, path, body) => request(method, path, body, { migration: journal?.fence });
  for (const object of plan.unmatched) {
    report.mappings.push({
      type: String(object.data.itemType),
      key: object.key,
      status: "skipped",
      reason: "unmatched-parent",
    });
    report.skipped++;
  }
  const standalone = plan.standaloneNotes.map((note, index) => ({
    ...note,
    key: note.key || `${report.sourceHash}:note:${index}`,
  }));
  const recordsByAlias = new Map(
    plan.records.flatMap((record) => record.aliases.map((alias) => [alias, record] as const)),
  );
  const memberships = new Map(plan.records.map((record) => [record, new Set(record.collections)]));
  const unmatchedEdges = new Map<string, { type: string; key: string }>();
  for (const collection of plan.collections) {
    for (const alias of collection.items) {
      const record = recordsByAlias.get(alias);
      if (record) memberships.get(record)!.add(collection.key);
      else {
        const key = JSON.stringify([alias, collection.key]);
        unmatchedEdges.set(key, { type: "membership", key });
      }
    }
  }
  const membershipEdges = new Map(
    plan.records.map((record) => [
      record,
      [...memberships.get(record)!].map((collection) => ({
        collection,
        type: "membership",
        key: JSON.stringify([record.key, collection]),
      })),
    ]),
  );
  for (const edge of unmatchedEdges.values()) {
    report.mappings.push({ ...edge, status: "skipped", reason: "unmatched-member" });
    report.skipped++;
  }
  const inventory = [
    ...unmatchedEdges.values(),
    ...[...membershipEdges.values()].flat(),
    ...standalone.map((note) => ({ type: "standalone-note", key: note.key })),
    ...plan.collections.map((c) => ({ type: "collection", key: c.key })),
    ...plan.records.flatMap((record) => [
      { type: "article", key: record.key },
      ...record.notes.map((note) => ({ type: "note", key: note.key })),
      ...record.attachments.flatMap((file) => [
        { type: "attachment", key: file.key },
        ...(file.annotations || []).map((a) => ({ type: "annotation", key: a.key })),
      ]),
    ]),
    ...plan.unmatched.map((item) => ({ type: String(item.data.itemType), key: item.key })),
  ];
  const finish = async () => {
    const token = (item: { type: string; key: string }) => JSON.stringify([item.type, item.key]);
    const remaining = new Map<string, number>();
    for (const item of report.mappings) remaining.set(token(item), (remaining.get(token(item)) ?? 0) + 1);
    for (const item of inventory) {
      const n = remaining.get(token(item)) ?? 0;
      if (n) remaining.set(token(item), n - 1);
      else
        report.mappings.push({
          ...item,
          status: report.paused ? "pending" : "failed",
          reason: "dependency-incomplete",
        });
    }
    for (const item of report.mappings) {
      const counts = (report.counts[item.type] ??= {});
      counts[item.status] = (counts[item.status] ?? 0) + 1;
    }
    if ([...remaining.values()].some((n) => n > 0))
      report.errors.push(i18next.t("bibliography:zoteroRunner.mappingFailed"));
    report.warnings = [...new Set(report.warnings)];
    try {
      await checkpoint?.(report, report.paused ? "paused" : report.errors.length ? "failed" : "complete");
    } catch (error) {
      report.errors.push(String(error));
    }
    return report;
  };
  try {
    const ids = new Map<number, string>();
    for await (const batch of streamBatches(plan, contents)) {
      await checkpoint?.(report, "running");
      if (shouldPause?.()) {
        report.paused = true;
        return finish();
      }
      const input = { format: "zotero_json", source_library: sourceLabel.trim(), contents: batch.contents };
      const before = await send("POST", "/bib/import/preview", input);
      if (before.records.length !== batch.count)
        throw new Error(i18next.t("bibliography:zoteroRunner.mappingFailed"));
      const selected_indices = (before.records as PreviewRow[])
        .filter((row) => !row.duplicate_id)
        .map((row) => row.index);
      const committed = selected_indices.length
        ? await send("POST", "/bib/import/commit", { ...input, selected_indices })
        : { imported_ids: [] };
      report.articles += committed.imported_ids.length;
      const created = new Set<string>(committed.imported_ids);
      const preview = selected_indices.length ? await send("POST", "/bib/import/preview", input) : before;
      report.warnings.push(...zoteroMetadataWarnings(preview.records));
      for (const row of preview.records as PreviewRow[]) {
        const index = batch.offset + row.index;
        if (!row.duplicate_id || row.index < 0 || row.index >= batch.count || ids.has(index))
          throw new Error(i18next.t("bibliography:zoteroRunner.mappingFailed"));
        ids.set(index, row.duplicate_id);
        report.mappings.push({
          type: "article",
          key: plan.records[index].key,
          target: row.duplicate_id,
          status: created.delete(row.duplicate_id) ? "created" : "reused",
        });
      }
    }
    if (ids.size !== plan.records.length) throw new Error(i18next.t("bibliography:zoteroRunner.mappingFailed"));
    for (const note of standalone) {
      await checkpoint?.(report, "running");
      if (shouldPause?.()) {
        report.paused = true;
        return finish();
      }
      try {
        const result = await send("POST", "/bib/import/zotero-notes", {
          source_library: sourceLabel.trim(),
          source_key: note.key,
          plain: noteText(String(note.data.note)),
          original: note.data,
        });
        if (!result.key) throw new Error(i18next.t("bibliography:zoteroRunner.mappingFailed"));
        report.mappings.push({
          type: "standalone-note",
          key: note.key,
          target: result.key,
          status: result.created ? "created" : "reused",
        });
        if (result.created) report.notes++;
        else report.skipped++;
      } catch (error) {
        report.errors.push(`Note ${note.key}: ${String(error)}`);
        report.mappings.push({ type: "standalone-note", key: note.key, status: "failed", reason: String(error) });
      }
    }
    if (!plan.records.length && !plan.collections.length) return finish();
    const existingCollections = (await send("GET", "/bib/collections")).collections as Array<{
      id: string;
      description?: string;
      deleted?: boolean;
    }>;
    const collectionIds = new Map<string, string>();
    const pending = [...plan.collections];
    while (pending.length) {
      await checkpoint?.(report, "running");
      if (shouldPause?.()) {
        report.paused = true;
        return finish();
      }
      const next = pending.findIndex((collection) => !collection.parent || collectionIds.has(collection.parent));
      if (next < 0) {
        report.errors.push(i18next.t("bibliography:zoteroRunner.childCollectionFailed"));
        break;
      }
      const [collection] = pending.splice(next, 1);
      progress(i18next.t("bibliography:zoteroRunner.restoringCollection", { name: collection.name }));
      try {
        const marker = `Zotero import ${scope}:${await digest(collection.key)}`;
        const matches = existingCollections.filter((value) => value.description === marker && !value.deleted);
        if (matches.length > 1)
          throw new Error(
            i18next.t("bibliography:zoteroRunner.duplicateCollectionMatch", { name: collection.name }),
          );
        const stored =
          matches[0] ||
          (
            await send("POST", "/bib/collections", {
              name: collection.name,
              parent_id: collection.parent ? collectionIds.get(collection.parent) : null,
              description: marker,
            })
          ).collection;
        report.mappings.push({
          type: "collection",
          key: collection.key,
          target: stored.id,
          status: matches.length ? "reused" : "created",
        });
        collectionIds.set(collection.key, stored.id);
        if (!matches.length) report.collections++;
      } catch (error) {
        report.errors.push(`${collection.name}: ${String(error)}`);
      }
    }
    for (const record of plan.records) {
      await checkpoint?.(report, "running");
      if (shouldPause?.()) {
        report.paused = true;
        return finish();
      }
      const articleId = ids.get(record.index)!;
      const path = `/bib/articles/${encodeURIComponent(articleId)}`;
      progress(
        i18next.t("bibliography:zoteroRunner.restoringNotes", {
          current: record.index + 1,
          total: plan.records.length,
        }),
      );

      for (const { collection: key, ...edge } of membershipEdges.get(record)!) {
        try {
          const collection = collectionIds.get(key);
          if (!collection) throw new Error(i18next.t("bibliography:zoteroModel.unsuppliedCollection", { key }));
          const result = await send("POST", `/bib/collections/${encodeURIComponent(collection)}/articles`, {
            article_id: articleId,
          });
          report.mappings.push({
            ...edge,
            status: result?.inserted === false ? "reused" : "created",
            target: articleId,
          });
        } catch (error) {
          report.errors.push(`Membership ${key}: ${String(error)}`);
        }
      }
      if (!record.notes.length && !record.attachments.length) continue;
      let detail: any;
      try {
        detail = await send("GET", path);
      } catch (error) {
        report.errors.push(`${record.key}: ${String(error)}`);
        continue;
      }
      const notes: Array<{ id: string; content: string; tags?: string[] }> = detail.annotations || [];
      for (const note of record.notes) {
        const raw = typeof note.data.note === "string" ? note.data.note : "";
        const content = noteText(raw).trim();
        if (journal) {
          try {
            const marker = `zotero-note:${scope}:${(await digest(note.key)).slice(0, 32)}`;
            const legacy = notes.find((value) => value.tags?.includes(marker));
            if (legacy) {
              report.mappings.push({
                type: "note",
                key: note.key,
                target: legacy.id,
                status: "degraded",
                reason: "legacy-note-projection",
              });
              if (legacy.content !== content)
                report.warnings.push(i18next.t("bibliography:zoteroRunner.noteDiffers", { key: note.key }));
              continue;
            }
            const original = { ...note.data, itemType: "note", note: raw };
            const saved = await send("POST", "/bib/import/zotero-notes", {
              source_library: sourceLabel.trim(),
              source_key: note.key,
              article_id: articleId,
              plain: content,
              original,
            });
            if (!saved.key) throw new Error(i18next.t("bibliography:zoteroRunner.mappingFailed"));
            report.mappings.push({
              type: "note",
              key: note.key,
              target: saved.key,
              status: saved.created ? "created" : "reused",
            });
            if (saved.created) report.notes++;
            else report.skipped++;
          } catch (error) {
            report.mappings.push({ type: "note", key: note.key, status: "failed", reason: String(error) });
            report.errors.push(`Note ${note.key}: ${String(error)}`);
          }
          continue;
        }
        if (!content) {
          report.mappings.push({ type: "note", key: note.key, status: "skipped", reason: "empty-text" });
          report.skipped++;
          continue;
        }
        try {
          const marker = `zotero-note:${scope}:${(await digest(note.key)).slice(0, 32)}`;
          const previous = notes.find((value) => value.tags?.includes(marker));
          if (previous) {
            report.mappings.push({ type: "note", key: note.key, target: previous.id, status: "reused" });
            if (previous.content !== content)
              report.warnings.push(i18next.t("bibliography:zoteroRunner.noteDiffers", { key: note.key }));
            report.skipped++;
            continue;
          }
          const saved = (await send("POST", `${path}/annotations`, { kind: "comment", content, tags: [marker] }))
            .annotation;
          // Compatibility for older servers that ignored tags at creation.
          if (!saved.tags?.includes(marker))
            await send("PATCH", `/bib/annotations/${encodeURIComponent(saved.id)}`, { tags: [marker] });
          notes.push({ ...saved, tags: [marker] });
          report.notes++;
          report.mappings.push({
            type: "note",
            key: note.key,
            target: saved.id,
            status: "degraded",
            reason: "plain-text",
          });
        } catch (error) {
          report.mappings.push({ type: "note", key: note.key, status: "failed", reason: String(error) });
          report.errors.push(`Note ${note.key}: ${String(error)}`);
        }
      }
      const stored = new Map<string, string>();
      for (const item of detail.attachments || [])
        if (item.storage_hash) stored.set(item.storage_hash, item.key || item.storage_hash);
      const hashesByKey = new Map<string, string>();
      for (const item of detail.attachments || []) {
        if (item.key && item.storage_hash) hashesByKey.set(item.key, item.storage_hash);
      }
      let hasPreferred = Boolean(detail.fulltext);
      for (const attachment of record.attachments) {
        const sourcePath = typeof attachment.data.path === "string" ? attachment.data.path : "";
        const children = attachment.annotations || [];
        let file: File | null = null;
        let target: string | undefined;
        try {
          file = matchBundleFile(sourcePath, files);
          if (!file || file.size > 255 * 1024 * 1024) {
            const reason = file
              ? i18next.t("bibliography:zoteroRunner.attachmentTooLarge", { name: file.name })
              : i18next.t("bibliography:zoteroRunner.attachmentMissing", { name: sourcePath || attachment.key });
            report.mappings.push({ type: "attachment", key: attachment.key, status: "skipped", reason });
            report.warnings.push(reason);
            report.skipped++;
          } else {
            const hash = await fileDigest(file);
            if (attachment.data.autonomicsHash && attachment.data.autonomicsHash !== hash)
              throw new Error(i18next.t("bibliography:zoteroRunner.hashMismatch"));
            const migrationKey = persistProgress
              ? `zt-${await digest(JSON.stringify([scope, attachment.repaired ? null : record.key, attachment.key]))}`
              : undefined;
            if (migrationKey && hashesByKey.has(migrationKey)) {
              if (hashesByKey.get(migrationKey) !== hash)
                throw new Error(i18next.t("bibliography:zoteroRunner.hashMismatch"));
              target = migrationKey;
            } else if (!migrationKey) {
              target = stored.get(hash);
            }
            const reused = Boolean(target);
            if (!target) {
              const result = await upload(articleId, file, {
                preferred: !hasPreferred,
                migrationKey,
                migration: journal?.fence,
                sourceDigest: migrationKey ? hash : undefined,
                title: typeof attachment.data.title === "string" ? attachment.data.title : undefined,
              });
              if (result?.attachment?.storage_hash && result.attachment.storage_hash !== hash)
                throw new Error(i18next.t("bibliography:zoteroRunner.hashMismatch"));
              target = String(result?.attachment?.key || hash);
              stored.set(hash, target);
              hashesByKey.set(target, hash);
              hasPreferred = true;
              report.attachments++;
            } else report.skipped++;
            report.mappings.push({
              type: "attachment",
              key: attachment.key,
              target,
              status: reused ? "reused" : "created",
            });
          }
        } catch (error) {
          report.mappings.push({
            type: "attachment",
            key: attachment.key,
            status: "failed",
            reason: String(error),
          });
          report.errors.push(`Attachment ${sourcePath || attachment.key}: ${String(error)}`);
        }
        if (!children.length) continue;
        let pdf: Awaited<ReturnType<NonNullable<typeof openPdf>>> | undefined;
        try {
          for (const child of children) {
            const ids: string[] = [];
            try {
              const data = child.data;
              const kind = data.annotationType;
              const content = String(
                kind === "note" ? (data.annotationComment ?? "") : kind === "image" ? "Region" : (data.annotationText ?? ""),
              ).trim();
              if (!file || !target || !openPdf || !content || !["highlight", "underline", "image", "note"].includes(String(kind))) {
                report.mappings.push({
                  type: "annotation",
                  key: child.key,
                  status: "skipped",
                  reason: "unavailable-or-unsupported",
                });
                report.skipped++;
                report.warnings.push(i18next.t("bibliography:zoteroModel.annotationWarning"));
                continue;
              }
              pdf ??= await openPdf(file);
              let created = false;
              for (const { page, boxes } of annotationPages(data)) {
                const marker = `zotero-annotation:${scope}:${await digest(JSON.stringify([attachment.key, child.key, page, target]))}`;
                const previous = notes.find((note) => note.tags?.includes(marker));
                if (previous) {
                  ids.push(previous.id);
                  continue;
                }
                let rects = normalizeBoxes(boxes, await pdf.view(page));
                const exact = data.autonomicsRects;
                if (Array.isArray(exact) && attachment.data.autonomicsHash) {
                  if (
                    exact.length !== rects.length ||
                    rects.some((r, i) =>
                      (["left", "top", "width", "height"] as const).some(
                        (k) => !Number.isFinite(exact[i]?.[k]) || Math.abs(r[k] - exact[i][k]) > 1e-12,
                      ),
                    )
                  )
                    throw new Error("Inconsistent PDF coordinates");
                  rects = exact.map(({ left, top, width, height }) => ({
                    left,
                    top,
                    width,
                    height,
                    space: "pdf",
                  }));
                }
                const tags = Array.isArray(data.tags)
                  ? data.tags.map((t) => (typeof t === "string" ? t : t?.tag)).filter((t) => typeof t === "string")
                  : [];
                const { annotation } = await send(
                  "POST",
                  `${path}/attachments/${encodeURIComponent(target)}/annotations`,
                  {
                    kind: kind === "note" ? "comment" : kind === "image" ? "area" : kind,
                    content,
                    rects,
                    page,
                    tags: [marker, ...tags],
                    color: data.annotationColor,
                    comment: kind !== "note" ? data.annotationComment : undefined,
                  },
                );
                if (!annotation.tags?.includes(marker))
                  throw new Error("Server lacks annotation provenance support");
                ids.push(annotation.id);
                notes.push(annotation);
                created = true;
              }
              report.mappings.push({
                type: "annotation",
                key: child.key,
                target: ids.join(","),
                status: created ? "created" : "reused",
              });
            } catch (error) {
              report.mappings.push({
                type: "annotation",
                key: child.key,
                target: ids.join(","),
                status: "failed",
                reason: String(error),
              });
              report.errors.push(`Annotation ${child.key}: ${String(error)}`);
            }
          }
        } finally {
          await pdf?.close();
        }
      }
    }
  } catch (error) {
    report.errors.push(String(error));
  }
  return finish();
}

export function migrationCsv(report: BundleReport) {
  const quote = (value = "") => {
    const safe = /^[\s]*[=+@-]/.test(value) ? "'" + value : value;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  return [
    "type,key,target,status,reason",
    ...report.mappings.map((row) => [row.type, row.key, row.target, row.status, row.reason].map(quote).join(",")),
  ].join("\r\n");
}

async function fileDigest(file: File) {
  const hash = sha256.create();
  for (let i = 0; i < file.size; i += 1048576)
    hash.update(new Uint8Array(await file.slice(i, i + 1048576).arrayBuffer()));
  return bytesToHex(hash.digest());
}

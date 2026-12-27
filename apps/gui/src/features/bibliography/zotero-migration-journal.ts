import { sourceChunks } from "./zotero-stream";
import type { BundleReport } from "./zotero-bundle-runner";

type Position = { generation: number; sequence: number };
type Request = (method: "POST", path: string, body: unknown) => Promise<Position>;
export type MigrationState = "running" | "paused" | "failed" | "complete";

export async function openMigrationJournal(
  request: Request,
  source_library: string,
  source_hash: string,
  contents: string | Blob,
) {
  const identity = { source_library, source_hash };
  const path = "/bib/import/zotero-migration";
  let position = await request("POST", path, identity);
  let count = 0;

  const source = { ...identity, generation: position.generation };
  for await (const chunk of sourceChunks(contents)) {
    await request("POST", "/bib/import/zotero-source", { ...source, index: count++, contents: chunk });
  }
  await request("POST", "/bib/import/zotero-source", { ...source, count });
  let saved = 0;

  const fence = JSON.stringify(source).replace(
    /[^\x00-\x7f]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  const checkpoint = async (report: BundleReport, state: MigrationState) => {
    // Stable object IDs and hashes are rechecked on restart. Save newly
    // observed mappings in small chunks, without storing note contents.
    while (saved < report.mappings.length) {
      const mappings = report.mappings.slice(saved, saved + 12).map((row) => ({
        ...row,
        key: row.key.slice(0, 1024),
        reason: row.reason?.slice(0, 320),
        target: row.target?.slice(0, 1024),
      }));
      position = await request("POST", path, {
        ...identity,
        ...position,
        state: "running",
        payload: { mappings },
      });
      saved += mappings.length;
    }
    if (state !== "running") {
      position = await request("POST", path, {
        ...identity,
        ...position,
        state,
        payload: { counts: report.counts, errors: report.errors.length },
      });
    }
  };
  return { checkpoint, fence };
}

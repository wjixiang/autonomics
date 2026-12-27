const CHUNK_BYTES = 8 * 1024 * 1024;

export type MigrationAttachmentOptions = {
  preferred: boolean;
  title?: string;
  migrationKey?: string;
  migration?: string;
  sourceDigest?: string;
};

export async function uploadMigrationChunks(
  path: string,
  file: File,
  options: MigrationAttachmentOptions,
  fetcher = fetch,
) {
  if (!options.migrationKey || !options.sourceDigest) throw new Error("Missing migration attachment identity");
  const query = new URLSearchParams({ digest: options.sourceDigest });
  const send = async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (options.migration) headers.set("x-zotero-migration", options.migration);
    const response = await fetcher(url, { credentials: "same-origin", ...init, headers });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error || `Attachment request failed (${response.status})`);
    return data;
  };
  const { present } = await send(`${path}?${query}`);
  const saved = new Set<number>(present);
  for (let offset = 0, index = 0; offset < file.size; offset += CHUNK_BYTES, index++) {
    if (saved.has(index)) continue;
    query.set("index", String(index));
    await send(`${path}?${query}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: file.slice(offset, offset + CHUNK_BYTES),
    });
  }
  return send(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      digest: options.sourceDigest,
      size: file.size,
      filename: file.name,
      title: options.title,
      preferred: options.preferred,
    }),
  });
}

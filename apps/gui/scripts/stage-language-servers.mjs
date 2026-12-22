import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { unzipSync } from "fflate";
import releases from "../../../crates/gateway/language-server-releases.json" with { type: "json" };

const targets = {
  "linux-x64": "x86_64-unknown-linux-gnu",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
};

const maxBinaryBytes = 100 * 1024 * 1024;

async function fetchVerified({ url, sha256 }) {
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error(`Download failed for ${url} (HTTP ${response.status})`);
  const chunks = [];
  let size = 0;
  const hash = createHash("sha256");
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBinaryBytes) throw new Error(`Language server download exceeds its size limit: ${url}`);
    hash.update(chunk);
    chunks.push(chunk);
  }
  if (hash.digest("hex") !== sha256) throw new Error(`Checksum mismatch for ${url}`);
  return Buffer.concat(chunks, size);
}

export async function stageBundledLanguageServers(directory) {
  const [release] = releases["rust-analyzer"];
  const artifact = release.artifacts[targets[`${process.platform}-${process.arch}`]];
  if (!artifact) throw new Error("No bundled rust-analyzer release for this desktop target");
  const archived = await fetchVerified(artifact);
  const bytes = artifact.encoding === "gzip_binary"
    ? gunzipSync(archived, { maxOutputLength: maxBinaryBytes })
    : unzipSync(archived, { filter: (file) => file.name === artifact.entry && file.originalSize <= maxBinaryBytes })[artifact.entry];
  if (!bytes?.length) throw new Error(`Missing bundled language server entry: ${artifact.entry}`);

  const versionDir = path.join(directory, "rust-analyzer", release.version);
  const executable = path.join(versionDir, artifact.entry);
  await mkdir(versionDir, { recursive: true });
  await writeFile(executable, bytes, { mode: 0o755 });
  execFileSync(executable, ["--version"], { timeout: 20_000, stdio: "inherit" });
  await Promise.all(Object.entries(release.licenses).map(async ([name, license]) =>
    writeFile(path.join(versionDir, name), await fetchVerified(license))));
  return directory;
}

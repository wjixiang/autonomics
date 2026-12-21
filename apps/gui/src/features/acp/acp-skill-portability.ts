import { gatewayBinaryRequest, gatewayRequest, saveBinaryFile, saveTextFile } from "@/gateway";
import type { SkillCandidate, SkillPlan } from "./acp-types";

export type LockedSkill = {
  name: string;
  version?: string | null;
  digest: string;
  executable: string[];
  github?: { repo: string; path?: string | null; commit: string; tree: string } | null;
};

export type SkillLock = { format: string; skills: LockedSkill[] };
export type SkillCollection = { id: string; revision: string; title: string; skills: LockedSkill[] };
export type SkillRestoreSource = { lock: SkillLock; bundle_id?: string };
export type SkillProjectFile = { lock: SkillLock | null; revision: string | null };
export type SkillProjectCheck = {
  name: string;
  status: "missing" | "modified" | "ready" | "different" | "blocked";
  paths: string[];
  warning: string | null;
};

const base = "/acp/skills";
export const lockFormat = "autonomics.skills/v1";
export const lockFile = "autonomics-skills.lock.json";

export function listSkillCollections(signal: AbortSignal): Promise<SkillCollection[]> {
  return gatewayRequest("GET", base + "/collections", undefined, { signal });
}

export function saveSkillCollection(title: string, names: string[], current?: SkillCollection): Promise<SkillCollection> {
  return gatewayRequest("POST", base + "/collections", { title, names, id: current?.id, revision: current?.revision });
}

export async function deleteSkillCollection({ id, revision }: SkillCollection) {
  await gatewayRequest("DELETE", base + "/collections/" + encodeURIComponent(id) + "?revision=" + encodeURIComponent(revision));
}

export function exportSkillLock(names: string[]): Promise<SkillLock> {
  return gatewayRequest("POST", base + "/locks/export", { names });
}

export async function downloadSkillLock(lock: SkillLock) {
  await saveTextFile(lockFile, JSON.stringify(lock, null, 2) + "\n", "application/json");
}

export async function exportSessionSkillLock(sessionId: string, turnId?: string) {
  await downloadSkillLock(await gatewayRequest("POST", base + "/locks/export", { session_id: sessionId, turn_id: turnId }));
}

async function downloadZip(path: string, body: unknown, filename: string) {
  const request = new Blob([JSON.stringify(body)], { type: "application/json" });
  const response = await gatewayBinaryRequest("POST", base + path, request);
  await saveBinaryFile(filename, new Uint8Array(await response.arrayBuffer()), "application/zip");
}

export function downloadSkillBundle(names: string[]) {
  return downloadZip("/locks/bundle", { names }, "autonomics-skills.zip");
}

export async function importSkillSource(file: File, invalidMessage: string): Promise<SkillRestoreSource> {
  if (/\.zip$/i.test(file.name)) {
    return (await gatewayBinaryRequest("POST", base + "/locks/import", file)).json();
  }
  if (file.size > 1024 * 1024) throw new Error(invalidMessage);
  let lock: SkillLock;
  try {
    lock = JSON.parse(await file.text());
  } catch {
    throw new Error(invalidMessage);
  }
  // The Gateway checks the complete lock and verifies digests before restoring.
  if (lock?.format !== lockFormat || !Array.isArray(lock.skills) || !lock.skills.length ||
    lock.skills.some(s => typeof s?.name !== "string" || typeof s.digest !== "string"
      || (s.version != null && typeof s.version !== "string")
      || (s.github != null && (typeof s.github.repo !== "string" || typeof s.github.commit !== "string" ||
        (s.github.path != null && typeof s.github.path !== "string"))))) {
    throw new Error(invalidMessage);
  }
  return { lock };
}

export function readProjectLock(workspaceId: string, signal: AbortSignal): Promise<SkillProjectFile> {
  return gatewayRequest("GET", base + "/locks/project?workspace_id=" + encodeURIComponent(workspaceId), undefined, { signal });
}

export function writeProjectLock(workspace_id: string, lock: SkillLock, revision: string | null): Promise<SkillProjectFile> {
  return gatewayRequest("PUT", base + "/locks/project", { workspace_id, lock, revision });
}

export function checkProjectSkills(workspace_id: string, lock: SkillLock, providers: string[], signal: AbortSignal): Promise<SkillProjectCheck[]> {
  return gatewayRequest("POST", base + "/locks/check", { workspace_id, lock, providers }, { signal });
}

export function previewProjectSkills(workspace_id: string, source: SkillRestoreSource, providers: string[], signal: AbortSignal): Promise<SkillPlan> {
  return gatewayRequest("POST", base + "/locks/preview", { workspace_id, ...source, providers }, { signal });
}

type DraftRevision = { name: string; revision: string };
export type SkillDraftSummary = DraftRevision & { description?: string | null };
export type SkillDraft = SkillDraftSummary & {
  files: string[];
  executable: string[];
  manifest: string;
  file?: string | null;
  content?: string | null;
  license?: string | null;
  upstream?: { name: string; repo?: string; path?: string; commit?: string; version?: string; license?: string; digest: string } | null;
  errors: string[];
  warnings: string[];
  trials: { revision: string; session_id: string; harness_id: string; task: string; result: string; created_at: string }[];
};

type DraftRequest =
  | { action: "create"; name: string; description?: string; from?: string; revision?: string }
  | { action: "open"; name: string; file?: string }
  | { action: "save"; name: string; revision: string; file: string; content: string | null; executable?: boolean };

export function listSkillDrafts(signal: AbortSignal): Promise<SkillDraftSummary[]> {
  return gatewayRequest("GET", base + "/studio", undefined, { signal });
}

export function editSkillDraft(body: DraftRequest): Promise<SkillDraft> {
  return gatewayRequest("POST", base + "/studio", body);
}

export function deleteSkillDraft(body: DraftRevision): Promise<void> {
  return gatewayRequest("POST", base + "/studio/delete", body);
}

export function exportSkillDraft(body: DraftRevision) {
  return downloadZip("/studio/export", body, body.name + ".zip");
}

export function packageSkillDraft(body: DraftRevision): Promise<SkillCandidate> {
  return gatewayRequest("POST", base + "/studio/package", body);
}

export function trialSkillDraft(body: DraftRevision & { harness_id: string; task: string }): Promise<{ session_id: string; turn_id: string }> {
  return gatewayRequest("POST", base + "/studio/trial", body);
}

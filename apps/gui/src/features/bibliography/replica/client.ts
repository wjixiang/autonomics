import { newId } from "@/lib/utils";

export type Attachment = {
  hash: string;
  parts: number;
  size: number;
  kind: "pdf" | "epub" | "html";
};
export type Location = {
  hash: string;
  page: number;
  anchor: string;
  time: number;
  scroll: number;
};
export type Annotation = Location & {
  kind: "ink" | "comment";
  points?: number[][];
  quote?: string;
  text: string;
};
export type Row = {
  version: number;
  deleted: boolean;
  values: Record<string, any> & { file?: Attachment };
  conflicts: Record<
    string,
    { field: string; incoming: unknown; current: unknown; user: string }
  >;
};
type Change = {
  id: string;
  object: string;
  base: number;
  serial: number;
  patch?: Record<string, unknown>;
  deleted?: boolean;
  resolve?: string;
  useIncoming?: boolean;
};
type State = {
  frozen?: boolean;
  name: string;
  device: string;
  epoch: string;
  user: string;
  role: string;
  files: boolean;
  cursor: number;
  serial: number;
  queue: Change[];
  records: Record<string, Row>;
  paused: boolean;
  last: number;
  failure: string;
  locked: boolean;
  rev: number;
};
const uuid = () => newId();
export async function digest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(hash), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
export class RequestError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function exchange(key: string, body: object) {
  const response = await fetch("/api/v1/replica", {
    method: "POST",
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    headers: { "Content-Type": "application/json", "X-Library-Key": key },
    body: JSON.stringify({ protocol: 1, ...body }),
  });
  const data = await response.json();
  if (!response.ok)
    throw new RequestError(response.status, data.error || "request failed");
  return data;
}
function database(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // Keep the on-disk database identifier so unsynced annotations survive upgrades.
    const req = indexedDB.open("autonomics.replica." + name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("data");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function read<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const r = db.transaction("data").objectStore("data").get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
function write(
  db: IDBDatabase,
  key: string,
  value?: unknown,
  revision?: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("data", "readwrite", { durability: "strict" });
    const store = tx.objectStore("data");
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(tx.error ?? Error("副本已在另一个窗口更新，请重新打开"));
    if (revision === undefined) {
      if (value === undefined) store.delete(key);
      else store.put(value, key);
      return;
    }
    const req = store.get(key);
    req.onsuccess = () => {
      if ((req.result?.rev ?? 0) !== revision) tx.abort();
      else store.put(value, key);
    };
  });
}
export class Replica {
  private constructor(
    private db: IDBDatabase,
    private key: string,
    public state: State,
  ) {}
  static async open(key: string) {
    if (!/^[0-9a-f-]{36}\.[0-9a-f-]{36}$/.test(key))
      throw Error("请输入成员密钥");
    const db = await database(await digest(new TextEncoder().encode(key)));
    const state = (await read<State>(db, "state")) ?? {
      name: "",
      user: "",
      device: uuid(),
      role: "",
      epoch: "",
      cursor: 0,
      serial: 0,
      files: false,
      queue: [],
      records: {},
      paused: false,
      last: 0,
      failure: "",
      locked: false,
      rev: 0,
    };
    const client = new Replica(db, key, state);
    if (navigator.onLine) await client.sync().catch(() => {});
    if (!client.state.user) {
      client.close();
      throw Error(client.state.failure || "首次配对需要联网");
    }
    return client;
  }
  close() {
    this.key = "";
    this.db.close();
  }
  private async save(changes: Partial<State>) {
    const next = { ...this.state, ...changes, rev: this.state.rev + 1 };
    await write(this.db, "state", next, this.state.rev);
    this.state = next;
  }
  async call(body: object) {
    try {
      return await exchange(this.key, {
        device: this.state.device,
        epoch: this.state.epoch,
        ...body,
      });
    } catch (e) {
      if (e instanceof RequestError && e.status === 403) {
        this.state.locked = true;
        await this.save({ locked: true, failure: e.message });
      }
      throw e;
    }
  }
  async queue(
    object: string,
    change: Pick<Change, "patch" | "deleted" | "resolve" | "useIncoming">,
  ) {
    const s = this.state;
    if (s.locked) throw Error("已锁定");
    const previous: Record<string, string> = {};
    for (const k of Object.keys(change.patch ?? {})) {
      const parent = s.queue
        .slice()
        .reverse()
        .find(
          (o) => o.object === object && o.patch && Object.hasOwn(o.patch, k),
        );
      if (parent) previous[k] = parent.id;
    }
    const op = {
      object,
      id: uuid(),
      previous,
      serial: s.serial + s.queue.length + 1,
      base: s.records[object]?.version ?? 0,
      ...change,
    };
    await this.save({ queue: [...s.queue, op] });
  }
  async pause(paused: boolean) {
    await this.save({ paused });
  }
  async sync(rebuild = false) {
    const s = this.state;
    if (!navigator.onLine) throw Error("离线");
    try {
      // Check membership before unlocking cached records, even while uploads are paused.
      const pull = () =>
        this.call({
          op: "pull",
          cursor: s.cursor,
          epoch: rebuild ? "" : s.epoch,
        });
      let batch = await pull();
      if (s.epoch && s.epoch !== batch.epoch && s.queue.length)
        throw new RequestError(403, "重新配对前请先导出队列");
      if (batch.frozen) {
        await this.save({
          frozen: true,
          locked: true,
          user: batch.user,
          role: batch.role,
          failure: "共享已暂停",
        });
        return;
      }
      // A role change can hide unchanged records, even on a paused device.
      if (
        s.epoch &&
        (s.files !== batch.files ||
          s.role !== batch.role ||
          (s.locked && !s.files))
      ) {
        if (s.files && !batch.files) {
          await this.save({ locked: true, files: false, records: {} });
          await this.clear();
        }
        rebuild = true;
        batch = await pull();
      }
      if (s.paused && !rebuild) {
        await this.save({
          locked: false,
          frozen: false,
          role: batch.role,
          files: batch.files,
        });
        return;
      }
      if (rebuild && s.queue.length) {
        // Refresh the comparison base without advancing the acknowledged cursor.
        await this.save({
          records: batch.records,
          files: batch.files,
          role: batch.role,
          locked: false,
          failure: "已重建，待发操作已保留",
        });
        return;
      }
      while (this.state.queue.length) {
        const op = this.state.queue[0];
        try {
          await this.call({ op: "push", ...op });
        } catch (e) {
          if (
            op.resolve &&
            e instanceof RequestError &&
            e.message === "changed"
          ) {
            // No write was accepted. Show the current conflict and require a new choice.
            const fresh = await this.call({ op: "pull", cursor: 0, epoch: "" });
            await this.save({
              records: fresh.records,
              queue: this.state.queue
                .slice(1)
                .map((q) => ({ ...q, serial: q.serial - 1 })),
            });
            throw Error("冲突已变化，请重新核对");
          }
          throw e;
        }
        await this.save({
          queue: this.state.queue.slice(1),
          serial: op.serial,
        });
      }
      if (s.queue.length) batch = await pull();
      const records = batch.snapshot
        ? batch.records
        : { ...s.records, ...batch.records };
      await this.save({
        frozen: false,
        name: batch.name,
        role: batch.role,
        user: batch.user,
        files: batch.files,
        epoch: batch.epoch,
        cursor: batch.cursor,
        serial: batch.serial,
        records,
        last: Date.now(),
        failure: "",
        locked: false,
      });
      await this.call({ op: "ack", cursor: batch.cursor });
    } catch (e) {
      const failure = e instanceof Error ? e.message : String(e);
      await this.save({
        failure,
        locked:
          this.state.locked || (e instanceof RequestError && e.status === 403),
      });
      throw e;
    }
  }
  get position() {
    return "position:" + this.state.user + "/" + this.state.device;
  }
  get favorite() {
    return "favorite:" + this.state.user;
  }
  get annotation() {
    return "annotation:" + this.state.user + "/" + uuid();
  }
  rows() {
    if (this.state.locked) return {};
    const rows = structuredClone(this.state.records);
    for (const op of this.state.queue) {
      const row = (rows[op.object] ??= {
        version: 0,
        deleted: false,
        values: {},
        conflicts: {},
      });
      Object.assign(row.values, op.patch);
      if (op.deleted !== undefined) row.deleted = op.deleted;
    }
    return rows;
  }
  async upload(object: string, file: File) {
    const kind = file.name.split(".").pop()?.toLowerCase();
    if (
      !kind ||
      !["pdf", "html", "epub"].includes(kind) ||
      file.size > 268435456
    )
      throw Error("仅支持 PDF、HTML、EPUB，最大 256 MiB");
    const bytes = new Uint8Array(await file.arrayBuffer()),
      hash = await digest(bytes);
    const base = this.state.records[object].version;
    for (let i = 0; i < bytes.length; i += 262144) {
      const data = bytes.subarray(i, i + 262144);
      let str = "";
      for (let j = 0; j < data.length; j += 8192)
        str += String.fromCharCode(...data.subarray(j, j + 8192));
      await this.call({
        op: "stage",
        object,
        hash,
        part: i / 262144,
        data: btoa(str),
      });
    }
    await this.call({ op: "attach", object, hash, kind, base });
    await this.sync();
  }
  async clear(file?: Attachment) {
    const req = this.db.transaction("data").objectStore("data").getAllKeys();
    const keys = await new Promise<IDBValidKey[]>((ok, fail) => {
      req.onsuccess = () => ok(req.result);
      req.onerror = () => fail(req.error);
    });
    for (const key of keys)
      if (
        typeof key === "string" &&
        key.startsWith(file ? file.hash + ":" : "") &&
        key !== "state"
      )
        await write(this.db, key);
  }
  async download(object: string, progress: (n: number) => void) {
    const file = this.state.records[object]?.values.file;
    if (!file || this.state.locked || !this.state.files)
      throw Error("附件不可用");
    const { hash, parts, size } = file;
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (let part = 0; part < parts; part++) {
      const key = hash + ":" + part;
      let data = await read<Uint8Array>(this.db, key);
      if (!data) {
        const res = await this.call({ op: "chunk", object, hash, part });
        data = Uint8Array.from(atob(res.data), (c) => c.charCodeAt(0));
        await write(this.db, key, data);
      }
      bytes.set(data, offset);
      offset += data.length;
      progress(Math.round((100 * offset) / size));
    }
    if (offset !== size || (await digest(bytes)) !== hash) {
      await this.clear(file);
      throw Error("附件校验失败，已清理缓存");
    }
    return bytes;
  }
}

import { Research } from "./research";
import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import { Replica, type Annotation, type Location, type Row } from "./client";
import Reader from "./reader";
import type { Source } from "@/features/research";
import "./mobile.css";

function download(name: string, value: unknown) {
  const link = document.createElement("a");
  link.download = name + ".json";
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
  );
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 5000);
}
const values = <T,>(r: Row, prefix: string) =>
  Object.entries(r.values)
    .filter(([k]) => k.startsWith(prefix))
    .map(([, v]) => v as T)
    .filter(Boolean);
const recent = (r: Row) =>
  Math.max(
    0,
    ...values<Location>(r, "position:").map((p) => Number(p.time) || 0),
  );
function App() {
  const [client, connect] = useState<Replica>();
  const [message, show] = useState("");
  const [, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [open, view] = useState<{
    object: string;
    bytes: Uint8Array;
    hash: string;
  }>();
  const [tab, select] = useState("全部");
  const [filter, search] = useState("");
  const [manage, report] = useState("");
  const [checking, mask] = useState(false);
  const [results, restrict] = useState<string[]>();
  function lock() {
    client?.close();
    connect(undefined);
    view(undefined);
    report("");
    show("");
    search("");
    select("全部");
    restrict(undefined);
    mask(false);
  }
  async function run(action: () => Promise<unknown>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    show("");
    try {
      await action();
    } catch (e) {
      show(
        e instanceof DOMException && e.name === "QuotaExceededError"
          ? "存储空间不足，请清理附件缓存"
          : String(e),
      );
    } finally {
      running.current = false;
      setBusy(false);
      refresh((n) => n + 1);
    }
  }
  useEffect(() => {
    if (!client) return;
    let retry: number | undefined;
    const resume = () => {
      mask(true);
      if (running.current) {
        clearTimeout(retry);
        retry = window.setTimeout(resume, 100);
        return;
      }
      void run(() => client.sync()).finally(() => mask(false));
    };
    const visible = () => {
      if (navigator.onLine && !document.hidden) resume();
    };
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", visible);
    const timer = setInterval(() => {
      if (navigator.onLine && !running.current) void run(() => client.sync());
    }, 60000);
    return () => {
      clearInterval(timer);
      clearTimeout(retry);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [client]);
  if (!client)
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const input = e.currentTarget.elements.namedItem(
            "key",
          ) as HTMLInputElement;
          const key = input.value.trim();
          input.value = "";
          void run(async () => connect(await Replica.open(key)));
        }}
      >
        <small>AUTONOMICS · READER</small>
        <h1>多端阅读</h1>
        <p>
          使用个人副本或团队的成员密钥。首次配对需要联网。切换账号前请锁定本机。
        </p>
        <input
          aria-label="成员密钥"
          name="key"
          type="password"
          autoComplete="off"
          placeholder="成员密钥"
          required
        />{" "}
        <button className="action" disabled={busy}>
          打开副本
        </button>
        <p role="alert">{message}</p>
      </form>
    );
  const s = client.state;
  const rows = client.rows();
  const active = open && rows[open.object];
  const reading = !!(
    open &&
    active &&
    !active.deleted &&
    s.files &&
    active.values.file?.hash === open.hash
  );
  const allowed = ["Owner", "Admin", "Editor"].includes(s.role);
  const admin = ["Owner", "Admin"].includes(s.role);
  const update = (object: string, patch: Record<string, unknown>) =>
    run(() => client.queue(object, { patch }));
  const operation = (op: string, extra: object = {}) =>
    run(async () => {
      const result = await client.call({ op, ...extra });
      if (op === "leave") {
        lock();
        return;
      }
      if (op === "freeze") await client.sync();
      if (op === "export") {
        download("library", result.records);
        return;
      }
      if (op === "search") {
        restrict(Object.keys(result.records));
        return;
      }
      report(JSON.stringify(result, null, 2));
    });
  if (checking) return <p>正在检查权限…</p>;
  return (
    <fieldset disabled={busy}>
      <header>
        <div>
          <strong>{s.locked ? "副本已锁定" : s.name}</strong>
          <button onClick={lock}>锁定并切换账号</button>
        </div>
        <small>
          {s.user} · {s.role} · 设备 {s.device.slice(0, 8)} · 待发{" "}
          {s.queue.length} · 最近同步{" "}
          {s.last ? new Date(s.last).toLocaleString() : "未同步"}
        </small>
        <div>
          <button
            className="action"
            disabled={s.paused}
            onClick={() => run(() => client.sync())}
          >
            同步
          </button>
          <button onClick={() => run(() => client.pause(!s.paused))}>
            {s.paused ? "继续同步" : "暂停同步"}
          </button>
          <button
            onClick={() =>
              download("pending", {
                epoch: s.epoch,
                device: s.device,
                operations: s.queue,
              })
            }
          >
            导出待发
          </button>
        </div>
      </header>
      <p role="status">{message || s.failure || (busy ? "处理中…" : "")}</p>
      {s.frozen && s.role === "Owner" && (
        <button onClick={() => operation("freeze", { frozen: false })}>
          恢复共享
        </button>
      )}
      {s.locked ? (
        <p>请联系所有者核实权限。已下载到外部的文件无法远程收回。</p>
      ) : (
        <>
          {!reading && s.files && (
            <Research
              key={[s.epoch, s.user, s.role, s.rev].join("/")}
              client={client}
              run={run}
            />
          )}
          {!reading && (
            <>
              {" "}
              <details>
                <summary>缓存与恢复</summary>
                <button
                  disabled={s.paused}
                  onClick={() => run(() => client.sync(true))}
                >
                  从快照重建
                </button>
                <button
                  onClick={() =>
                    run(async () => {
                      view(undefined);
                      await client.clear();
                      show("已清理附件缓存");
                    })
                  }
                >
                  清空附件缓存
                </button>
                {allowed && (
                  <button onClick={() => operation("export")}>导出库</button>
                )}
                {s.role !== "Owner" && (
                  <button
                    onClick={() =>
                      confirm("确认退出此库？") && operation("leave")
                    }
                  >
                    退出库
                  </button>
                )}
              </details>
              {admin && (
                <details>
                  <summary>成员与审计</summary>
                  <div>
                    <button onClick={() => operation("members")}>
                      查看成员及设备
                    </button>
                    <button onClick={() => operation("audit")}>查看审计</button>
                    {s.role === "Owner" && (
                      <button
                        onClick={() =>
                          operation("freeze", { frozen: !s.frozen })
                        }
                      >
                        {s.frozen ? "解除暂停" : "暂停共享"}
                      </button>
                    )}
                  </div>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const data = new FormData(e.currentTarget);
                      const op = String(data.get("action"));
                      if (
                        ["revoke", "transfer"].includes(op) &&
                        !confirm("确认操作？")
                      )
                        return;
                      void operation(op, {
                        user: data.get("user"),
                        role: data.get("role"),
                        files: data.has("files"),
                        scope: data.get("scope"),
                        grants: String(data.get("grants"))
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      });
                    }}
                  >
                    <input name="user" placeholder="成员标识" required />
                    <select name="role">
                      {["Reader", "Reviewer", "Editor", "Admin", "Agent"].map(
                        (r) => (
                          <option key={r}>{r}</option>
                        ),
                      )}
                    </select>
                    <label>
                      <input type="checkbox" name="files" />
                      附件
                    </label>
                    <details>
                      <summary>Agent 单条授权</summary>
                      <input name="scope" placeholder="条目 ID" />
                      <input
                        name="grants"
                        defaultValue="read"
                        placeholder="read,search,files,edit,external"
                      />
                    </details>
                    <select name="action">
                      <option value="invite">邀请</option>
                      <option value="role">变更角色</option>
                      <option value="revoke">撤权</option>
                      <option value="transfer">移交所有权</option>
                    </select>
                    <button>执行</button>
                  </form>
                  {manage && (
                    <>
                      <button onClick={() => report("")}>隐藏结果</button>
                      <pre>{manage}</pre>
                    </>
                  )}
                </details>
              )}
            </>
          )}
          {open &&
          active &&
          !active.deleted &&
          s.files &&
          active.values.file?.hash === open.hash ? (
            <Reader
              file={active.values.file}
              bytes={open.bytes}
              locations={values<Location>(active, "position:")}
              notes={values<Annotation>(active, "annotation:")}
              close={() => view(undefined)}
              save={(p) => update(open.object, { [client.position]: p })}
              ink={allowed}
              annotate={
                allowed || s.role === "Reviewer"
                  ? (a) => {
                      const id = client.annotation;
                      const key = "replica:" + s.epoch + ":" + open.object;
                      const source: Source = {
                        article: open.object,
                        title: String(active.values.title),
                        citekey: String(active.values.citekey ?? ""),
                        key,
                        hash: open.hash,
                        pageLabel: a.anchor,
                        mark: {
                          id,
                          kind: a.kind,
                          attachment_key: key,
                          page: a.page,
                          rects: [],
                          content: a.quote ?? "",
                          comment: a.text,
                          tags: [],
                        },
                      };
                      return update(open.object, { [id]: { ...a, source } });
                    }
                  : undefined
              }
            />
          ) : (
            <>
              <div>
                {["全部", "收藏", "最近阅读", "冲突", "已删除"].map((t) => (
                  <button
                    key={t}
                    aria-pressed={tab === t}
                    onClick={() => select(t)}
                  >
                    {t}
                  </button>
                ))}
              </div>
              <div>
                <input
                  placeholder="检索题名"
                  value={filter}
                  onChange={(e) => {
                    search(e.target.value);
                    restrict(undefined);
                  }}
                />
                <button onClick={() => operation("search", { query: filter })}>
                  在线检索
                </button>
              </div>
              {Object.entries(rows)
                .filter(
                  ([id, r]) =>
                    (!results || results.includes(id)) &&
                    String(r.values.title)
                      .toLowerCase()
                      .includes(filter.toLowerCase()) &&
                    (tab === "冲突"
                      ? Object.keys(r.conflicts).length
                      : tab === "已删除"
                        ? r.deleted
                        : !r.deleted &&
                          (tab === "全部" ||
                            (tab === "收藏" && r.values[client.favorite]) ||
                            (tab === "最近阅读" && recent(r)))),
                )
                .sort(([, a], [, b]) => recent(b) - recent(a))
                .map(([id, row]) => {
                  const file = row.values.file;
                  return (
                    <section key={id}>
                      <div>
                        <button
                          aria-label="收藏条目"
                          onClick={() =>
                            update(id, {
                              [client.favorite]: !row.values[client.favorite],
                            })
                          }
                        >
                          {row.values[client.favorite] ? "★" : "☆"}
                        </button>
                        <strong>{String(row.values.title)}</strong>
                      </div>
                      <small>
                        {id} · v{row.version} ·{" "}
                        {file?.kind.toUpperCase() ?? "无附件"}
                      </small>
                      <div>
                        {file && s.files && !row.deleted && (
                          <>
                            <button
                              onClick={() =>
                                run(async () => {
                                  const bytes = await client.download(id, (n) =>
                                    show("下载 " + n + "%"),
                                  );
                                  show("");
                                  view({ object: id, bytes, hash: file.hash });
                                  if (
                                    row.values[client.position]?.hash !==
                                    file.hash
                                  )
                                    await client.queue(id, {
                                      patch: {
                                        [client.position]: {
                                          hash: file.hash,
                                          anchor:
                                            file.kind === "html"
                                              ? "snapshot"
                                              : file.kind === "pdf"
                                                ? "page-1"
                                                : "",
                                          page: 1,
                                          time: Date.now(),
                                          scroll: 0,
                                        },
                                      },
                                    });
                                })
                              }
                            >
                              下载并阅读
                            </button>
                            <button
                              onClick={() => run(() => client.clear(file))}
                            >
                              移除缓存
                            </button>
                          </>
                        )}
                      </div>
                      {allowed && (
                        <details>
                          <summary>整理与共享</summary>
                          {s.files && !row.deleted && (
                            <label>
                              上传 PDF / EPUB / HTML{" "}
                              <input
                                type="file"
                                accept=".pdf,.epub,.html"
                                onChange={(e) => {
                                  const f = e.target.files?.[0];
                                  e.target.value = "";
                                  if (f) void run(() => client.upload(id, f));
                                }}
                              />
                            </label>
                          )}
                          <button
                            onClick={() => {
                              const title = prompt(
                                "题名",
                                String(row.values.title),
                              )?.trim();
                              if (title) void update(id, { title });
                            }}
                          >
                            修改题名
                          </button>
                          <button
                            onClick={() =>
                              run(() =>
                                client.queue(id, { deleted: !row.deleted }),
                              )
                            }
                          >
                            {row.deleted ? "恢复" : "删除"}
                          </button>
                          <button
                            onClick={() => {
                              const destination =
                                prompt("目标库写入密钥（仅复制元数据）");
                              if (destination)
                                void run(async () => {
                                  await client.call({
                                    op: "copy",
                                    destination,
                                    object: id,
                                  });
                                  show("已复制");
                                });
                            }}
                          >
                            复制到其他库
                          </button>
                        </details>
                      )}
                      {Object.entries(row.conflicts).map(([resolve, c]) => (
                        <aside key={resolve}>
                          <b>冲突 · {c.field}</b>
                          <pre>
                            当前 {JSON.stringify(c.current)}
                            {"\n"}收到 {JSON.stringify(c.incoming)}
                          </pre>
                          {(allowed ||
                            (!row.deleted &&
                              [client.favorite, client.position].includes(
                                c.field,
                              ))) &&
                            [false, true].map((useIncoming) => (
                              <button
                                key={String(useIncoming)}
                                onClick={() =>
                                  run(() =>
                                    client.queue(id, { resolve, useIncoming }),
                                  )
                                }
                              >
                                {useIncoming ? "采用收到的值" : "保留当前值"}
                              </button>
                            ))}
                        </aside>
                      ))}
                    </section>
                  );
                })}
            </>
          )}
        </>
      )}
    </fieldset>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
if ("serviceWorker" in navigator)
  void navigator.serviceWorker.register("./worker.js");

import { useEffect, useState, useMemo } from "react";
import { catalog, install, matchStyles, removeStyle } from "./styles";
import {
  cluster,
  newDoc,
  proposal,
  validate,
  refresh,
  lookup,
  cleanItems,
  type Manuscript,
  type Packet,
  type RecordItem,
  type Request,
  type Cluster,
} from "./model";
import { readRecords, bibtex, pandocFiles, download } from "./formats";
import { readWord, wordFile } from "./word-file";
import { type Host, plan } from "./host";
import "./writing.css";

function move<T>(rows: T[], i: number, by: number) {
  const result = rows.slice();
  result.splice(i + by, 0, ...result.splice(i, 1));
  return result;
}
export default function Editor({
  ids,
  request,
  host,
}: {
  ids: string[];
  request: Request;
  host?: Host;
}) {
  const [styles, setStyles] = useState(catalog);
  const [doc, setDoc] = useState(() => newDoc(styles[0].id));
  const [last, setLast] = useState<Packet | null>(null);
  const [prior, setPrior] = useState<Manuscript>();
  const [pending, setPending] = useState<ReturnType<typeof plan>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [results, search] = useState<{ id: string; title: string }[]>([]);
  const [target, setTarget] = useState("");
  const [filter, setFilter] = useState("");
  const [unsupported, setUnsupported] = useState<string[]>([]);
  const style = styles.find((s) => s.id === doc.style);
  const matches = matchStyles(styles, filter);
  const preview = useMemo(() => {
    try {
      return { packet: proposal(last, doc, styles).next };
    } catch (e) {
      return { message: String(e) };
    }
  }, [last, doc, styles]);
  const packet = pending?.next ?? preview.packet;
  async function run(action: () => Promise<unknown>) {
    setError("");
    setBusy(true);
    try {
      await action();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  function load(value: Manuscript) {
    validate(value);
    setDoc(value);
    setLast("fields" in value ? (value as Packet) : null);
    setPending(undefined);
    setPrior(undefined);
    setTarget("");
    setUnsupported([]);
  }
  function edit(changes: Partial<Manuscript>) {
    if (!host && changes.clusters) {
      let index = 0;
      changes.clusters = changes.clusters.map((c) => ({
        ...c,
        note: c.note ? ++index : 0,
      }));
    }
    if (changes.clusters && !changes.clusters.some((c) => c.id === target))
      setTarget("");
    setPending(undefined);
    setDoc({ ...doc, ...changes });
  }
  function update(c: Cluster, change: Partial<Cluster>) {
    edit({
      clusters: doc.clusters.map((row) =>
        row === c ? { ...c, ...change } : row,
      ),
    });
  }
  function add(items: RecordItem[]) {
    const selected = doc.clusters.find((c) => c.id === target);
    const clusters = selected
      ? doc.clusters.map((c) =>
          c !== selected
            ? c
            : { ...c, refs: [...c.refs, ...items.map((i) => ({ id: i.id }))] },
        )
      : [...doc.clusters, ...items.map((item) => cluster(item.id))];
    edit({
      clusters,
      items: [
        ...doc.items,
        ...items.filter((i) => !doc.items.some((old) => old.id === i.id)),
      ],
    });
  }
  useEffect(() => {
    let active = true;
    void run(async () => {
      if (host) {
        const snapshot = await host.read();
        if (active && snapshot.packet) load(snapshot.packet);
      } else if (ids.length) {
        const items = await lookup(request, ids);
        if (active) add(items);
      }
    });
    return () => {
      active = false;
    };
  }, []);
  async function open(file: File) {
    if (/\.docx$/i.test(file.name))
      return load(readWord(new Uint8Array(await file.arrayBuffer())));
    const text = await file.text();
    if (text.trim().startsWith("{") && JSON.parse(text).schema)
      return load(JSON.parse(text));
    const data = await readRecords(text);
    if (data.items.some((i) => doc.items.some((old) => old.id === i.id)))
      throw Error("Duplicate key / 键已存在");
    add(data.items);
    setUnsupported(data.warnings);
  }
  const upload = (
    title: string,
    accept: string,
    handle: (file: File) => Promise<void>,
  ) => (
    <label>
      {title}{" "}
      <input
        type="file"
        accept={accept}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void run(() => handle(file));
        }}
      />
    </label>
  );
  return (
    <fieldset disabled={busy} className="bib-writing">
      <div>
        <input
          placeholder="期刊 / ISSN / CSL"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <select
          aria-label="CSL"
          value={doc.style}
          onChange={(e) => edit({ style: e.target.value })}
        >
          {!matches.includes(style!) && (
            <option value={doc.style}>{style?.title || doc.style}</option>
          )}
          {matches.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
        <select
          aria-label="Language"
          value={doc.locale}
          onChange={(e) => edit({ locale: e.target.value })}
        >
          <option value="">自动 / Auto</option>
          <option>zh-CN</option>
          <option>en-US</option>
        </select>
      </div>
      <small>
        {filter && matches.length + " matches · "}
        {style &&
          [style.id, style.version, style.updated, style.locale, style.parent]
            .filter(Boolean)
            .join(" · ")}
      </small>
      <div>
        {upload("安装 / Install CSL", ".csl", async (file) => {
          const s = install(await file.text());
          setStyles(catalog());
          setFilter("");
          edit({ style: s.id });
        })}
        {style && styles.indexOf(style) >= 4 && (
          <button
            onClick={() =>
              run(async () => {
                removeStyle(doc.style);
                setStyles(catalog());
                edit({ style: styles[0].id });
              })
            }
          >
            卸载 / Reset to APA
          </button>
        )}
        {last && (
          <button
            onClick={() => edit({ style: last.style, locale: last.locale })}
          >
            上次样式 / Revert
          </button>
        )}
      </div>
      {!host &&
        upload(
          "打开样稿或追加文献 / Open DOCX, JSON, BibTeX",
          ".json,.bib,.docx",
          open,
        )}
      {unsupported.length > 0 && (
        <p>未支持 / Unsupported · {unsupported.join(", ")}</p>
      )}
      <div>
        <input
          placeholder="检索文献 / Search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          onClick={() =>
            run(async () =>
              search(
                (
                  await request(
                    "GET",
                    "/articles?limit=20&query=" + encodeURIComponent(query),
                  )
                ).articles,
              ),
            )
          }
        >
          搜索 / Search
        </button>
        <select
          aria-label="Target"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        >
          <option value="">新引文 / Insert</option>
          {doc.clusters.map((c, i) => (
            <option key={c.id} value={c.id}>
              合引 / Join #{i + 1}
            </option>
          ))}
        </select>
      </div>
      {results.map((item) => (
        <button
          key={item.id}
          onClick={() =>
            run(async () => {
              add(await lookup(request, [item.id]));
              search([]);
            })
          }
        >
          + {item.title}
        </button>
      ))}
      {doc.clusters.map((c, i) => (
        <section key={c.id}>
          <div>
            <strong>
              #{i + 1} {packet?.fields[c.id]}
            </strong>
            {!host && (
              <>
                <button
                  disabled={!i}
                  onClick={() => edit({ clusters: move(doc.clusters, i, -1) })}
                >
                  ↑
                </button>
                <button
                  disabled={i === doc.clusters.length - 1}
                  onClick={() => edit({ clusters: move(doc.clusters, i, 1) })}
                >
                  ↓
                </button>
                <input
                  placeholder="正文 / Text"
                  value={c.lead}
                  onChange={(e) => update(c, { lead: e.target.value })}
                />
              </>
            )}
            <label>
              <input
                type="checkbox"
                checked={!!c.note}
                disabled={!!host && !!last?.clusters.some((a) => a.id === c.id)}
                onChange={(e) =>
                  update(c, { note: e.target.checked ? i + 1 : 0 })
                }
              />{" "}
              脚注 / Note
            </label>
          </div>
          {c.refs.map((r, j) => (
            <div key={j}>
              <span>
                {doc.items.find((item) => item.id === r.id)?.title ?? r.id}
              </span>
              <button
                disabled={!j}
                onClick={() => update(c, { refs: move(c.refs, j, -1) })}
              >
                ↑
              </button>
              {(["prefix", "locator", "suffix"] as const).map((k, n) => (
                <input
                  key={k}
                  size={8}
                  aria-label={k}
                  placeholder={["前缀", "定位", "后缀"][n] + " / " + k}
                  value={r[k] ?? ""}
                  onChange={(e) =>
                    update(c, {
                      refs: c.refs.map((a) =>
                        a === r ? { ...a, [k]: e.target.value } : a,
                      ),
                    })
                  }
                />
              ))}
              <select
                aria-label="Locator type"
                value={r.label ?? "page"}
                onChange={(e) =>
                  update(c, {
                    refs: c.refs.map((a) =>
                      a === r
                        ? { ...a, label: e.target.value as "page" | "chapter" }
                        : a,
                    ),
                  })
                }
              >
                <option value="page">页 / p.</option>
                <option value="chapter">章 / ch.</option>
              </select>
              <button
                aria-label="Remove"
                onClick={() =>
                  c.refs.length === 1
                    ? edit({ clusters: doc.clusters.filter((a) => a !== c) })
                    : update(c, { refs: c.refs.filter((a) => a !== r) })
                }
              >
                ×
              </button>
            </div>
          ))}
        </section>
      ))}
      <div>
        <button
          className="primary"
          onClick={() =>
            run(async () => {
              setPending(undefined);
              const fresh = await refresh(doc, request);
              setPending(
                host
                  ? plan(await host.read(), fresh, styles)
                  : { ...proposal(last, fresh, styles), stamp: "" },
              );
            })
          }
        >
          刷新与投稿检查 / Review
        </button>
        <button
          onClick={() =>
            download("citations.json", JSON.stringify(packet ?? doc, null, 2))
          }
        >
          引用对象 / JSON
        </button>
        {host ? (
          <button onClick={() => run(host.undo)}>
            打开操作前副本 / Restore
          </button>
        ) : (
          prior && <button onClick={() => load(prior)}>撤销 / Undo</button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {pending && (
        <section>
          <pre>{pending.changes.join("\n") || "无变化 / No changes"}</pre>
          <button
            disabled={!pending.changes.length}
            onClick={() =>
              run(async () => {
                if (host) {
                  const verified = await refresh(doc, request);
                  const latest = plan(await host.read(), verified, styles);
                  if (
                    latest.stamp !== pending.stamp ||
                    JSON.stringify(latest.next) !== JSON.stringify(pending.next)
                  )
                    throw Error("文档或文献已变更 / Preview again");
                  await host.apply(pending.stamp, pending.next);
                }
                setPrior(last ?? doc);
                setDoc(pending.next);
                setLast(pending.next);
                setPending(undefined);
              })
            }
          >
            确认写入 / Apply
          </button>{" "}
          <button onClick={() => setPending(undefined)}>取消 / Cancel</button>
        </section>
      )}
      {packet ? (
        <>
          <strong>参考文献 / References · v{packet.version}</strong>
          {packet.warnings.length > 0 && (
            <pre role="alert">{packet.warnings.join("\n")}</pre>
          )}
          <pre>{packet.bibliography}</pre>
          <div>
            <button
              onClick={() =>
                run(() => navigator.clipboard.writeText(packet.bibliography))
              }
            >
              复制 / Copy
            </button>
            <button
              onClick={() =>
                download(
                  "references.json",
                  JSON.stringify(cleanItems(packet), null, 2),
                )
              }
            >
              CSL JSON
            </button>
            <button
              onClick={() =>
                run(async () =>
                  download("references.bib", await bibtex(packet)),
                )
              }
            >
              BibTeX
            </button>
            <button
              onClick={() =>
                run(async () =>
                  download("pandoc.zip", pandocFiles(packet, styles)),
                )
              }
            >
              Pandoc / Markdown
            </button>
            {!host && (
              <button onClick={() => download("sample.docx", wordFile(packet))}>
                Word 样稿
              </button>
            )}
            <button
              onClick={() =>
                run(async () =>
                  host
                    ? host.staticCopy()
                    : download("submission.docx", wordFile(packet, true)),
                )
              }
            >
              静态副本 / Static DOCX
            </button>
          </div>
        </>
      ) : (
        <p role="alert">{preview.message}</p>
      )}
    </fieldset>
  );
}

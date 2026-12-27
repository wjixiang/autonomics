import { useState } from "react";
import { exchange, type Replica } from "./client";
import { excerptFields, stance } from "../../../lib/research-excerpt";

type Hit = {
  article: string;
  title: string;
  quote: string;
  hash: string;
  source: string;
  version: number;
  page: number;
  anchor: string;
  other?: boolean;
  review?: { text: string; agent: string };
};
type Change = {
  object: string;
  state: string;
  quote: string;
  page: number;
  before?: { text: string };
  after: { agent: string; text: string; source: string; hash: string };
};

export function Research({
  client,
  run,
}: {
  client: Replica;
  run: (task: () => Promise<unknown>) => Promise<void>;
}) {
  const [query, ask] = useState("");
  const [other, compare] = useState("");
  const [hits, show] = useState<Hit[]>();
  const [reviews, list] = useState<Record<string, Change>>({});
  const agent = client.state.role === "Agent";
  async function search() {
    show(undefined);
    compare("");
    const body = { op: "research", query: query.trim() };
    const local = await client.call(body);
    const related = other
      ? (await exchange(other.trim(), body)).hits.map((hit: Hit) => ({
          ...hit,
          other: true,
        }))
      : [];
    show([...local.hits, ...related]);
  }
  async function refresh() {
    list({});
    list((await client.call({ op: "reviews" })).reviews);
  }
  return (
    <details
      onToggle={(e) => {
        if (!e.currentTarget.open) {
          show(undefined);
          list({});
          compare("");
          ask("");
        }
      }}
    >
      <summary>共享证据与复核</summary>
      <input
        placeholder="在授权摘录中查找"
        value={query}
        onChange={(e) => {
          show(undefined);
          ask(e.target.value);
        }}
      />
      {!agent && (
        <input
          type="password"
          autoComplete="off"
          placeholder="可选 · 关联库成员密钥"
          value={other}
          onChange={(e) => {
            show(undefined);
            compare(e.target.value);
          }}
        />
      )}
      <button disabled={!query.trim()} onClick={() => run(search)}>
        查找证据
      </button>
      {hits && !hits.length && <p>证据不足</p>}
      {hits?.map((h) => {
        const f = excerptFields(h.quote);
        return (
          <section key={JSON.stringify([h.other, h.article, h.source])}>
            <b>
              {h.other ? "关联库" : "当前库"} · {h.title} · {stance(h.quote)}
            </b>
            <p>
              设计 {f.design || "—"} · 样本 {f.sample || "—"} · 结论{" "}
              {f.conclusion || "—"} · 局限 {f.limitations || "—"}
            </p>
            <blockquote>{h.quote}</blockquote>
            <small>
              待核 · {h.article} · p.{h.page} · {h.anchor} · {h.source} ·{" "}
              {h.hash}
            </small>
            {h.review && (
              <p>
                推断 · {h.review.agent} · {h.review.text}
              </p>
            )}
            {agent && (
              <button
                onClick={() =>
                  run(async () => {
                    const text = prompt("提交推断供授权人复核");
                    if (text) {
                      await client.call({
                        op: "propose",
                        object: h.article,
                        source: h.source,
                        base: h.version,
                        text,
                      });
                      show(undefined);
                    }
                  })
                }
              >
                提交建议
              </button>
            )}
          </section>
        );
      })}
      {!agent && <button onClick={() => run(refresh)}>查看建议与撤销</button>}
      {Object.entries(reviews).map(([proposal, c]) => (
        <section key={proposal}>
          <p>
            {c.object} · {c.after.agent} · p.{c.page} · {c.after.source} ·{" "}
            {c.after.hash}
          </p>
          <blockquote>{c.quote}</blockquote>
          <del>{c.before?.text || "空"}</del> → <ins>{c.after.text}</ins>
          <button
            onClick={() =>
              run(async () => {
                await client.call({
                  op: c.state === "pending" ? "applyReview" : "undoReview",
                  object: c.object,
                  proposal,
                });
                show(undefined);
                await refresh();
              })
            }
          >
            {c.state === "pending" ? "确认应用推断" : "撤销推断"}
          </button>
        </section>
      ))}
    </details>
  );
}

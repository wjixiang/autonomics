import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { generate, newNote, type Source } from "@/features/research";
import { returnToSource } from "@/features/wiki";
import { answer, stance } from "./answer";

export function EvidenceQA({
  run,
  onPreview,
}: {
  run: (task: () => Promise<void>) => Promise<void>;
  onPreview: (topic: string, quotes: Source[]) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [hybrid, mix] = useState(false);
  const [result, show] = useState<Awaited<ReturnType<typeof answer>>>();
  return (
    <details className="rounded border p-2">
      <summary>证据问答 / Evidence Q&A</summary>
      <Input
        placeholder="问题关键词、DOI 或 NOT 条件 / Query"
        value={query}
        onChange={(e) => {
          show(undefined);
          setQuery(e.target.value);
        }}
      />
      <label>
        <input
          type="checkbox"
          checked={hybrid}
          onChange={(e) => {
            show(undefined);
            mix(e.target.checked);
          }}
        />{" "}
        本地混合检索 / Local hybrid
      </label>
      <Button
        disabled={!query.trim()}
        onClick={() =>
          run(async () => {
            show(undefined);
            show(await answer(query, hybrid));
          })
        }
      >
        查找原文 / Find evidence
      </Button>
      {result && (
        <div className="max-h-72 space-y-2 overflow-auto break-words">
          <p>
            {result.mode} · {result.quotes.length}{" "}
            条摘录，立场按原文显式表述标记，待核查 / Excerpts for review
          </p>
          {result.groups.map(([label, refs]) => (
            <div key={label}>
              {label} · {refs.map((n) => "[" + n + "]").join(" ")}
            </div>
          ))}
          {result.more && <p>仅显示前 20 篇 / First 20 hits</p>}
          {(!result.quotes.length || !!result.gaps.length) && (
            <p>
              证据不足或定位不完整 / Evidence gap · {result.gaps.join(", ")}
            </p>
          )}
          {result.quotes.map((s, i) => (
            <article key={s.mark.id}>
              <b>
                [{i + 1}] {stance(s.mark.content)}
              </b>{" "}
              · {s.mark.content}
              <div>
                {s.title} · @{s.citekey} · {s.article} · {s.key} · {s.hash}
              </div>
              <Button
                variant="outline"
                onClick={() =>
                  run(async () => {
                    await returnToSource(
                      generate(newNote(), [s]).note.paragraphs[0],
                    );
                  })
                }
              >
                p. {s.mark.page} · {s.mark.id}
              </Button>
            </article>
          ))}
          {!!result.quotes.length && (
            <Button
              onClick={() => run(() => onPreview(result.topic, result.quotes))}
            >
              预览引用 / Preview excerpts
            </Button>
          )}
        </div>
      )}
    </details>
  );
}

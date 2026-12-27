import { gatewayRequest } from "@/gateway";
import { detail, resolve, sources, type Source } from "@/features/research";
import type {
  SearchRequest,
  SearchPage,
  EvidencePage,
  SemanticStatus,
} from "./bib-search-model";

import { stance } from "@/lib/research-excerpt";
export { stance };
export async function answer(input: string, hybrid = false) {
  const topic = input.trim();
  if (!topic) throw Error("请输入检索问题 / Empty query");
  const doi = /^(?:doi:|https?:\/\/doi.org\/)?(10\.\d{4,9}\/\S+)$/i.exec(
    topic,
  )?.[1];
  const lexical: SearchRequest = {
    query: doi ? "doi:" + doi : topic,
    mode: "lexical",
    page_size: 20,
  };
  let search = lexical;
  let result: SearchPage | undefined;
  if (hybrid && !doi && !/\b(AND|NOT|OR)\b|[:"]/i.test(topic)) {
    try {
      const status: SemanticStatus = await gatewayRequest(
        "GET",
        "/bib/search/semantic",
      );
      if (
        status.phase === "ready" &&
        status.config.enabled &&
        !status.config.allow_remote
      ) {
        const mixed: SearchRequest = {
          mode: "hybrid",
          semantic_query: topic,
          page_size: 20,
        };
        result = await gatewayRequest("POST", "/bib/search/v2", mixed);
        search = mixed;
      }
    } catch {
      /* unconfigured or rebuilding, fall back to local lexical */
    }
  }
  const page: SearchPage =
    result ?? (await gatewayRequest("POST", "/bib/search/v2", lexical));
  const quotes: Source[] = [];
  const gaps: string[] = [];
  for (const hit of page.hits) {
    try {
      const evidence: EvidencePage = await gatewayRequest(
        "POST",
        "/bib/articles/" +
          encodeURIComponent(hit.article_id) +
          "/search-evidence",
        {
          search: { ...search, page_size: 100 },
          index_generation: page.index_generation,
        },
      );
      const selected = sources(await detail(hit.article_id)).filter(
        (s) =>
          ["highlight", "underline"].includes(s.mark.kind) &&
          s.mark.content?.trim() &&
          evidence.evidence.some((e) =>
            doi
              ? e.matched_field === "identifier"
              : e.annotation_id === s.mark.id &&
                e.page === s.mark.page &&
                e.attachment_key === s.key &&
                e.attachment_hash === s.hash,
          ),
      );
      if (!selected.length || evidence.next_cursor) gaps.push(hit.title);
      const checked = new Map<string, boolean>();
      for (const source of selected) {
        if (!checked.has(source.key)) {
          const valid = await resolve(source).then(
            () => true,
            () => false,
          );
          checked.set(source.key, valid);
          if (!valid) gaps.push(hit.title + " · " + source.key);
        }
        if (checked.get(source.key)) quotes.push(source);
      }
    } catch {
      gaps.push(hit.title);
    }
  }
  const groups = new Map<string, number[]>();
  quotes.forEach((s, i) => {
    const label = stance(s.mark.content);
    groups.set(label, [...(groups.get(label) ?? []), i + 1]);
  });
  return {
    topic,
    mode: search.mode,
    quotes,
    groups: [...groups],
    gaps,
    more: !!page.next_cursor,
  };
}

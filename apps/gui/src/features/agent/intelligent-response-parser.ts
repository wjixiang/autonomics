import { createSerializedMarkdownParser, type ComarkPlugin, type Node } from "comark";
import { textContent } from "comark/utils";
import { renderHtmlFromDocument } from "@comark/html";
import { comarkBaseComponents, comarkBasePlugins } from "@/lib/comark-markdown";
import { createCitationPlugin, wikilinkPlugin } from "@/features/wiki/markdown";
import {
  expandLocalImageLinkPreviews,
  fileLinkPlugin,
  sanitizeAgentHtml,
  splitVisualSegments,
} from "./agent-markdown";

export type ResponsePart =
  | { kind: "markdown"; content: string; blocks?: readonly string[] }
  | { kind: "wiki-demo" | "wiki-demo-pending" | "legacy-ui"; content: string }
  | { kind: "visual"; file: string; title: string | null };

const fenceLanguage = (node: Node | undefined) =>
  Array.isArray(node) && node[0] === "pre" ? String(node[1].language ?? "").toLowerCase() : "";
const closingFence = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/;

// Comark may withhold a delimiter at the end of the stream from its parser.
// Check the original reply tail as well as the parsed fence's source range.
const mathFenceProgress: ComarkPlugin<{ mathFence?: { marker: string; closed: boolean } }> = {
  name: "math-fence-progress",
  post({ tree, tokens, markdown }) {
    const language = fenceLanguage(tree.nodes.at(-1));
    if (language !== "wiki-demo") return;
    const token = tokens.at(-1);
    if (token?.type !== "fence" || !token.map) return;
    const end = markdown.split("\n")[token.map[1] - 1]?.match(closingFence)?.[1];
    tree.meta.mathFence = { marker: token.markup, closed: Boolean(end?.startsWith(token.markup)) };
  },
};

export function createResponseParser() {
  // A parser per message keeps reusable nodes from unrelated streams separate.
  const parse = createSerializedMarkdownParser({ plugins: [...comarkBasePlugins, fileLinkPlugin, wikilinkPlugin(true), createCitationPlugin(), mathFenceProgress] });
  // Cache sanitized HTML per Comark AST block node. During streaming, Comark
  // preserves object identity for completed top-level nodes (`reusableNodes`),
  // so completed blocks skip HTML rendering, KaTeX, and DOMPurify completely.
  const renderedNodeCache = new WeakMap<object, string>();

  const renderNodeHtml = async (
    document: Awaited<ReturnType<typeof parse>>,
    node: Node,
  ): Promise<string> => {
    if (typeof node === "object" && node !== null) {
      const cached = renderedNodeCache.get(node);
      if (cached !== undefined) return cached;
    }
    const html = await renderHtmlFromDocument(
      { ...document, nodes: [node] },
      { components: comarkBaseComponents },
    );
    const clean = sanitizeAgentHtml(html);
    if (typeof node === "object" && node !== null) {
      renderedNodeCache.set(node, clean);
    }
    return clean;
  };

  return async (
    text: string,
    streaming: boolean,
    options?: { expandImageLinks?: boolean },
  ): Promise<ResponsePart[]> => {
    const expandLinks = options?.expandImageLinks ?? true;
    const segments = splitVisualSegments(text);
    const parts: ResponsePart[] = [];
    for (const [segIndex, segment] of segments.entries()) {
      if (segment.kind === "visual") {
        parts.push({
          kind: "visual",
          file: segment.directive.file,
          title: segment.directive.title,
        });
        continue;
      }
      const isTail = segIndex === segments.length - 1;
      const expanded = expandLinks ? expandLocalImageLinkPreviews(segment.text) : segment.text;
      const document = await parse(expanded, { streaming: streaming && isTail });
      const fence = document.meta.mathFence;
      let pendingDemoFence = false;
      if (streaming && isTail && fence && !fence.closed) {
        const trimmed = segment.text.trimEnd();
        const closing = trimmed.slice(trimmed.lastIndexOf("\n") + 1).match(closingFence)?.[1];
        pendingDemoFence = !closing?.startsWith(fence.marker);
      }
      let prose: Node[] = [];
      const flush = async () => {
        if (!prose.length) return;
        const blocks: string[] = [];
        for (const node of prose) {
          const clean = await renderNodeHtml(document, node);
          if (clean) blocks.push(clean);
        }
        if (blocks.length > 0) {
          parts.push({
            kind: "markdown",
            content: blocks.length === 1 ? blocks[0] : blocks.join(""),
            ...(streaming && isTail && blocks.length > 1 ? { blocks } : {}),
          });
        }
        prose = [];
      };
      for (const [index, node] of document.nodes.entries()) {
        const language = fenceLanguage(node);
        if (language === "wiki-demo") {
          await flush();
          const pending = index === document.nodes.length - 1 && pendingDemoFence;
          parts.push({ kind: pending ? `${language}-pending` : language, content: textContent(node) });
        } else if (language === "generative-ui") {
          await flush();
          parts.push({ kind: "legacy-ui", content: textContent(node) });
        } else prose.push(node);
      }
      await flush();
    }
    return parts;
  };
}

import i18next from "i18next";

export type CitationStyle = "apa" | "vancouver" | "gb7714" | "authorDate";
export type CslItem = {
  id: string;
  type: string;
  title?: string;
  [key: string]: unknown;
};
/** Bundled CSL assets run locally; no citation contents are sent to third parties. */
export async function renderCitations(
  items: CslItem[],
  style: CitationStyle,
  citationIds?: string[],
) {
  const { parseStyle, bundled, engine } = await import("./writing/styles");
  const indexed = new Map(items.map((item) => [String(item.id), item]));
  const processor = engine(parseStyle(bundled[style]), [], items);
  processor.updateItems([...indexed.keys()]);
  const citation = processor.makeCitationCluster(
    (citationIds ?? [...indexed.keys()]).map((id) => ({ id })),
  );
  const rendered = processor.makeBibliography();
  if (!rendered)
    throw new Error(i18next.t("bibliography:citationRenderer.noBibliography"));
  return { citation, bibliography: rendered[1].join("\n").trim() };
}

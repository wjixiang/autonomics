import type { Paragraph, ViewerOutline } from "@p10node/office-engine";

type Anchor = { id: string; title: string };
type Section = Anchor & { level: number; count: number; references: boolean };

const references = /^(?:references(?: cited)?|bibliography|literature cited|参考文献)$/i;
const commonHeading = /^(?:abstract|summary|keywords|introduction|background|(?:materials and )?methods|methodology|results(?: and discussion)?|discussion|conclusions?|limitations|acknowledg[e]?ments|funding|data availability|conflicts? of interest|supplementary (?:information|materials?)|appendix|摘要|关键词|引言|绪论|背景|材料与方法|方法|结果(?:与讨论)?|讨论|结论|致谢|附录|补充材料)$/i;
const caption = /^(?:(?:fig(?:ure)?\.?|table|图|表)\s*S?\d+[a-z]?(?=$|[\s.:：、。])|(?:图|表)\s*[一二三四五六七八九十]+[\s.:：、。])/i;
const unfinished = /\b(?:TODO|TBD|FIXME|XXX+|citation needed)\b|待补(?:充)?|待引用|待完善|\?{2,}|？{2,}|Error! (?:Reference source not found|Bookmark not defined)|错误[!！]未找到引用源/i;

// Estimate manuscript length across run boundaries. Count Han characters individually
// and keep hyphenated words, contractions and decimal numbers together.
function wordCount(text: string) {
  const spaced = text.replace(/\p{Script=Han}/gu, " $& ");
  return spaced.match(/[\p{L}\p{M}\p{N}]+(?:[-’'.][\p{L}\p{M}\p{N}]+)*/gu)?.length ?? 0;
}

export function manuscriptIndex(rows: { pa: string; p: Paragraph }[], outline: ViewerOutline | null, bibliography?: string) {
  const headings = new Map(outline?.items.map(item => [item.id, item.level]));
  const sections: Section[] = [];
  const captions: Anchor[] = [];
  const checks: Anchor[] = [];
  const parents: Section[] = [];
  let total = 0, body = 0;
  for (const { pa, p } of rows) {
    const text = p.runs.map(run => {
      if ("tc" in run && run.tc?.k === "del") return "";
      return run.t === "text" ? run.text : " ";
    }).join("").trim();
    if (!text) continue;
    const id = pa.split(".")[0];
    const label = text.replace(/^\d+(?:\.\d+)*[.)、]?\s*/, "").replace(/[:：]$/, "").trim();
    const generated = pa === bibliography;
    const isReferences = generated || references.test(label);
    const level = headings.get(pa) ?? (isReferences || commonHeading.test(label) ? 0 : undefined);
    const isHeading = pa === id && level !== undefined;
    if ((isHeading && !(generated && parents.at(-1)?.references)) || !sections.length) {
      const depth = isHeading ? level : 0;
      while (parents.length && parents.at(-1)!.level >= depth) parents.pop();
      const title = generated ? (/^(References|参考文献)\n/.exec(text)?.[1] ?? "References") : text;
      const section = { id, title: isHeading ? title : "", level: depth, count: 0,
        references: isReferences || !!parents.at(-1)?.references };
      parents.push(section);
      sections.push(section);
    }
    const count = wordCount(text);
    total += count;
    if (!parents.at(-1)?.references) body += count;
    for (const section of parents) section.count += count;
    if (pa === id && (/^caption$/i.test(p.sid ?? "") || caption.test(text))) {
      captions.push({ id, title: text });
    }
    const match = unfinished.exec(text);
    if (match) {
      const start = Math.max(0, match.index - 24);
      checks.push({ id, title: (start ? "…" : "") + text.slice(start, match.index + 80) });
    }
  }
  return { sections, captions, checks, total, body };
}

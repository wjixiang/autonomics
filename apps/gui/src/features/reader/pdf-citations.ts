import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from "pdfjs-dist";

export type RectBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type ResolvedCitationEntry = {
  id: string;
  label?: string;
  text: string;
  page: number;
  pdfY?: number;
  doi?: string;
  url?: string;
};

export type PageCitationTarget = {
  id: string;
  page: number;
  /** Wrapper-local coordinates in display pixels at the page's current viewport. */
  rect: RectBox;
  /** Approximate position in PDF coordinates (used to ignore targets inside References). */
  pdfX?: number;
  pdfY?: number;
  markerText: string;
  source: "link" | "text";
  dest?: string | unknown[];
  numbers?: number[];
  alphaKeys?: string[];
  authorYears?: Array<{ author: string; year: string }>;
};

type RawTextItem = {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
};

type PageLine = {
  page: number;
  column: number;
  ty: number;
  yTop: number;
  yBottom: number;
  xLeft: number;
  xRight: number;
  fontSize: number;
  text: string;
};

type ParsedReferenceEntry = ResolvedCitationEntry & {
  number?: number;
  alphaKey?: string;
  column: number;
  yTop: number;
  yBottom: number;
  xLeft: number;
};

type ReferenceIndex = {
  entries: ParsedReferenceEntry[];
  byNumber: Map<number, ParsedReferenceEntry>;
  byAlphaKey: Map<string, ParsedReferenceEntry>;
  byAuthorYear: Map<string, ParsedReferenceEntry[]>;
  byPage: Map<number, ParsedReferenceEntry[]>;
  refPages: Set<number>;
  refStartPage: number | null;
  refStartY: number | null;
  refStartColumn: number;
  refStartSplitX: number | null;
  refEndPage: number | null;
};

const REFERENCE_HEADING_RE =
  /^(?:(?:\d+|[IVXLCDM]+)\.?\s+)?(references|bibliography|works\s+cited|literature\s+cited|cited\s+literature|references\s+and\s+notes|reference\s+list|selected\s+references|参考文献|引用文献|参考资料|主要参考文献)\s*:?\s*$/i;

const REFERENCE_COMPACT_HEADING_RE =
  /^(?:\d+\.?)?(references|bibliography|workscited|literaturecited|referencelist|参考文献|引用文献)$/i;

const POST_REFERENCE_HEADING_RE =
  /^(?:(?:[A-Z]|\d+|[IVXLCDM]+)\.?\s+)?(appendix|appendices|supplementary\s+(?:material|materials|information|data|figures|tables|notes|methods)|supporting\s+information|acknowledg?ments?|author\s+contributions?|competing\s+interests?|conflict\s+of\s+interest|ethics\s+statement|broader\s+impact|data\s+availability|code\s+availability|funding|glossary|index|附录|致谢|补充材料)\b/i;

const NON_CITATION_DEST_RE =
  /^(?:section|subsection|subsubsection|paragraph|subparagraph|chapter|part|sec|fig|figure|subfigure|tab|table|eq|equation|alg|algorithm|thm|theorem|lem|lemma|def|definition|prop|proposition|cor|corollary|rem|remark|ex|example|app|appendix|page|toc|lof|lot|lst|listing|hfootnote|Item)[\W_.:-]/i;

const CITATION_DEST_RE =
  /(?:^|[\W_.:-])(?:cite|bib|biblio|ref|refitem|reference|cr\d|bb\d|b\d{1,4}|r\d{1,4}|cit\d|endnote|fn\d)/i;

const NON_CITATION_PREFIX_RE =
  /(?:\b(?:figs?\.?|figures?|tables?|tabs?\.?|secs?\.?|sections?|eqs?\.?|equations?|algs?\.?|algorithms?|chs?\.?|chapters?|apps?\.?|appendi(?:x|ces)|theorems?|thms?\.?|lemmas?|props?\.?|propositions?|defs?\.?|definitions?|corollar(?:y|ies)|cors?\.?|lines?|pages?|pp?\.|steps?|parts?|listings?|panels?|schemes?|box|boxes)|§|图|表|式|公式|第\s*)\s*\(?$/i;

const NON_CITATION_MARKER_RE =
  /^(?:figs?\.?|figures?|tables?|tabs?\.?|secs?\.?|sections?|eqs?\.?|equations?|algs?\.?|algorithms?|chs?\.?|chapters?|apps?\.?|appendix|theorem|lemma|proposition|definition|corollary|page|§|图|表|式|第)/i;

const BRACKET_NUM_RE = /[\[［](\d{1,3}(?:\s*[-–—−,，、;；]\s*\d{1,3})*)[\]］]/g;
const BRACKET_ALPHA_RE = /[\[［]([A-Za-z][A-Za-z0-9+\-']{1,12}(?:\s*[,;]\s*[A-Za-z][A-Za-z0-9+\-']{1,12})*)[\]］]/g;
const AUTHOR_YEAR_RE =
  /\b([A-Z\u00C0-\u024F][a-zA-Z\u00C0-\u024F'\-]{1,24})(?:\s+(?:et\s+al\.?|(?:&|and)\s+[A-Z\u00C0-\u024F][a-zA-Z\u00C0-\u024F'\-]{1,24}))?,?\s*\(?((?:19|20)\d{2}[a-z]?)\)?/g;

const SUPERSCRIPT_EXCLUDE_PREFIX_RE =
  /(?:\^|×|·|⋅|\b10|\b[eE]|\b[a-zA-Z]|\b(?:cm|mm|km|nm|µm|μm|ms|ns|ps|kg|mg|ug|µg|μg|mol|mL|dL|kPa|MPa|GPa|Hz|kHz|MHz|GHz|eV|keV|MeV|GeV|°C|°F|rad|mol|m|s|g|L|K|N|J|W|V|A|Ω|Pa|bar|atm))\s*$/;

const MAX_SCAN_PAGES_FULL = 80;
const TAIL_SCAN_WINDOW = 30;
const MAX_RANGE_EXPANSION = 20;

export function parseCitationNumbers(raw: string): number[] {
  const cleaned = raw.replace(/^[\[\(［（\s]+|[\]\)］）\s]+$/g, "").trim();
  if (!cleaned) return [];
  if (!/^\d{1,3}(?:\s*[-–—−,，、;；]\s*\d{1,3})*$/.test(cleaned)) return [];

  const numbers: number[] = [];
  const seen = new Set<number>();
  const parts = cleaned.split(/\s*[,，、;；]\s*/);
  for (const part of parts) {
    const rangeMatch = part.match(/^(\d{1,3})\s*[-–—−]\s*(\d{1,3})$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start >= 1 && end >= start && end - start <= MAX_RANGE_EXPANSION) {
        for (let value = start; value <= end; value += 1) {
          if (!seen.has(value)) {
            seen.add(value);
            numbers.push(value);
          }
        }
      } else if (start >= 1 && !seen.has(start)) {
        seen.add(start);
        numbers.push(start);
      }
      continue;
    }
    const single = Number(part);
    if (Number.isInteger(single) && single >= 1 && single <= 999 && !seen.has(single)) {
      seen.add(single);
      numbers.push(single);
    }
  }
  return numbers;
}

function normalizeSurname(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9'-]/g, "");
}

function extractDoiAndUrl(text: string): { doi?: string; url?: string } {
  const doiMatch = text.match(/\b(10\.\d{4,9}\/[^\s,;)\]"']+)/i);
  const doi = doiMatch?.[1]?.replace(/[.)\].,;]+$/, "");
  const urlMatch = text.match(/\b(https?:\/\/[^\s)\]"']+)/i);
  const url = urlMatch?.[1]?.replace(/[.)\].,;]+$/, "");
  return { doi: doi || undefined, url: url || undefined };
}

function isReferenceHeading(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 64) return false;
  // Reject Table of Contents lines such as "References ...... 12"
  if (/\.{3,}\s*\d+\s*$/.test(trimmed) || /\s+\d{1,4}\s*$/.test(trimmed)) return false;
  if (REFERENCE_HEADING_RE.test(trimmed)) return true;
  // Catch spaced-out small-caps headings like "R E F E R E N C E S".
  const compact = trimmed.replace(/\s+/g, "");
  return compact.length <= 24 && REFERENCE_COMPACT_HEADING_RE.test(compact);
}

function isPostReferenceHeading(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (/^[\[［]\d+[\]］]/.test(trimmed)) return false;
  return POST_REFERENCE_HEADING_RE.test(trimmed);
}

function toRawTextItems(items: unknown[]): RawTextItem[] {
  const result: RawTextItem[] = [];
  for (const item of items) {
    if (
      item &&
      typeof item === "object" &&
      "str" in item &&
      typeof (item as RawTextItem).str === "string" &&
      "transform" in item &&
      Array.isArray((item as RawTextItem).transform) &&
      (item as RawTextItem).transform.length >= 6
    ) {
      const raw = item as RawTextItem;
      if (raw.str.length > 0) result.push(raw);
    }
  }
  return result;
}

function itemFontSize(item: RawTextItem): number {
  const [a, b, c, d] = item.transform;
  return Math.hypot(a, b) || item.height || Math.hypot(c, d) || 10;
}

function itemWidth(item: RawTextItem, fontSize: number): number {
  return item.width > 0 ? item.width : item.str.length * fontSize * 0.48;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
  return sorted[index];
}

function detectTwoColumnSplit(items: RawTextItem[], viewBox: number[]): number | null {
  const [x0, y0, x1, y1] = viewBox;
  const pageWidth = Math.abs(x1 - x0);
  const pageHeight = Math.abs(y1 - y0);
  if (pageWidth <= 0 || pageHeight <= 0) return null;
  const midX = x0 + pageWidth / 2;
  const minY = y0 + pageHeight * 0.07;
  const maxY = y1 - pageHeight * 0.07;

  let leftCount = 0;
  let rightCount = 0;
  let crossingCount = 0;
  const leftXs: number[] = [];
  const rightXs: number[] = [];

  for (const item of items) {
    if (!item.str.trim()) continue;
    const tx = item.transform[4];
    const ty = item.transform[5];
    if (ty < minY || ty > maxY) continue;
    const fontSize = itemFontSize(item);
    const width = itemWidth(item, fontSize);
    const right = tx + width;
    if (right <= midX + 8) {
      leftCount += 1;
      leftXs.push(tx);
    } else if (tx >= midX - 8) {
      rightCount += 1;
      rightXs.push(tx);
    } else {
      crossingCount += 1;
    }
  }

  const total = leftCount + rightCount + crossingCount;
  if (leftCount < 6 || rightCount < 6 || total === 0) return null;
  if (crossingCount / total > 0.14) return null;

  const leftStart = percentile(leftXs, 0.1);
  const rightStart = percentile(rightXs, 0.1);
  if (rightStart - leftStart < pageWidth * 0.28) return null;
  return midX;
}

function buildColumnLines(page: number, column: number, items: RawTextItem[], viewBox: number[]): PageLine[] {
  const [, y0, , y1] = viewBox;
  const pageHeight = Math.abs(y1 - y0);
  const sorted = [...items].sort((a, b) => b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4]);

  type Bucket = {
    ty: number;
    fontSize: number;
    items: Array<{ item: RawTextItem; tx: number; ty: number; fontSize: number; width: number; height: number }>;
  };

  const buckets: Bucket[] = [];
  for (const item of sorted) {
    if (!item.str.trim()) continue;
    const tx = item.transform[4];
    const ty = item.transform[5];
    const fontSize = itemFontSize(item);
    const width = itemWidth(item, fontSize);
    const height = item.height > 0 ? item.height : fontSize;

    let matched: Bucket | undefined;
    for (let i = buckets.length - 1; i >= Math.max(0, buckets.length - 6); i -= 1) {
      const bucket = buckets[i];
      const tolerance = Math.max(Math.min(bucket.fontSize, fontSize) * 0.45, 3);
      if (Math.abs(bucket.ty - ty) <= tolerance) {
        matched = bucket;
        break;
      }
    }
    if (matched) {
      matched.items.push({ item, tx, ty, fontSize, width, height });
    } else {
      buckets.push({ ty, fontSize, items: [{ item, tx, ty, fontSize, width, height }] });
    }
  }

  const lines: PageLine[] = [];
  for (const bucket of buckets) {
    bucket.items.sort((a, b) => a.tx - b.tx);
    let text = "";
    let prevRight = Number.NEGATIVE_INFINITY;
    let xLeft = Number.POSITIVE_INFINITY;
    let xRight = Number.NEGATIVE_INFINITY;
    let yTop = Number.NEGATIVE_INFINITY;
    let yBottom = Number.POSITIVE_INFINITY;

    for (const part of bucket.items) {
      const str = part.item.str;
      if (text.length > 0) {
        const gap = part.tx - prevRight;
        const needsSpace =
          gap > Math.max(part.fontSize * 0.14, 1.2) &&
          !/\s$/.test(text) &&
          !/^\s/.test(str);
        if (needsSpace) text += " ";
      }
      text += str;
      prevRight = Math.max(prevRight, part.tx + part.width);
      xLeft = Math.min(xLeft, part.tx);
      xRight = Math.max(xRight, part.tx + part.width);
      yTop = Math.max(yTop, part.ty + part.height);
      yBottom = Math.min(yBottom, part.ty - part.height * 0.2);
    }

    const cleaned = text.replace(/\s+/g, " ").trim();
    if (!cleaned) continue;

    // Filter running page numbers at the extreme top/bottom margins.
    const nearMargin = bucket.ty < y0 + pageHeight * 0.065 || bucket.ty > y1 - pageHeight * 0.055;
    if (nearMargin && (/^-?\s*\d{1,4}\s*-?$/.test(cleaned) || /^page\s+\d+$/i.test(cleaned))) {
      continue;
    }

    lines.push({
      page,
      column,
      ty: bucket.ty,
      yTop,
      yBottom,
      xLeft,
      xRight,
      fontSize: bucket.fontSize,
      text: cleaned,
    });
  }

  lines.sort((a, b) => b.ty - a.ty);
  return lines;
}

function extractPageLines(page: number, items: RawTextItem[], viewBox: number[]): PageLine[] {
  const splitX = detectTwoColumnSplit(items, viewBox);
  if (splitX === null) {
    return buildColumnLines(page, 0, items, viewBox);
  }

  const leftItems: RawTextItem[] = [];
  const rightItems: RawTextItem[] = [];
  const spanningItems: RawTextItem[] = [];
  for (const item of items) {
    if (!item.str.trim()) continue;
    const tx = item.transform[4];
    const width = itemWidth(item, itemFontSize(item));
    const right = tx + width;
    if (tx < splitX - 18 && right > splitX + 18) {
      spanningItems.push(item);
    } else if (tx + width / 2 < splitX) {
      leftItems.push(item);
    } else {
      rightItems.push(item);
    }
  }

  const spanningLines = buildColumnLines(page, -1, spanningItems, viewBox);
  const leftLines = buildColumnLines(page, 0, leftItems, viewBox);
  const rightLines = buildColumnLines(page, 1, rightItems, viewBox);

  // Full-width headings above both columns come first; full-width footers go after.
  const firstColY = Math.max(leftLines[0]?.ty ?? -Infinity, rightLines[0]?.ty ?? -Infinity);
  const topSpanning = spanningLines.filter((line) => line.ty >= firstColY - 6);
  const bottomSpanning = spanningLines.filter((line) => line.ty < firstColY - 6);
  return [...topSpanning, ...leftLines, ...rightLines, ...bottomSpanning];
}

function joinReferenceLines(lines: string[]): string {
  let result = "";
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!result) {
      result = line;
      continue;
    }
    // Rejoin soft-hyphenated words across line wraps unless it looks like a DOI/URL.
    const endsWithWordHyphen =
      /[A-Za-z]-$/.test(result) &&
      !/\b(?:10\.\d{4,9}\/|https?:\/\/)\S*$/.test(result) &&
      /^[a-z]/.test(line);
    if (endsWithWordHyphen) {
      result = result.slice(0, -1) + line;
    } else {
      result = `${result} ${line}`;
    }
  }
  return result.replace(/\s+/g, " ").trim();
}

function extractAuthorYearsFromReference(text: string): Array<{ author: string; year: string }> {
  const results: Array<{ author: string; year: string }> = [];
  const cleaned = text
    .replace(/^[\[［]\s*[\w+\-']+\s*[\]］]\s*/, "")
    .replace(/^(?:\(\d+\)|\d+[.)])\s+/, "")
    .trim();
  if (!cleaned) return results;

  const yearMatch = cleaned.match(/\b((?:19|20)\d{2}[a-z]?)\b/);
  if (!yearMatch) return results;
  const year = yearMatch[1];

  // Try "Surname, F." first, then fall back to the first capitalized surname token.
  const commaSurname = cleaned.match(/^([A-Z\u00C0-\u024F][a-zA-Z\u00C0-\u024F'\-]+(?:\s+[A-Z\u00C0-\u024F][a-zA-Z\u00C0-\u024F'\-]+)?),/);
  const initialSurname = cleaned.match(/^(?:[A-Z]\.\s*)+([A-Z\u00C0-\u024F][a-zA-Z\u00C0-\u024F'\-]{1,24})/);
  const firstWord = cleaned.match(/^([A-Z\u00C0-\u024F][a-zA-Z\u00C0-\u024F'\-]{1,24})\b/);
  const candidate = commaSurname?.[1]?.split(/\s+/).at(-1) ?? initialSurname?.[1] ?? firstWord?.[1];
  if (candidate) {
    const normalized = normalizeSurname(candidate);
    if (normalized.length >= 2) results.push({ author: normalized, year });
  }
  return results;
}

type ReferenceStyle = "bracket-num" | "dot-num" | "bare-num" | "alpha-key" | "author-year";

function detectReferenceStyle(lines: PageLine[]): ReferenceStyle {
  const sample = lines.slice(0, Math.min(lines.length, 40));
  let bracketNum = 0;
  let dotNum = 0;
  let bareNum = 0;
  let alphaKey = 0;
  let bareExpected = 1;

  for (const line of sample) {
    if (/^[\[［]\d{1,4}[\]］](?:\s|$)/.test(line.text)) {
      bracketNum += 1;
    } else if (/^[\[［][A-Za-z][A-Za-z0-9+\-']{1,14}[\]］](?:\s|$)/.test(line.text)) {
      alphaKey += 1;
    } else {
      const dotMatch = line.text.match(/^(?:\((\d{1,4})\)|(\d{1,4})[.)])\s+\S/);
      if (dotMatch) {
        const num = Number(dotMatch[1] ?? dotMatch[2]);
        if (num >= 1 && num <= 50) dotNum += 1;
      } else {
        const bareMatch = line.text.match(/^(\d{1,4})\s+[A-Z\u00C0-\u024F\u4e00-\u9fff]/);
        if (bareMatch && Number(bareMatch[1]) === bareExpected) {
          bareNum += 1;
          bareExpected += 1;
        }
      }
    }
  }

  if (bracketNum >= 2 && bracketNum >= dotNum && bracketNum >= alphaKey) return "bracket-num";
  if (alphaKey >= 2 && alphaKey >= dotNum) return "alpha-key";
  if (dotNum >= 2) return "dot-num";
  if (bareNum >= 2) return "bare-num";
  if (bracketNum === 1) return "bracket-num";
  if (alphaKey === 1) return "alpha-key";
  if (dotNum === 1) return "dot-num";
  return "author-year";
}

function parseReferenceLines(lines: PageLine[]): ParsedReferenceEntry[] {
  if (!lines.length) return [];
  const style = detectReferenceStyle(lines);
  const entries: ParsedReferenceEntry[] = [];

  type Draft = {
    number?: number;
    alphaKey?: string;
    label?: string;
    page: number;
    column: number;
    yTop: number;
    yBottom: number;
    xLeft: number;
    lines: string[];
  };

  let current: Draft | null = null;
  let lastNum = 0;

  const commit = () => {
    if (!current) return;
    const text = joinReferenceLines(current.lines);
    if (!text) {
      current = null;
      return;
    }
    const { doi, url } = extractDoiAndUrl(text);
    const id = current.number !== undefined
      ? `ref-num-${current.number}`
      : current.alphaKey
        ? `ref-key-${current.alphaKey.toLowerCase()}`
        : `ref-idx-${entries.length + 1}`;
    entries.push({
      id,
      number: current.number,
      alphaKey: current.alphaKey,
      label: current.label,
      text,
      page: current.page,
      pdfY: current.yTop,
      column: current.column,
      yTop: current.yTop,
      yBottom: current.yBottom,
      xLeft: current.xLeft,
      doi,
      url,
    });
    current = null;
  };

  // Precompute column margins and vertical line spacing for author-year splitting.
  const colLefts = new Map<string, number>();
  const colGaps = new Map<string, number>();
  if (style === "author-year") {
    const grouped = new Map<string, PageLine[]>();
    for (const line of lines) {
      const key = `${line.page}:${line.column}`;
      const list = grouped.get(key) ?? [];
      list.push(line);
      grouped.set(key, list);
    }
    for (const [key, list] of grouped) {
      colLefts.set(key, percentile(list.map((l) => l.xLeft), 0.15));
      const gaps: number[] = [];
      for (let i = 1; i < list.length; i += 1) {
        const gap = list[i - 1].ty - list[i].ty;
        if (gap > 2 && gap < 40) gaps.push(gap);
      }
      colGaps.set(key, median(gaps) || 12);
    }
  }

  let prevLine: PageLine | null = null;

  for (const line of lines) {
    let startedNew = false;

    if (style === "bracket-num") {
      const match = line.text.match(/^[\[［](\d{1,4})[\]］]\s*(.*)$/);
      if (match) {
        const num = Number(match[1]);
        const plausible = num >= 1 && num <= 999 && (lastNum === 0 ? num <= 50 : num <= lastNum + 30);
        if (plausible) {
          commit();
          lastNum = Math.max(lastNum, num);
          current = {
            number: num,
            label: `[${num}]`,
            page: line.page,
            column: line.column,
            yTop: line.yTop,
            yBottom: line.yBottom,
            xLeft: line.xLeft,
            lines: match[2] ? [match[2]] : [],
          };
          startedNew = true;
        }
      }
    } else if (style === "dot-num") {
      const match = line.text.match(/^(?:\((\d{1,4})\)|(\d{1,4})[.)])\s+(.+)$/);
      if (match) {
        const num = Number(match[1] ?? match[2]);
        const plausible =
          num >= 1 &&
          num <= 999 &&
          (lastNum === 0 ? num <= 10 : num > lastNum && num <= lastNum + 15);
        if (plausible) {
          commit();
          lastNum = num;
          current = {
            number: num,
            label: `[${num}]`,
            page: line.page,
            column: line.column,
            yTop: line.yTop,
            yBottom: line.yBottom,
            xLeft: line.xLeft,
            lines: [match[3]],
          };
          startedNew = true;
        }
      }
    } else if (style === "bare-num") {
      const match = line.text.match(/^(\d{1,4})\s+([A-Z\u00C0-\u024F\u4e00-\u9fff].+)$/);
      if (match) {
        const num = Number(match[1]);
        const plausible = lastNum === 0 ? num === 1 : num === lastNum + 1 || num === lastNum + 2;
        if (plausible) {
          commit();
          lastNum = num;
          current = {
            number: num,
            label: `[${num}]`,
            page: line.page,
            column: line.column,
            yTop: line.yTop,
            yBottom: line.yBottom,
            xLeft: line.xLeft,
            lines: [match[2]],
          };
          startedNew = true;
        }
      }
    } else if (style === "alpha-key") {
      const match = line.text.match(/^[\[［]([A-Za-z][A-Za-z0-9+\-']{1,14})[\]］]\s*(.*)$/);
      if (match) {
        commit();
        const key = match[1];
        current = {
          alphaKey: key,
          label: `[${key}]`,
          page: line.page,
          column: line.column,
          yTop: line.yTop,
          yBottom: line.yBottom,
          xLeft: line.xLeft,
          lines: match[2] ? [match[2]] : [],
        };
        startedNew = true;
      }
    } else {
      // Author-year (unnumbered) style
      const colKey = `${line.page}:${line.column}`;
      const baseLeft = colLefts.get(colKey) ?? line.xLeft;
      const baseGap = colGaps.get(colKey) ?? 12;
      const sameCol = prevLine && prevLine.page === line.page && prevLine.column === line.column;
      const gap = sameCol ? prevLine!.ty - line.ty : 0;
      const atLeftMargin = line.xLeft <= baseLeft + 4.5;
      const prevWasIndented = prevLine !== null && prevLine.xLeft > baseLeft + 5.5;
      const largeGap = sameCol && gap > baseGap * 1.32;
      const prevEndedEntry = !prevLine || /[.)"\d]$/.test(prevLine.text);
      const startsWithAuthor = /^[A-Z\u00C0-\u024F][a-zA-Z\u00C0-\u024F'\-]+(?:,\s+[A-Z]|\s+[A-Z]\.)/.test(line.text);

      if (!current || (atLeftMargin && (prevWasIndented || largeGap || (prevEndedEntry && startsWithAuthor)))) {
        commit();
        current = {
          page: line.page,
          column: line.column,
          yTop: line.yTop,
          yBottom: line.yBottom,
          xLeft: line.xLeft,
          lines: [line.text],
        };
        startedNew = true;
      }
    }

    if (!startedNew && current) {
      current.lines.push(line.text);
      if (line.page === current.page && line.column === current.column) {
        current.yBottom = Math.min(current.yBottom, line.yBottom);
      }
    }
    prevLine = line;
  }

  commit();
  return entries;
}

function rectOverlapRatio(a: RectBox, b: RectBox): number {
  const x1 = Math.max(a.left, b.left);
  const y1 = Math.max(a.top, b.top);
  const x2 = Math.min(a.left + a.width, b.left + b.width);
  const y2 = Math.min(a.top + a.height, b.top + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  const intersection = (x2 - x1) * (y2 - y1);
  const minArea = Math.min(a.width * a.height, b.width * b.height);
  return minArea > 0 ? intersection / minArea : 0;
}

function pdfRectToViewportBox(pdfRect: number[], viewport: PageViewport): RectBox | null {
  const [vx1, vy1] = viewport.convertToViewportPoint(pdfRect[0], pdfRect[1]);
  const [vx2, vy2] = viewport.convertToViewportPoint(pdfRect[2], pdfRect[3]);
  const left = Math.min(vx1, vx2);
  const top = Math.min(vy1, vy2);
  const width = Math.abs(vx2 - vx1);
  const height = Math.abs(vy2 - vy1);
  if (width < 2 || height < 2) return null;
  return { left, top, width, height };
}

function extractLinkContextText(
  pdfRect: number[],
  items: RawTextItem[],
): { linkText: string; prefixText: string } {
  const [rx1, ry1, rx2, ry2] = [
    Math.min(pdfRect[0], pdfRect[2]),
    Math.min(pdfRect[1], pdfRect[3]),
    Math.max(pdfRect[0], pdfRect[2]),
    Math.max(pdfRect[1], pdfRect[3]),
  ];
  const midY = (ry1 + ry2) / 2;
  const rHeight = Math.max(ry2 - ry1, 8);

  const inside: Array<{ tx: number; str: string }> = [];
  const before: Array<{ tx: number; right: number; str: string }> = [];

  for (const item of items) {
    if (!item.str) continue;
    const tx = item.transform[4];
    const ty = item.transform[5];
    const fontSize = itemFontSize(item);
    const width = itemWidth(item, fontSize);
    const height = item.height > 0 ? item.height : fontSize;
    const itemBottom = ty - height * 0.25;
    const itemTop = ty + height * 1.05;
    const itemRight = tx + width;

    // Check vertical overlap with the link rect.
    const yOverlap = Math.min(ry2 + 2, itemTop) - Math.max(ry1 - 2, itemBottom);
    const sameBaseline = Math.abs(ty + height * 0.4 - midY) <= Math.max(rHeight, height) * 0.7;
    if (yOverlap <= 0 && !sameBaseline) continue;

    // Horizontal overlap -> part of link text (possibly substring of a larger span).
    const xOverlap = Math.min(rx2 + 1.5, itemRight) - Math.max(rx1 - 1.5, tx);
    if (xOverlap > 0 && item.str.length > 0 && width > 0) {
      const startFrac = Math.max(0, (rx1 - 1.5 - tx) / width);
      const endFrac = Math.min(1, (rx2 + 1.5 - tx) / width);
      const startIdx = Math.floor(startFrac * item.str.length);
      const endIdx = Math.ceil(endFrac * item.str.length);
      const slice = item.str.slice(startIdx, endIdx);
      if (slice.trim()) inside.push({ tx: Math.max(tx, rx1), str: slice });
      if (startIdx > 0) {
        before.push({ tx, right: rx1, str: item.str.slice(0, startIdx) });
      }
    } else if (itemRight <= rx1 + 2 && rx1 - itemRight <= 110) {
      before.push({ tx, right: itemRight, str: item.str });
    }
  }

  inside.sort((a, b) => a.tx - b.tx);
  before.sort((a, b) => a.tx - b.tx);

  return {
    linkText: inside.map((p) => p.str).join("").replace(/\s+/g, " ").trim(),
    prefixText: before.map((p) => p.str).join(" ").replace(/\s+/g, " ").trim(),
  };
}

function extractTextLayerCitationTargets(
  page: number,
  textLayer: HTMLElement,
  wrapper: HTMLElement,
  viewport: PageViewport,
): PageCitationTarget[] {
  const wrapperRect = wrapper.getBoundingClientRect();
  if (wrapperRect.width <= 0 || wrapperRect.height <= 0) return [];
  const scaleX = viewport.width / wrapperRect.width;
  const scaleY = viewport.height / wrapperRect.height;

  type Segment = { node: Text; start: number; end: number };
  type Run = { text: string; segments: Segment[] };

  const runs: Run[] = [];
  let current: Run = { text: "", segments: [] };
  const flushRun = () => {
    if (current.segments.length) runs.push(current);
    current = { text: "", segments: [] };
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const value = textNode.data;
      if (!value) return;
      const start = current.text.length;
      current.text += value;
      current.segments.push({ node: textNode, start, end: start + value.length });
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.classList.contains("reader-text-boundary")) return;
    if (el.tagName === "BR") {
      flushRun();
      return;
    }
    for (const child of el.childNodes) walk(child);
  };

  walk(textLayer);
  flushRun();

  const targets: PageCitationTarget[] = [];
  let seq = 0;

  const rangeForMatch = (run: Run, matchStart: number, matchEnd: number): Range | null => {
    let startNode: Text | null = null;
    let startOffset = 0;
    let endNode: Text | null = null;
    let endOffset = 0;
    for (const seg of run.segments) {
      if (!startNode && matchStart >= seg.start && matchStart < seg.end) {
        startNode = seg.node;
        startOffset = matchStart - seg.start;
      }
      if (matchEnd > seg.start && matchEnd <= seg.end) {
        endNode = seg.node;
        endOffset = matchEnd - seg.start;
        break;
      }
    }
    if (!startNode || !endNode) return null;
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    return range;
  };

  const rectFromRange = (range: Range): { rect: RectBox; pdfX: number; pdfY: number } | null => {
    const rects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
    if (!rects.length) return null;
    // Use the bounding union if on a single visual line (reject huge multi-line accidental spans).
    const left = Math.min(...rects.map((r) => r.left));
    const top = Math.min(...rects.map((r) => r.top));
    const right = Math.max(...rects.map((r) => r.right));
    const bottom = Math.max(...rects.map((r) => r.bottom));
    const width = right - left;
    const height = bottom - top;
    if (width <= 1 || height <= 1 || height > 60) return null;
    const localLeft = left - wrapperRect.left;
    const localTop = top - wrapperRect.top;
    const [pdfX, pdfY] = viewport.convertToPdfPoint(
      (localLeft + width / 2) * scaleX,
      (localTop + height / 2) * scaleY,
    );
    return {
      rect: { left: localLeft, top: localTop, width, height },
      pdfX,
      pdfY,
    };
  };

  for (const run of runs) {
    if (run.text.length < 3) continue;

    // 1. Bracketed numeric citations: [1], [1, 2], [1–3]
    BRACKET_NUM_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = BRACKET_NUM_RE.exec(run.text)) !== null) {
      const prefix = run.text.slice(Math.max(0, match.index - 24), match.index);
      if (NON_CITATION_PREFIX_RE.test(prefix)) continue;
      const numbers = parseCitationNumbers(match[1]);
      if (!numbers.length) continue;
      const range = rangeForMatch(run, match.index, match.index + match[0].length);
      const geom = range && rectFromRange(range);
      if (!geom) continue;
      targets.push({
        id: `p${page}-txt-num-${++seq}`,
        page,
        rect: geom.rect,
        pdfX: geom.pdfX,
        pdfY: geom.pdfY,
        markerText: match[0],
        source: "text",
        numbers,
      });
    }

    // 2. Bracketed alphanumeric citations: [Vas17], [ABC+20]
    BRACKET_ALPHA_RE.lastIndex = 0;
    while ((match = BRACKET_ALPHA_RE.exec(run.text)) !== null) {
      const keys = match[1].split(/\s*[,;]\s*/).map((k) => k.trim()).filter(Boolean);
      if (!keys.length) continue;
      const range = rangeForMatch(run, match.index, match.index + match[0].length);
      const geom = range && rectFromRange(range);
      if (!geom) continue;
      targets.push({
        id: `p${page}-txt-alpha-${++seq}`,
        page,
        rect: geom.rect,
        pdfX: geom.pdfX,
        pdfY: geom.pdfY,
        markerText: match[0],
        source: "text",
        alphaKeys: keys,
      });
    }

    // 3. Author-year citations: (Vaswani et al., 2017) / Smith & Jones (2020)
    AUTHOR_YEAR_RE.lastIndex = 0;
    while ((match = AUTHOR_YEAR_RE.exec(run.text)) !== null) {
      const author = normalizeSurname(match[1]);
      const year = match[2];
      if (author.length < 2) continue;
      const range = rangeForMatch(run, match.index, match.index + match[0].length);
      const geom = range && rectFromRange(range);
      if (!geom) continue;
      targets.push({
        id: `p${page}-txt-ay-${++seq}`,
        page,
        rect: geom.rect,
        pdfX: geom.pdfX,
        pdfY: geom.pdfY,
        markerText: match[0],
        source: "text",
        authorYears: [{ author, year }],
      });
    }
  }

  return targets;
}

function extractSuperscriptTargets(
  page: number,
  items: RawTextItem[],
  viewport: PageViewport,
): PageCitationTarget[] {
  if (items.length < 2) return [];
  const sizes = items
    .filter((item) => item.str.trim().length > 2)
    .map((item) => itemFontSize(item));
  const bodySize = median(sizes);
  if (bodySize < 6) return [];

  const targets: PageCitationTarget[] = [];
  let seq = 0;

  for (let i = 1; i < items.length; i += 1) {
    const item = items[i];
    const trimmed = item.str.trim();
    if (!trimmed || trimmed.length > 14) continue;
    if (!/^[\[(]?\d{1,3}(?:\s*[-–—−,，]\s*\d{1,3})*[\])]?$/.test(trimmed)) continue;

    const size = itemFontSize(item);
    if (size > bodySize * 0.84) continue;

    const tx = item.transform[4];
    const ty = item.transform[5];

    // Find the immediately preceding baseline text item on the same line.
    let prev: RawTextItem | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let j = i - 1; j >= Math.max(0, i - 6); j -= 1) {
      const candidate = items[j];
      if (!candidate.str.trim()) continue;
      const cSize = itemFontSize(candidate);
      if (cSize < bodySize * 0.85) continue;
      const cTy = candidate.transform[5];
      const deltaY = ty - cTy;
      if (deltaY < bodySize * 0.16 || deltaY > bodySize * 0.95) continue;
      const cRight = candidate.transform[4] + itemWidth(candidate, cSize);
      const dx = tx - cRight;
      if (dx >= -4 && dx <= bodySize * 1.4 && dx < bestDist) {
        bestDist = dx;
        prev = candidate;
      }
    }
    if (!prev) continue;
    if (SUPERSCRIPT_EXCLUDE_PREFIX_RE.test(prev.str)) continue;
    if (NON_CITATION_PREFIX_RE.test(prev.str)) continue;

    const numbers = parseCitationNumbers(trimmed);
    if (!numbers.length) continue;

    const width = itemWidth(item, size);
    const height = item.height > 0 ? item.height : size;
    const rect = pdfRectToViewportBox([tx, ty - height * 0.15, tx + width, ty + height * 1.05], viewport);
    if (!rect) continue;

    targets.push({
      id: `p${page}-sup-${++seq}`,
      page,
      rect,
      pdfX: tx + width / 2,
      pdfY: ty,
      markerText: trimmed,
      source: "text",
      numbers,
    });
  }

  return targets;
}

export class PdfCitationIndex {
  private indexPromise: Promise<ReferenceIndex> | null = null;
  private pageLinesCache = new Map<number, Promise<{ lines: PageLine[]; splitX: number | null }>>();
  private resolvedDestCache = new Map<string, Promise<{ page: number; x?: number; y?: number } | null>>();
  private pageTargets = new Map<number, PageCitationTarget[]>();
  private disposed = false;

  constructor(private readonly document: PDFDocumentProxy) {}

  dispose() {
    this.disposed = true;
    this.pageTargets.clear();
    this.pageLinesCache.clear();
    this.resolvedDestCache.clear();
  }

  getPageTargets(page: number): PageCitationTarget[] {
    return this.pageTargets.get(page) ?? [];
  }

  clearPageTargets(page?: number) {
    if (page === undefined) this.pageTargets.clear();
    else this.pageTargets.delete(page);
  }

  /** Rescale cached wrapper-local citation boxes when zoom changes without rotation. */
  rescalePageTargets(factor: number) {
    if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return;
    for (const targets of this.pageTargets.values()) {
      for (const target of targets) {
        target.rect.left *= factor;
        target.rect.top *= factor;
        target.rect.width *= factor;
        target.rect.height *= factor;
      }
    }
  }

  /** Extract citation link annotations and plain-text citation markers for a rendered page. */
  async indexRenderedPage(
    page: number,
    proxy: PDFPageProxy,
    viewport: PageViewport,
    textContentItems: unknown[],
    textLayer: HTMLElement,
    wrapper: HTMLElement,
  ): Promise<PageCitationTarget[]> {
    if (this.disposed) return [];
    const rawItems = toRawTextItems(textContentItems);
    const targets: PageCitationTarget[] = [];
    const pageWidth = Math.abs(viewport.viewBox[2] - viewport.viewBox[0]) || 612;
    let seq = 0;

    // 1. Internal PDF Link annotations (work for all citation styles: [1], 1, (Author, 2020), [Key]).
    try {
      const annotations = await proxy.getAnnotations({ intent: "display" });
      if (this.disposed) return [];
      for (const annot of annotations) {
        if (!annot || annot.subtype !== "Link" || annot.url || !annot.dest) continue;
        if (!Array.isArray(annot.rect) || annot.rect.length !== 4) continue;
        const pdfRect = annot.rect as number[];
        const pdfWidth = Math.abs(pdfRect[2] - pdfRect[0]);
        // Skip wide Table-of-Contents / banner links.
        if (pdfWidth > pageWidth * 0.42) continue;

        if (typeof annot.dest === "string" && NON_CITATION_DEST_RE.test(annot.dest)) continue;

        const { linkText, prefixText } = extractLinkContextText(pdfRect, rawItems);
        if (NON_CITATION_MARKER_RE.test(linkText) || NON_CITATION_PREFIX_RE.test(prefixText)) {
          continue;
        }

        const rect = pdfRectToViewportBox(pdfRect, viewport);
        if (!rect) continue;

        const numbers = parseCitationNumbers(linkText);
        const alphaKeys = !numbers.length && /^[\[［]?[A-Za-z][A-Za-z0-9+\-']{1,12}[\]］]?$/.test(linkText)
          ? [linkText.replace(/^[\[［]|[\]］]$/g, "")]
          : undefined;

        targets.push({
          id: `p${page}-link-${++seq}`,
          page,
          rect,
          pdfX: (pdfRect[0] + pdfRect[2]) / 2,
          pdfY: (pdfRect[1] + pdfRect[3]) / 2,
          markerText: linkText || (typeof annot.dest === "string" ? annot.dest : ""),
          source: "link",
          dest: annot.dest,
          numbers: numbers.length ? numbers : undefined,
          alphaKeys,
        });
      }
    } catch {
      // Malformed annotation dictionaries must not disrupt reading.
    }

    // 2. Plain-text citations from the rendered text layer (pixel-exact boxes via Range).
    const textTargets = extractTextLayerCitationTargets(page, textLayer, wrapper, viewport);
    for (const candidate of textTargets) {
      if (targets.some((existing) => rectOverlapRatio(existing.rect, candidate.rect) > 0.3)) {
        continue;
      }
      targets.push(candidate);
    }

    // 3. Superscript numeric citations (Nature/Science/Vancouver style without PDF links).
    const supTargets = extractSuperscriptTargets(page, rawItems, viewport);
    for (const candidate of supTargets) {
      if (targets.some((existing) => rectOverlapRatio(existing.rect, candidate.rect) > 0.3)) {
        continue;
      }
      targets.push(candidate);
    }

    this.pageTargets.set(page, targets);
    return targets;
  }

  /** Hit-test a wrapper-local point against this page's citation targets. */
  hitTest(page: number, x: number, y: number): PageCitationTarget | null {
    const targets = this.pageTargets.get(page);
    if (!targets?.length) return null;
    const pad = 2;
    let best: PageCitationTarget | null = null;
    let bestArea = Number.POSITIVE_INFINITY;
    for (const target of targets) {
      const { left, top, width, height } = target.rect;
      if (x >= left - pad && x <= left + width + pad && y >= top - pad && y <= top + height + pad) {
        const area = width * height;
        // Prefer link targets over plain-text targets, and smaller/more specific boxes.
        const adjusted = target.source === "link" ? area * 0.5 : area;
        if (adjusted < bestArea) {
          bestArea = adjusted;
          best = target;
        }
      }
    }
    return best;
  }

  /** Lazily ensure the document's References index is built. */
  ensureIndex(): Promise<ReferenceIndex> {
    if (!this.indexPromise) {
      this.indexPromise = this.buildReferenceIndex();
    }
    return this.indexPromise;
  }

  /** Resolve a hovered citation target to one or more reference entries. */
  async resolveTarget(target: PageCitationTarget): Promise<ResolvedCitationEntry[]> {
    if (this.disposed) return [];
    const index = await this.ensureIndex();
    if (this.disposed) return [];

    // Do not show citation hovercards for markers sitting inside the References list itself.
    if (this.isInsideReferences(index, target.page, target.pdfX, target.pdfY)) {
      return [];
    }

    if (target.source === "link" && target.dest !== undefined) {
      return this.resolveLinkTarget(target, index);
    }

    return this.resolveTextTarget(target, index);
  }

  private isInsideReferences(
    index: ReferenceIndex,
    page: number,
    pdfX?: number,
    pdfY?: number,
  ): boolean {
    if (!index.refPages.has(page)) return false;
    if (page === index.refStartPage && index.refStartY !== null && pdfY !== undefined) {
      if (index.refStartSplitX !== null && pdfX !== undefined && index.refStartColumn >= 0) {
        const col = pdfX < index.refStartSplitX ? 0 : 1;
        if (col < index.refStartColumn) return false;
        if (col > index.refStartColumn) return true;
      }
      // PDF y increases upward; lines below the heading have smaller y.
      return pdfY <= index.refStartY + 4;
    }
    return true;
  }

  private resolveTextTarget(target: PageCitationTarget, index: ReferenceIndex): ResolvedCitationEntry[] {
    const matched: ResolvedCitationEntry[] = [];
    const seen = new Set<string>();

    if (target.numbers?.length) {
      for (const num of target.numbers) {
        const entry = index.byNumber.get(num);
        if (entry && !seen.has(entry.id)) {
          seen.add(entry.id);
          matched.push(entry);
        }
      }
      return matched;
    }

    if (target.alphaKeys?.length) {
      for (const key of target.alphaKeys) {
        const entry = index.byAlphaKey.get(key.toLowerCase());
        if (entry && !seen.has(entry.id)) {
          seen.add(entry.id);
          matched.push(entry);
        }
      }
      return matched;
    }

    if (target.authorYears?.length) {
      for (const { author, year } of target.authorYears) {
        const entries = index.byAuthorYear.get(`${author}|${year}`) ?? [];
        for (const entry of entries) {
          if (!seen.has(entry.id)) {
            seen.add(entry.id);
            matched.push(entry);
          }
        }
      }
    }

    return matched;
  }

  private async resolveLinkTarget(
    target: PageCitationTarget,
    index: ReferenceIndex,
  ): Promise<ResolvedCitationEntry[]> {
    const dest = await this.resolveDestination(target.dest!);
    if (this.disposed || !dest) return [];

    const destName = typeof target.dest === "string" ? target.dest : "";
    const looksLikeCiteDest = destName.length > 0 && CITATION_DEST_RE.test(destName);
    const pointsIntoRefs = this.isInsideReferences(index, dest.page, dest.x, dest.y);

    if (!pointsIntoRefs && !looksLikeCiteDest) {
      return [];
    }

    // 1. Multi-citation or single numbered link: prefer parsed reference entries if consistent.
    if (target.numbers?.length) {
      const byNum: ResolvedCitationEntry[] = [];
      for (const num of target.numbers) {
        const entry = index.byNumber.get(num);
        if (entry) byNum.push(entry);
      }
      if (byNum.length > 0) {
        // Verify at least one entry is near the destination page (prevents mismatched numbering).
        if (byNum.some((entry) => Math.abs(entry.page - dest.page) <= 1)) {
          return byNum;
        }
      }
    }

    // 2. Alphanumeric key link.
    if (target.alphaKeys?.length) {
      const byKey = target.alphaKeys
        .map((key) => index.byAlphaKey.get(key.toLowerCase()))
        .filter((entry): entry is ParsedReferenceEntry => Boolean(entry));
      if (byKey.length > 0) return byKey;
    }

    // 3. Coordinate match inside parsed References entries on dest.page.
    if (pointsIntoRefs) {
      const matched = this.matchEntryByCoordinates(index, dest.page, dest.x, dest.y);
      if (matched) return [matched];
    }

    // 4. Direct fallback: extract the entry/paragraph at (dest.page, dest.x, dest.y).
    if (looksLikeCiteDest || pointsIntoRefs) {
      const direct = await this.extractEntryAtDestination(dest.page, dest.x, dest.y, target.markerText);
      if (direct) return [direct];
    }

    return [];
  }

  private matchEntryByCoordinates(
    index: ReferenceIndex,
    page: number,
    destX?: number,
    destY?: number,
  ): ParsedReferenceEntry | null {
    const pageEntries = index.byPage.get(page);
    if (!pageEntries?.length) return null;
    if (destY === undefined) return pageEntries[0] ?? null;

    // Narrow by column if two-column layout and destX is provided.
    let candidates = pageEntries;
    if (destX !== undefined) {
      const columns = new Set(pageEntries.map((e) => e.column));
      if (columns.size > 1) {
        const col0MaxX = Math.max(
          ...pageEntries.filter((e) => e.column === 0).map((e) => e.xLeft),
          0,
        );
        const col1MinX = Math.min(
          ...pageEntries.filter((e) => e.column === 1).map((e) => e.xLeft),
          Infinity,
        );
        if (col1MinX < Infinity && col1MinX > col0MaxX + 40) {
          const targetCol = destX >= col1MinX - 24 ? 1 : 0;
          const colCandidates = pageEntries.filter((e) => e.column === targetCol);
          if (colCandidates.length) candidates = colCandidates;
        }
      }
    }

    // Exact vertical containment first (note: PDF y increases upwards, yBottom <= y <= yTop).
    for (const entry of candidates) {
      if (destY <= entry.yTop + 8 && destY >= entry.yBottom - 4) {
        return entry;
      }
    }

    // Hyperref often anchors slightly ABOVE the first line of the target entry.
    let best: ParsedReferenceEntry | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const entry of candidates) {
      const dist = destY >= entry.yTop
        ? (destY - entry.yTop)
        : (entry.yBottom - destY) * 2.5;
      if (dist < bestDist && dist <= 45) {
        bestDist = dist;
        best = entry;
      }
    }
    return best;
  }

  private async extractEntryAtDestination(
    page: number,
    destX?: number,
    destY?: number,
    fallbackLabel?: string,
  ): Promise<ResolvedCitationEntry | null> {
    const { lines } = await this.getPageLines(page);
    if (!lines.length) return null;

    let startIndex = 0;
    if (destY !== undefined) {
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (destX !== undefined && Math.abs(line.xLeft - destX) > 220 && lines.some((l) => Math.abs(l.xLeft - destX) < 120)) {
          continue;
        }
        const dist = destY >= line.yBottom - 4
          ? Math.abs(destY - line.yTop)
          : (line.yBottom - destY) * 2.5;
        if (dist < bestDist) {
          bestDist = dist;
          startIndex = i;
        }
      }
    }

    const first = lines[startIndex];
    if (!first) return null;
    const collected = [first.text];
    const startNumbered = /^[\[［]\d+[\]］]|^(?:\(\d+\)|\d+[.)])\s+/.test(first.text);
    for (let i = startIndex + 1; i < Math.min(lines.length, startIndex + 8); i += 1) {
      const next = lines[i];
      if (next.column !== first.column) break;
      const gap = lines[i - 1].ty - next.ty;
      if (gap > first.fontSize * 2.1) break;
      if (startNumbered && (/^[\[［]\d+[\]］]/.test(next.text) || /^(?:\(\d+\)|\d+[.)])\s+/.test(next.text))) {
        break;
      }
      if (!startNumbered && next.xLeft <= first.xLeft + 3 && i > startIndex + 1 && /[.)"\d]$/.test(lines[i - 1].text)) {
        break;
      }
      collected.push(next.text);
    }

    const rawText = joinReferenceLines(collected);
    if (rawText.length < 12) return null;
    const labelMatch = rawText.match(/^([\[［][\w+\-']+[\]］]|\d+[.)]|\(\d+\))\s+(.*)$/);
    const text = labelMatch ? labelMatch[2] : rawText;
    const label = labelMatch ? labelMatch[1] : fallbackLabel;
    const { doi, url } = extractDoiAndUrl(text);
    return {
      id: `dest-p${page}-y${Math.round(first.yTop)}`,
      label,
      text,
      page,
      pdfY: first.yTop,
      doi,
      url,
    };
  }

  private async resolveDestination(
    dest: string | unknown[],
  ): Promise<{ page: number; x?: number; y?: number } | null> {
    const cacheKey = typeof dest === "string" ? `name:${dest}` : "";
    if (cacheKey && this.resolvedDestCache.has(cacheKey)) {
      return this.resolvedDestCache.get(cacheKey)!;
    }

    const promise = (async () => {
      try {
        const explicit = typeof dest === "string"
          ? await this.document.getDestination(dest)
          : dest;
        if (!Array.isArray(explicit) || !explicit[0]) return null;
        const pageIndex = await this.document.getPageIndex(explicit[0] as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
        const page = pageIndex + 1;
        const viewType = (explicit[1] as { name?: string } | undefined)?.name;
        let x: number | undefined;
        let y: number | undefined;
        if (viewType === "XYZ") {
          if (typeof explicit[2] === "number" && Number.isFinite(explicit[2])) x = explicit[2];
          if (typeof explicit[3] === "number" && Number.isFinite(explicit[3])) y = explicit[3];
        } else if (viewType === "FitH" || viewType === "FitBH") {
          if (typeof explicit[2] === "number" && Number.isFinite(explicit[2])) y = explicit[2];
        } else if (viewType === "FitR") {
          if (typeof explicit[2] === "number" && Number.isFinite(explicit[2])) x = explicit[2];
          if (typeof explicit[5] === "number" && Number.isFinite(explicit[5])) y = explicit[5];
        }
        return { page, x, y };
      } catch {
        return null;
      }
    })();

    if (cacheKey) this.resolvedDestCache.set(cacheKey, promise);
    return promise;
  }

  private getPageLines(page: number): Promise<{ lines: PageLine[]; splitX: number | null }> {
    let cached = this.pageLinesCache.get(page);
    if (!cached) {
      cached = (async () => {
        if (this.disposed) return { lines: [], splitX: null };
        const proxy = await this.document.getPage(page);
        if (this.disposed) return { lines: [], splitX: null };
        const viewport = proxy.getViewport({ scale: 1 });
        const content = await proxy.getTextContent();
        if (this.disposed) return { lines: [], splitX: null };
        const rawItems = toRawTextItems(content.items);
        const splitX = detectTwoColumnSplit(rawItems, viewport.viewBox);
        return {
          lines: extractPageLines(page, rawItems, viewport.viewBox),
          splitX,
        };
      })();
      this.pageLinesCache.set(page, cached);
    }
    return cached;
  }

  private async findReferencesOutlineRange(): Promise<{ startPage: number; endPage?: number } | null> {
    try {
      const outline = await this.document.getOutline();
      if (!outline?.length) return null;
      const flat: Array<{ title: string; dest: unknown }> = [];
      const walk = (items: Array<{ title?: string; dest?: unknown; items?: unknown[] }>) => {
        for (const item of items) {
          flat.push({ title: item.title ?? "", dest: item.dest });
          if (Array.isArray(item.items) && item.items.length) {
            walk(item.items as Array<{ title?: string; dest?: unknown; items?: unknown[] }>);
          }
        }
      };
      walk(outline as Array<{ title?: string; dest?: unknown; items?: unknown[] }>);
      for (let i = 0; i < flat.length; i += 1) {
        if (!isReferenceHeading(flat[i].title)) continue;
        const start = flat[i].dest ? await this.resolveDestination(flat[i].dest as string | unknown[]) : null;
        if (!start) continue;
        const next = flat[i + 1]?.dest
          ? await this.resolveDestination(flat[i + 1].dest as string | unknown[])
          : null;
        return {
          startPage: start.page,
          endPage: next && next.page >= start.page ? next.page : undefined,
        };
      }
    } catch {
      // Outline lookup is purely an optimization.
    }
    return null;
  }

  private async buildReferenceIndex(): Promise<ReferenceIndex> {
    const empty: ReferenceIndex = {
      entries: [],
      byNumber: new Map(),
      byAlphaKey: new Map(),
      byAuthorYear: new Map(),
      byPage: new Map(),
      refPages: new Set(),
      refStartPage: null,
      refStartY: null,
      refStartColumn: -1,
      refStartSplitX: null,
      refEndPage: null,
    };
    if (this.disposed || !this.document.numPages) return empty;

    const numPages = this.document.numPages;
    const outlineRange = await this.findReferencesOutlineRange();
    if (this.disposed) return empty;

    let refStartPage: number | null = null;
    let refHeadingIndex = -1;
    let refStartY: number | null = null;
    let refStartColumn = -1;
    let refStartSplitX: number | null = null;

    if (outlineRange) {
      const { lines, splitX } = await this.getPageLines(outlineRange.startPage);
      const headingIdx = lines.findIndex((line) => isReferenceHeading(line.text));
      refStartPage = outlineRange.startPage;
      refHeadingIndex = headingIdx;
      refStartY = headingIdx >= 0 ? lines[headingIdx].yBottom : null;
      refStartColumn = headingIdx >= 0 ? lines[headingIdx].column : -1;
      refStartSplitX = splitX;
    } else {
      const minPage = numPages <= MAX_SCAN_PAGES_FULL ? 1 : Math.max(1, numPages - TAIL_SCAN_WINDOW + 1);
      // Scan backwards from the end so we hit the actual References section before any TOC mention.
      for (let page = numPages; page >= minPage; page -= 1) {
        if (this.disposed) return empty;
        const { lines, splitX } = await this.getPageLines(page);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          if (isReferenceHeading(lines[i].text)) {
            refStartPage = page;
            refHeadingIndex = i;
            refStartY = lines[i].yBottom;
            refStartColumn = lines[i].column;
            refStartSplitX = splitX;
            break;
          }
        }
        if (refStartPage !== null) break;
      }

      // Fallback: look for a dense consecutive [1], [2], [3] reference list near the end.
      if (refStartPage === null) {
        const fallbackMin = Math.max(1, numPages - 10 + 1);
        for (let page = fallbackMin; page <= numPages; page += 1) {
          const { lines, splitX } = await this.getPageLines(page);
          const idx1 = lines.findIndex((line) => /^[\[［]1[\]］]\s+\S/.test(line.text));
          if (idx1 >= 0) {
            const rest = lines.slice(idx1 + 1);
            const has2 = rest.some((line) => /^[\[［]2[\]］]\s+\S/.test(line.text));
            if (has2) {
              refStartPage = page;
              refHeadingIndex = idx1 - 1;
              refStartY = lines[idx1].yTop;
              refStartColumn = lines[idx1].column;
              refStartSplitX = splitX;
              break;
            }
          }
        }
      }
    }

    if (refStartPage === null) return empty;

    const endLimit = outlineRange?.endPage ? Math.min(numPages, outlineRange.endPage) : numPages;
    const collectedLines: PageLine[] = [];
    const refPages = new Set<number>();
    let refEndPage = refStartPage;
    let stopped = false;

    for (let page = refStartPage; page <= endLimit && !stopped; page += 1) {
      if (this.disposed) return empty;
      const { lines } = await this.getPageLines(page);
      const startIdx = page === refStartPage ? Math.max(0, refHeadingIndex + 1) : 0;
      for (let i = startIdx; i < lines.length; i += 1) {
        const line = lines[i];
        if (collectedLines.length >= 2 && isPostReferenceHeading(line.text)) {
          stopped = true;
          break;
        }
        collectedLines.push(line);
        refPages.add(page);
        refEndPage = page;
      }
    }

    const entries = parseReferenceLines(collectedLines);
    const byNumber = new Map<number, ParsedReferenceEntry>();
    const byAlphaKey = new Map<string, ParsedReferenceEntry>();
    const byAuthorYear = new Map<string, ParsedReferenceEntry[]>();
    const byPage = new Map<number, ParsedReferenceEntry[]>();

    for (const entry of entries) {
      if (entry.number !== undefined && !byNumber.has(entry.number)) {
        byNumber.set(entry.number, entry);
      }
      if (entry.alphaKey) {
        const key = entry.alphaKey.toLowerCase();
        if (!byAlphaKey.has(key)) byAlphaKey.set(key, entry);
      }
      for (const { author, year } of extractAuthorYearsFromReference(entry.text)) {
        const ayKey = `${author}|${year}`;
        const list = byAuthorYear.get(ayKey) ?? [];
        list.push(entry);
        byAuthorYear.set(ayKey, list);
      }
      const pageList = byPage.get(entry.page) ?? [];
      pageList.push(entry);
      byPage.set(entry.page, pageList);
    }

    return {
      entries,
      byNumber,
      byAlphaKey,
      byAuthorYear,
      byPage,
      refPages,
      refStartPage,
      refStartY,
      refStartColumn,
      refStartSplitX,
      refEndPage,
    };
  }
}

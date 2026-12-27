// Runs in an isolated world. Read only citation metadata and public link attributes.
function inspectDocument() {
  const values = name => Array.from(document.querySelectorAll(`meta[name="${name}" i],meta[property="${name}" i]`))
    .slice(0, 100).map(node => node.content.trim().slice(0, 1024)).filter(Boolean);
  const first = name => values(name)[0];
  const doi = (first("citation_doi") || first("dc.identifier") || "").replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, "");
  const links = new Map();
  function add(address, label, pdf) {
    if (!address || address.length > 8192 || address.startsWith("#")) return;
    const url = URL.parse(address, document.baseURI);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.href === location.href) return;
    const previous = links.get(url.href);
    links.set(url.href, {
      url: url.href, title: previous?.title || label?.trim().slice(0, 256) || url.pathname.split("/").pop() || url.host,
      pdf: Boolean(previous?.pdf || pdf || /\.pdf$|\/pdf\//i.test(url.pathname)),
    });
  }
  for (const url of values("citation_pdf_url")) add(url, "", true);
  for (const node of Array.from(document.querySelectorAll("link[type='application/pdf'],embed[src],iframe[src],object[data],a[href]")).slice(0, 3000)) {
    add(node.href || node.src || node.data, node.title || node.textContent,
      node.type === "application/pdf" || /\bpdf\b/i.test(node.textContent?.slice(0, 100)));
  }
  return {
    title: first("citation_title") || first("og:title") || document.title.slice(0, 1024),
    doi: /^10\.\d{4,9}\/\S+$/i.test(doi) ? doi : undefined,
    authors: values("citation_author"),
    journal: first("citation_journal_title"),
    year: Number(first("citation_publication_date")?.match(/\b[12]\d{3}\b/)?.[0]) || undefined,
    pdf: document.contentType === "application/pdf" || /\.pdf$/i.test(location.pathname),
    links: [...links.values()].sort((a, b) => Number(b.pdf) - Number(a.pdf)).slice(0, 300),
  };
}

async function inspectLibraryPage(page, allowedPage) {
  const result = await page.executeJavaScriptInIsolatedWorld(143, [{ code: `(${inspectDocument})()` }]);
  result.links = result.links.filter(link => allowedPage(link.url));
  return result;
}

// Bound memory before copying the file across the Electron bridge.
const maxBytes = 64 * 1024 * 1024;
async function downloadPdf(session, url, allowedPage) {
  if (!allowedPage(url)) throw new Error("Invalid PDF address");
  const response = await session.fetch(url, { credentials: "include", signal: AbortSignal.timeout(90000) });
  const reader = response.body?.getReader();
  try {
    if (!response.ok || !reader || (response.url && !allowedPage(response.url))) throw new Error(`PDF download failed (HTTP ${response.status})`);
    const chunks = [];
    let size = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw new Error("PDF exceeds 64 MiB");
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks, size);
    if (bytes.toString("ascii", 0, 5) !== "%PDF-" || !bytes.subarray(-2048).includes("%%EOF")) {
      throw new Error("Invalid PDF");
    }
    return new Uint8Array(bytes.buffer, bytes.byteOffset, size);
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

module.exports = { inspectLibraryPage, downloadPdf };

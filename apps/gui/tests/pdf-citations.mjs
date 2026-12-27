// Regression & feature tests for PDF citation HoverCard preview.
// Run with npm run test:pdf-citations; PDF_TEST_CHROMIUM overrides Chromium.
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function buildPdf(objects) {
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  return Buffer.from(pdf + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
}

/**
 * Fixture 1: 2-page PDF with:
 * - Page 1:
 *   - Internal Link annotation on "[1]" via named dest "cite.vaswani2017"
 *   - Internal Link annotation on "[2]" via explicit XYZ dest
 *   - Non-citation internal Link on "1" preceded by "Figure " pointing to Figure 1 on page 1
 *   - Plain-text multi-citation "[1-3]" without any Link annotation
 *   - Superscript citation "2" after "shown." (smaller font + elevated baseline)
 *   - Math exponent "10" + superscript "2" (must NOT trigger citation #2)
 * - Page 2:
 *   - "References" heading + [1], [2], [3] (with soft hyphen wrap + DOI in [1])
 */
function linkedAndPlainFixture(rotation = 0) {
  const page1Stream = [
    'BT /F1 12 Tf',
    '1 0 0 1 72 720 Tm (Transformers revolutionized NLP ) Tj',
    '1 0 0 1 248 720 Tm ([1]) Tj',
    '1 0 0 1 266 720 Tm ( and vision ) Tj',
    '1 0 0 1 330 720 Tm ([2]) Tj',
    '1 0 0 1 72 680 Tm (See Figure ) Tj',
    '1 0 0 1 136 680 Tm (1) Tj',
    '1 0 0 1 148 680 Tm ( for architecture details.) Tj',
    '1 0 0 1 72 640 Tm (Recent surveys [1-3] cover these advances.) Tj',
    '1 0 0 1 72 600 Tm (As previously shown.) Tj',
    '/F1 8 Tf 1 0 0 1 186 605 Tm (2) Tj',
    '/F1 12 Tf 1 0 0 1 72 560 Tm (The scale reaches 10) Tj',
    '/F1 8 Tf 1 0 0 1 186 565 Tm (2) Tj',
    '/F1 12 Tf 1 0 0 1 72 460 Tm (Figure 1: Model overview diagram.) Tj',
    'ET',
  ].join('\n');

  const page2Stream = [
    'BT /F1 14 Tf',
    '1 0 0 1 72 720 Tm (References) Tj',
    '/F1 11 Tf',
    '1 0 0 1 72 680 Tm ([1] A. Vaswani et al., Attention Is All You Need, NeurIPS 2017. Trans-) Tj',
    '1 0 0 1 90 664 Tm (former architecture doi: 10.48550/arXiv.1706.03762.) Tj',
    '1 0 0 1 72 636 Tm ([2] A. Dosovitskiy et al., An Image is Worth 16x16 Words, ICLR 2021.) Tj',
    '1 0 0 1 72 608 Tm ([3] J. Devlin et al., BERT: Pre-training of Deep Bidirectional Transformers, NAACL 2019.) Tj',
    'ET',
  ].join('\n');

  const objects = [
    // 1: Catalog with Names/Dests
    '<< /Type /Catalog /Pages 2 0 R /Names << /Dests << /Names [ (cite.vaswani2017) [ 4 0 R /XYZ 72 692 null ] (fig.overview) [ 3 0 R /XYZ 72 475 null ] ] >> >> >>',
    // 2: Pages
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    // 3: Page 1 with 3 Link annotations (objs 8, 9, 10)
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate ${rotation} /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R /Annots [8 0 R 9 0 R 10 0 R] >>`,
    // 4: Page 2
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate ${rotation} /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>`,
    // 5: Font
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    // 6: Page 1 stream
    `<< /Length ${page1Stream.length} >>\nstream\n${page1Stream}\nendstream`,
    // 7: Page 2 stream
    `<< /Length ${page2Stream.length} >>\nstream\n${page2Stream}\nendstream`,
    // 8: Link on [1] -> named dest cite.vaswani2017
    '<< /Type /Annot /Subtype /Link /Rect [247 716 264 732] /Border [0 0 0] /Dest (cite.vaswani2017) >>',
    // 9: Link on [2] -> explicit XYZ dest to [2] on Page 2
    '<< /Type /Annot /Subtype /Link /Rect [329 716 346 732] /Border [0 0 0] /Dest [4 0 R /XYZ 72 648 null] >>',
    // 10: Non-citation Link on "1" after "Figure " -> Figure 1 on Page 1
    '<< /Type /Annot /Subtype /Link /Rect [135 676 145 692] /Border [0 0 0] /Dest (fig.overview) >>',
  ];
  return buildPdf(objects);
}

/**
 * Fixture 2: 2-column academic PDF with unnumbered author-year references.
 */
function twoColumnAuthorYearFixture() {
  const page1Stream = [
    'BT /F1 11 Tf',
    // Left column body
    '1 0 0 1 50 720 Tm (Self-attention was introduced by) Tj',
    '1 0 0 1 50 704 Tm (Vaswani et al. (2017) for sequence) Tj',
    '1 0 0 1 50 688 Tm (transduction tasks.) Tj',
    '1 0 0 1 50 668 Tm (Later work (Devlin et al., 2019)) Tj',
    '1 0 0 1 50 652 Tm (extended it to masked language) Tj',
    '1 0 0 1 50 636 Tm (modeling at scale.) Tj',
    // Right column starts with References
    '/F1 13 Tf 1 0 0 1 325 720 Tm (References) Tj',
    '/F1 10 Tf',
    '1 0 0 1 325 692 Tm (Devlin, J., Chang, M., Lee, K., and) Tj',
    '1 0 0 1 339 678 Tm (Toutanova, K. (2019). BERT: Pre-) Tj',
    '1 0 0 1 339 664 Tm (training of Deep Bidirectional) Tj',
    '1 0 0 1 339 650 Tm (Transformers. NAACL 2019.) Tj',
    '1 0 0 1 325 628 Tm (Vaswani, A., Shazeer, N., Parmar, N.,) Tj',
    '1 0 0 1 339 614 Tm (and Uszkoreit, J. (2017). Attention Is) Tj',
    '1 0 0 1 339 600 Tm (All You Need. NeurIPS 2017.) Tj',
    'ET',
  ].join('\n');

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${page1Stream.length} >>\nstream\n${page1Stream}\nendstream`,
  ];
  return buildPdf(objects);
}

const origin = 'http://127.0.0.1:1427';
const server = await createServer({
  configFile: false,
  plugins: [react()],
  cacheDir: 'node_modules/.vite-pdf-citations',
  optimizeDeps: { entries: ['src/features/reader/pdf-reader.ts'] },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  server: { host: '127.0.0.1', port: 1427, strictPort: true },
});
await server.listen();

let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.PDF_TEST_CHROMIUM || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined),
    args: ['--no-sandbox'],
  });

  // Helper to locate a substring's screen center inside a specific page's text layer.
  const findSubstringCenter = (page, pageNum, needle, occurrence = 0) =>
    page.evaluate(({ pageNum, needle, occurrence }) => {
      const layer = document.querySelector(`.reader-page-wrapper[data-page="${pageNum}"] .reader-text-layer`);
      if (!layer) return null;
      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      let seen = 0;
      let node = walker.nextNode();
      while (node) {
        let from = 0;
        while (true) {
          const idx = node.data.indexOf(needle, from);
          if (idx === -1) break;
          if (seen === occurrence) {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + needle.length);
            const rect = range.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } };
          }
          seen += 1;
          from = idx + needle.length;
        }
        node = walker.nextNode();
      }
      return null;
    }, { pageNum, needle, occurrence });

  // -------------------------------------------------------------------------
  // Suite 1: Linked citations, plain-text multi-citations, superscripts,
  //          non-citation exclusion, copy, jump, rotation, and text selection.
  // -------------------------------------------------------------------------
  for (const rotation of [0, 90]) {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    await page.route(`${origin}/`, route =>
      route.fulfill({ contentType: 'text/html', body: '<html><style>*{box-sizing:border-box}</style><body></body></html>' }),
    );
    await page.route('**/api/v1/**', route => {
      const url = route.request().url();
      if (url.endsWith('/fulltext/raw')) {
        return route.fulfill({ contentType: 'application/pdf', body: linkedAndPlainFixture(rotation) });
      }
      if (url.endsWith('/fulltext/structured')) {
        return route.fulfill({
          json: {
            structure: {
              metadata: { processor: { type: 'pdf' }, source: { hash: 'cit-test', properties: { Language: 'en' } } },
              catalog: { pages: [{ viewRect: [0, 0, 612, 792] }, { viewRect: [0, 0, 612, 792] }], outline: [] },
              content: [
                {
                  type: 'paragraph',
                  anchor: { pageRects: [[0, 72, 710, 350, 730]] },
                  content: [
                    { text: 'Transformers revolutionized NLP ' },
                    { text: '[1]', refs: [[1, 0]] },
                    { text: '.' },
                  ],
                },
                {
                  type: 'list',
                  ordered: false,
                  content: [
                    {
                      reference: true,
                      anchor: { pageRects: [[1, 72, 660, 500, 690]] },
                      content: [{ text: '[1] A. Vaswani et al., Attention Is All You Need, NeurIPS 2017. doi: 10.48550/arXiv.1706.03762' }],
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      return route.fulfill({ json: { annotations: [] } });
    });

    await page.goto(origin);
    await page.evaluate(async () => {
      localStorage.setItem('autonomics.pdf.sidebarOpen', '0');
      const { default: RefreshRuntime } = await import('/@react-refresh');
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => type => type;
      window.__vite_plugin_react_preamble_installed__ = true;
      await import('/src/app.css');
      const { i18next } = await import('/src/features/reader/i18n.ts');
      await i18next.changeLanguage('en');
      const { openPdfReader } = await import('/src/features/reader/pdf-reader.ts');
      window.reader = await openPdfReader({ articleId: 'cite-1', title: 'Citation preview test' });
    });

    const waitRendered = () =>
      page.waitForFunction(() =>
        document.querySelector('.reader-page-wrapper[data-page="1"] .reader-text-layer span')
        && !document.querySelector('.reader-page-wrapper[data-page="1"].rendering'),
      );
    await waitRendered();
    await page.waitForTimeout(300);

    const card = page.locator('.reader-citation-card');

    // 1a. Hover named-dest PDF Link "[1]"
    const cite1 = await findSubstringCenter(page, 1, '[1]');
    assert.ok(cite1, 'Could not locate [1] on page 1');
    await page.mouse.move(cite1.x, cite1.y);
    await card.waitFor({ state: 'visible', timeout: 3000 });
    const cardText1 = await card.textContent();
    assert.match(cardText1, /\[1\]/);
    assert.match(cardText1, /Attention Is All You Need/);
    assert.match(cardText1, /Transformer architecture/, 'Soft hyphen across line wrap must be rejoined');
    assert.match(cardText1, /10\.48550\/arXiv\.1706\.03762/);
    assert.equal(await page.locator('.reader-citation-highlight').isVisible(), true);

    // Moving mouse onto the HoverCard keeps it open.
    const cardBox = await card.boundingBox();
    await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
    await page.waitForTimeout(300);
    assert.equal(await card.isVisible(), true, 'HoverCard must stay open while hovered');

    // Copy citation button works without closing the card.
    await page.evaluate(() => {
      window.copiedValue = '';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (value) => { window.copiedValue = value; } },
      });
    });
    await card.locator('[data-citation-action="copy"]').click();
    await page.waitForFunction(() => window.copiedValue.includes('Attention Is All You Need'));

    // Move away -> card closes cleanly.
    await page.mouse.move(10, 10);
    await card.waitFor({ state: 'hidden', timeout: 2000 });

    // 1b. Hover explicit-XYZ PDF Link "[2]"
    const cite2 = await findSubstringCenter(page, 1, '[2]');
    assert.ok(cite2, 'Could not locate [2] on page 1');
    await page.mouse.move(cite2.x, cite2.y);
    await card.waitFor({ state: 'visible', timeout: 3000 });
    assert.match(await card.textContent(), /An Image is Worth 16x16 Words/);

    // Move away
    await page.mouse.move(10, 10);
    await card.waitFor({ state: 'hidden', timeout: 2000 });

    // 1c. Hover non-citation link "1" after "Figure " -> must NOT open citation HoverCard.
    const fig1Exact = await page.evaluate(() => {
      const layer = document.querySelector('.reader-page-wrapper[data-page="1"] .reader-text-layer');
      if (!layer) return null;
      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const idx = node.data.indexOf('See Figure 1');
        if (idx !== -1) {
          const range = document.createRange();
          const numStart = idx + 'See Figure '.length;
          range.setStart(node, numStart);
          range.setEnd(node, numStart + 1);
          const r = range.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
        node = walker.nextNode();
      }
      return null;
    });
    assert.ok(fig1Exact, 'Could not locate Figure 1 link span');
    await page.mouse.move(fig1Exact.x, fig1Exact.y);
    await page.waitForTimeout(350);
    assert.equal(await card.isVisible(), false, 'Figure link must NOT open citation HoverCard');

    // 1d. Hover plain-text multi-citation "[1-3]" -> shows all 3 entries!
    const multiCite = await findSubstringCenter(page, 1, '[1-3]');
    assert.ok(multiCite, 'Could not locate [1-3] on page 1');
    await page.mouse.move(multiCite.x, multiCite.y);
    await card.waitFor({ state: 'visible', timeout: 3000 });
    assert.equal(await card.locator('.reader-citation-entry').count(), 3, 'Range [1-3] must display 3 entries');
    const multiText = await card.textContent();
    assert.match(multiText, /Attention Is All You Need/);
    assert.match(multiText, /An Image is Worth 16x16 Words/);
    assert.match(multiText, /BERT: Pre-training/);

    // Escape closes the HoverCard immediately.
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'hidden', timeout: 1000 });

    // 1e. Superscript citation "2" after "shown." opens ref [2], while math exponent "10^2" does NOT.
    const supMatches = await page.evaluate(() => {
      const spans = [...document.querySelectorAll('.reader-page-wrapper[data-page="1"] .reader-text-layer span')];
      return spans
        .filter(span => span.textContent?.trim() === '2')
        .map(span => {
          const r = span.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        });
    });
    assert.equal(supMatches.length, 2, 'Expected two standalone "2" superscripts');
    await page.mouse.move(supMatches[0].x, supMatches[0].y);
    await card.waitFor({ state: 'visible', timeout: 3000 });
    assert.match(await card.textContent(), /An Image is Worth 16x16 Words/);
    await page.mouse.move(10, 10);
    await card.waitFor({ state: 'hidden', timeout: 2000 });

    await page.mouse.move(supMatches[1].x, supMatches[1].y);
    await page.waitForTimeout(350);
    assert.equal(await card.isVisible(), false, 'Math exponent 10^2 must NOT open citation HoverCard');

    // 1f. Native text selection across "[1-3]" still works cleanly and does not trigger HoverCard.
    if (rotation === 0) {
      const lineBox = await findSubstringCenter(page, 1, 'Recent surveys [1-3] cover');
      await page.mouse.move(lineBox.rect.left + 2, lineBox.y);
      await page.mouse.down();
      await page.mouse.move(lineBox.rect.left + lineBox.rect.width - 2, lineBox.y, { steps: 10 });
      await page.mouse.up();
      await page.waitForTimeout(100);
      const selected = await page.evaluate(() => getSelection().toString());
      assert.match(selected, /\[1-3\]/, 'Native text selection across citation marker must remain intact');
      assert.equal(await card.isVisible(), false, 'HoverCard must stay closed while selection popup is open');
      await page.locator('[data-action="tool-clear"]').click();

      // 1g. Highlight tool suppresses citation HoverCard.
      await page.locator('[data-action="tool-highlight"]').click();
      await page.mouse.move(cite1.x, cite1.y);
      await page.waitForTimeout(350);
      assert.equal(await card.isVisible(), false, 'Highlight mode must suppress citation HoverCard');
      await page.locator('[data-action="tool-highlight"]').click();

      // 1h. Jump to reference button scrolls to Page 2, and hovering [1] inside References does NOT trigger HoverCard.
      await page.mouse.move(10, 10);
      await page.mouse.move(cite1.x, cite1.y);
      await card.waitFor({ state: 'visible', timeout: 3000 });
      await card.locator('[data-citation-action="jump"]').click();
      await card.waitFor({ state: 'hidden', timeout: 1500 });
      await page.waitForFunction(() => document.querySelector('[data-input="page"]').value === '2');
      await page.waitForFunction(() =>
        document.querySelector('.reader-page-wrapper[data-page="2"] .reader-text-layer span')
        && !document.querySelector('.reader-page-wrapper[data-page="2"].rendering'),
      );
      await page.waitForTimeout(300);
      const ref1OnPage2 = await findSubstringCenter(page, 2, '[1]');
      assert.ok(ref1OnPage2, 'Could not locate [1] on page 2');
      await page.mouse.move(ref1OnPage2.x, ref1OnPage2.y);
      await page.waitForTimeout(350);
      assert.equal(await card.isVisible(), false, 'Hovering [1] inside References section must NOT open HoverCard');

      // 1i. Reading Mode: hovering a.sdt-ref opens the same citation HoverCard.
      await page.locator('[data-action="reading-mode"]').click();
      await page.locator('.reader-reflow-article a.sdt-ref').waitFor({ state: 'visible' });
      const refLink = page.locator('.reader-reflow-article a.sdt-ref').first();
      await refLink.hover();
      await card.waitFor({ state: 'visible', timeout: 3000 });
      assert.match(await card.textContent(), /Attention Is All You Need/);
    }

    assert.deepEqual(errors, []);
    await page.close();
    console.log(`PASS Suite 1 (rotation=${rotation}): link/plain/range/superscript citations, non-citation exclusion, copy, jump, selection, Reading Mode`);
  }

  // -------------------------------------------------------------------------
  // Suite 2: 2-column academic PDF with unnumbered author-year references.
  // -------------------------------------------------------------------------
  {
    const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    await page.route(`${origin}/`, route =>
      route.fulfill({ contentType: 'text/html', body: '<html><style>*{box-sizing:border-box}</style><body></body></html>' }),
    );
    await page.route('**/api/v1/**', route =>
      route.request().url().endsWith('/fulltext/raw')
        ? route.fulfill({ contentType: 'application/pdf', body: twoColumnAuthorYearFixture() })
        : route.fulfill({ json: { annotations: [] } }),
    );

    await page.goto(origin);
    await page.evaluate(async () => {
      localStorage.setItem('autonomics.pdf.sidebarOpen', '0');
      const { default: RefreshRuntime } = await import('/@react-refresh');
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => type => type;
      window.__vite_plugin_react_preamble_installed__ = true;
      await import('/src/app.css');
      const { openPdfReader } = await import('/src/features/reader/pdf-reader.ts');
      window.reader = await openPdfReader({ articleId: 'cite-2', title: 'Author-year 2-column test' });
    });

    await page.waitForFunction(() =>
      document.querySelector('.reader-page-wrapper[data-page="1"] .reader-text-layer span')
      && !document.querySelector('.reader-page-wrapper[data-page="1"].rendering'),
    );
    await page.waitForTimeout(300);

    const card = page.locator('.reader-citation-card');
    const vaswaniCite = await findSubstringCenter(page, 1, 'Vaswani et al. (2017)');
    assert.ok(vaswaniCite, 'Could not locate Vaswani et al. (2017)');
    await page.mouse.move(vaswaniCite.x, vaswaniCite.y);
    await card.waitFor({ state: 'visible', timeout: 3000 });
    assert.match(await card.textContent(), /Attention Is All You Need/);

    await page.mouse.move(10, 10);
    await card.waitFor({ state: 'hidden', timeout: 2000 });

    const devlinCite = await findSubstringCenter(page, 1, 'Devlin et al., 2019');
    assert.ok(devlinCite, 'Could not locate Devlin et al., 2019');
    await page.mouse.move(devlinCite.x, devlinCite.y);
    await card.waitFor({ state: 'visible', timeout: 3000 });
    assert.match(await card.textContent(), /BERT: Pretraining of Deep Bidirectional Transformers/);

    // Zooming in must rescale cached citation hit boxes accurately without re-indexing.
    await page.mouse.move(10, 10);
    await card.waitFor({ state: 'hidden', timeout: 2000 });
    await page.locator('[data-action="zoom-in"]').evaluate(button => button.click());
    await page.locator('[data-action="zoom-in"]').evaluate(button => button.click());
    await page.waitForFunction(() => !document.querySelector('.reader-page-wrapper[data-page="1"].rendering'));
    await page.evaluate(() => {
      const area = document.querySelector('.reader-page-area');
      area.scrollLeft = 0;
      area.scrollTop = 0;
    });
    await page.waitForTimeout(100);
    const zoomedVaswani = await findSubstringCenter(page, 1, 'Vaswani et al. (2017)');
    assert.ok(zoomedVaswani, 'Could not locate Vaswani et al. (2017) after zoom');
    await page.mouse.move(zoomedVaswani.x, zoomedVaswani.y);
    await card.waitFor({ state: 'visible', timeout: 3000 });
    assert.match(await card.textContent(), /Attention Is All You Need/);

    assert.deepEqual(errors, []);
    await page.close();
    console.log('PASS Suite 2: 2-column unnumbered author-year citation HoverCard (including after zoom)');
  }
} finally {
  await browser?.close();
  await server.close();
}

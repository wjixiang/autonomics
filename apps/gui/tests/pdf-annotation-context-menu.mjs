// End-to-end Playwright test verifying right-click context menu deletion on PDF annotations:
//   1. Right-clicking a PDF highlight opens the annotation context menu with Delete annotation.
//   2. Confirming deletion sends DELETE /bib/annotations/:id and removes the annotation.
//   3. Right-clicking a sidebar annotation item also opens the context menu and supports deletion.
// Run with: node tests/pdf-annotation-context-menu.mjs
import { createServer } from 'vite';
import { chromium } from 'playwright';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { PDFPositionMapper } from '../src/vendor/zotero-sdt.generated.js';

const pdf = readFileSync(new URL('../../../tools/zotero-extractor/test/fixtures/synthetic-list-links.pdf', import.meta.url));
const structure = JSON.parse(readFileSync(new URL('../../../tools/zotero-extractor/test/fixtures/synthetic-list-links.json', import.meta.url)));
const position = new PDFPositionMapper(structure).sdtToSourcePosition({ start: [1, 0, 0], end: [1, 2, 20] });

let annotations = [
  {
    id: 'hl-one',
    kind: 'highlight',
    content: 'The invented sources [1-6] illustrate independent',
    page: 1,
    color: '#ffd400',
    comment: 'Note on first highlight',
    rects: position.rects.map(rect => ({
      left: rect[0] / 612,
      top: rect[1] / 792,
      width: (rect[2] - rect[0]) / 612,
      height: (rect[3] - rect[1]) / 792,
      space: 'pdf',
    })),
  },
  {
    id: 'hl-two',
    kind: 'highlight',
    content: 'Second highlight to delete from sidebar',
    page: 1,
    color: '#5fb236',
    comment: '',
    rects: [{ left: 0.12, top: 0.32, width: 0.18, height: 0.03, space: 'pdf' }],
  },
];
const deletedIds = [];

const origin = 'http://127.0.0.1:1461';
const server = await createServer({
  configFile: false,
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  optimizeDeps: { entries: [] },
  server: { host: '127.0.0.1', port: 1461, strictPort: true },
});
await server.listen();

let browser;
try {
  browser = await chromium.launch({
    executablePath:
      process.env.PDF_TEST_CHROMIUM ||
      (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined),
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.addInitScript(() => {
    localStorage.setItem('autonomics.lang', 'en');
    localStorage.setItem('autonomics.pdf.sidebarOpen', '1');
  });

  await page.route(`${origin}/`, route =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><style>*{box-sizing:border-box}[role="alertdialog"]{position:fixed;z-index:230;top:50%;left:50%;transform:translate(-50%,-50%);background:#fff;padding:16px}</style><body></body></html>',
    }),
  );
  await page.route('**/api/v1/**', route => {
    const request = route.request();
    if (request.url().endsWith('/fulltext/raw')) return route.fulfill({ contentType: 'application/pdf', body: pdf });
    if (request.url().endsWith('/fulltext/structured')) return route.fulfill({ json: { structure } });
    if (request.method() === 'DELETE') {
      const id = decodeURIComponent(request.url().split('/').at(-1));
      deletedIds.push(id);
      annotations = annotations.filter(item => item.id !== id);
      return route.fulfill({ json: { deleted: true } });
    }
    return route.fulfill({ json: { annotations } });
  });

  await page.goto(origin);
  await page.evaluate(async () => {
    const { openPdfReader } = await import('/src/features/reader/pdf-reader.ts');
    window.reader = await openPdfReader({ articleId: 'ctx-delete-test', title: 'Right-click delete test' });
  });

  await page.waitForSelector('.reader-page-area .reader-annotation[data-annotation-id="hl-one"]');
  await page.waitForTimeout(200);

  // 1. Right-click directly over the painted highlight rectangle on the PDF page.
  const box = await page.locator('.reader-page-area .reader-annotation[data-annotation-id="hl-one"]').first().boundingBox();
  assert.ok(box, 'Highlight bounding box must exist');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });

  const menu = page.locator('.reader-annotation-context-menu');
  await menu.waitFor({ state: 'visible' });
  assert.equal(await menu.getAttribute('data-annotation-id'), 'hl-one');

  // Click Delete annotation and confirm in the dialog.
  await menu.locator('[data-annotation-context-action="delete"]').click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.reader-page-area .reader-annotation[data-annotation-id="hl-one"]'));
  assert.deepEqual(deletedIds, ['hl-one']);

  // 2. Right-click the second annotation in the Notes sidebar list and delete it.
  await page.locator('button[data-pane="annotations"]').click();
  const listItem = page.locator('.reader-annotation-list-item[data-annotation-id="hl-two"]');
  await listItem.waitFor({ state: 'visible' });
  await listItem.click({ button: 'right' });
  await menu.waitFor({ state: 'visible' });
  assert.equal(await menu.getAttribute('data-annotation-id'), 'hl-two');
  await menu.locator('[data-annotation-context-action="delete"]').click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.reader-annotation-list-item[data-annotation-id="hl-two"]'));
  assert.deepEqual(deletedIds, ['hl-one', 'hl-two']);

  await page.evaluate(() => window.reader.close());
  assert.deepEqual(errors, []);
  console.log('PASS: pdf-annotation-context-menu');
} finally {
  await browser?.close();
  await server.close();
}

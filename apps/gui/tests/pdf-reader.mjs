// Run with npm run test:pdf. Install a browser with npx playwright install chromium,
// or set PDF_TEST_CHROMIUM to an existing Chromium executable.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';

function fixture(rotation, strokes = 0) {
  const stream = '50 200 m 100 250 l S\n'.repeat(strokes) + 'BT /F1 20 Tf 1 0 0 1 82 700 Tm (Alignment regression test) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [10 20 622 812] /Rotate ${rotation} /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += 'xref\n0 6\n0000000000 65535 f \n';
  pdf += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}

const origin = 'http://127.0.0.1:1421';
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '1421', '--strictPort', '--bypass-lock'], { stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
server.stdout.on('data', chunk => { output += chunk; });
server.stderr.on('data', chunk => { output += chunk; });
let browser;
try {
  for (let attempt = 0; ; attempt++) {
    if (server.exitCode !== null || attempt > 600) throw new Error(`Vite failed: ${output}`);
    if (output.includes(origin)) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const executablePath = process.env.PDF_TEST_CHROMIUM || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  // A keep-alive editor stays laid out even when another tab is active.
  // Occlude it on the first drawing slice of a vector-heavy page.
  const busy = await browser.newPage();
  await busy.route(`${origin}/`, route => route.fulfill({ contentType: 'text/html',
    body: '<body><main style="position:absolute;inset:0"></main><input style="position:fixed;z-index:99999"></body>' }));
  await busy.route('**/vectors.pdf', route => route.fulfill({ contentType: 'application/pdf', body: fixture(0, 20000) }));
  await busy.goto(origin);
  await busy.evaluate(async () => {
    await import('/src/app.css');
    const { default: runtime } = await import('/@react-refresh');
    runtime.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { openStandalonePdf } = await import('/src/features/reader/pdf-reader.ts');
    const host = document.querySelector('main');
    localStorage.setItem('autonomics.pdf.sidebarOpen', '0');
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    window.draws = 0;
    CanvasRenderingContext2D.prototype.stroke = function (...args) {
      if (this.canvas.className === 'reader-page-canvas' && ++window.draws === 1) {
        host.inert = true;
      }
      return stroke.apply(this, args);
    };
    const bytes = new Uint8Array(await (await fetch('/vectors.pdf')).arrayBuffer());
    await openStandalonePdf(bytes, 'Vectors', { host }, new AbortController().signal);
  });
  await busy.waitForFunction(() => document.querySelector('main').inert);
  const stopped = await busy.evaluate(() => window.draws);
  await busy.locator('body > input').pressSequentially('typing', { delay: 20 });
  assert.equal(await busy.locator('body > input').inputValue(), 'typing');
  assert.equal(await busy.evaluate(() => window.draws), stopped, 'hidden reader must stop drawing');
  assert.equal(await busy.locator('.reader-thumbnail canvas').count(), 0);
  await busy.evaluate(() => { document.querySelector('main').inert = false; });
  await busy.locator('.reader-page-wrapper[data-has-bitmap=true]').waitFor();
  assert.ok(await busy.evaluate(() => window.draws > 20000), 'cancelled page must resume');
  await busy.locator('[data-action=sidebar]').first().evaluate(button => button.click());
  await busy.locator('.reader-thumbnail canvas').waitFor();
  await busy.close();
  console.log('PASS interrupted vector rendering, background input, resume and lazy thumbnails');

  for (const dpr of [1, 1.5, 2]) {
    for (const rotation of [0, 90, 180, 270]) {
      // With the sidebar closed these widths produce exactly 100% fit width.
      const pageWidth = rotation % 180 ? 792 : 612;
      const viewportWidth = pageWidth + (pageWidth + 24 <= 768 ? 24 : 48);
      const page = await browser.newPage({ viewport: { width: viewportWidth, height: 1100 }, deviceScaleFactor: dpr });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      let annotations = [];
      await page.route(`${origin}/`, route => route.fulfill({ contentType: 'text/html', body: '<html lang="zh-CN"><body></body></html>' }));
      await page.route('**/api/v1/**', async route => {
        const request = route.request();
        if (request.url().endsWith('/fulltext/raw')) return route.fulfill({ contentType: 'application/pdf', body: fixture(rotation) });
        if (request.method() === 'POST') {
          const annotation = { ...request.postDataJSON(), id: String(annotations.length) };
          annotations.push(annotation);
          return route.fulfill({ status: 201, json: { annotation } });
        }
        await route.fulfill({ json: { annotations } });
      });
      await page.goto(origin);
      await page.evaluate(async () => {
        localStorage.setItem('autonomics.pdf.sidebarOpen', '0');
        await import('/src/app.css');
        // These isolated fixtures bypass Vite's HTML transform.
        const { default: RefreshRuntime } = await import('/@react-refresh');
        RefreshRuntime.injectIntoGlobalHook(window);
        window.$RefreshReg$ = () => {};
        window.$RefreshSig$ = () => type => type;
        window.__vite_plugin_react_preamble_installed__ = true;
        const { openPdfReader } = await import('/src/features/reader/pdf-reader.ts');
        await openPdfReader({ articleId: 'regression', title: 'Alignment regression',
          onCollectMarkup: resource => { window.pageMarkup = resource; return true; } });
      });
      const ready = () => page.waitForFunction(() => document.querySelector('.reader-text-layer span') && !document.querySelector('.reader-page-wrapper.rendering'));
      await ready();
      // Allow the initial ResizeObserver notification to settle.
      await page.waitForTimeout(200);
      await ready();
      assert.equal(await page.locator('[data-output=zoom]').textContent(), '100%');
      if (dpr === 1 && rotation === 0) {
        // A workbench resize queues a fit while the wheel gesture is still pending.
        const wrapper = page.locator('.reader-page-wrapper');
        const width = await wrapper.evaluate(el => el.getBoundingClientRect().width);
        await page.evaluate(() => {
          const area = document.querySelector('.reader-page-area');
          const observer = new ResizeObserver(() => {
            observer.disconnect();
            area.dispatchEvent(new WheelEvent('wheel', {
              bubbles: true, cancelable: true, ctrlKey: true, deltaY: -100,
            }));
          });
          observer.observe(area);
          area.style.maxHeight = `${area.clientHeight - 10}px`;
        });
        // offsetWidth ignores the temporary CSS transform during the preview.
        await page.waitForFunction(expected =>
          Math.abs(document.querySelector('.reader-page-wrapper').offsetWidth - expected) < 1,
          width * 1.1, { timeout: 3000 });
        assert.equal(await page.locator('[data-output=zoom]').textContent(), '110%');
        await page.locator('.reader-page-area').evaluate(area => area.style.removeProperty('max-height'));
        await page.locator('[data-action=fit-width]').evaluate(button => button.click());
        await ready();
      }
      for (const [zoomed,underline] of [[false,false],[false,true],[true,false],[false,true]]) {
        if (zoomed) {
          await page.locator('[data-action=zoom-in]').evaluate(button => button.click());
          await ready();
        }
        const geometry = await page.evaluate(() => {
          const layer = document.querySelector('.reader-text-layer');
          const wrapper = layer.parentElement;
          const span = layer.querySelector('span');
          const range = document.createRange();
          range.selectNodeContents(span.firstChild);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          const rect = range.getBoundingClientRect();
          const origin = wrapper.getBoundingClientRect();
          wrapper.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          // Measure painted pixels independently of the text layer.
          const canvas = wrapper.querySelector('canvas');
          const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
          let left = canvas.width, top = canvas.height, right = 0, bottom = 0;
          for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
            const index = (y * canvas.width + x) * 4;
            if (pixels[index] < 100 && pixels[index + 1] < 100 && pixels[index + 2] < 100) {
              left = Math.min(left, x); top = Math.min(top, y);
              right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
            }
          }
          return {
            span: span.outerHTML,
            selection: { left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, height: rect.height },
            ink: { width: (right - left) * origin.width / canvas.width, height: (bottom - top) * origin.height / canvas.height },
          };
        });
        const axis = rotation % 180 ? 'height' : 'width';
        assert.ok(Math.abs(geometry.selection[axis] - geometry.ink[axis]) < 5,
          `Glyph/selection mismatch DPR=${dpr} rotation=${rotation}: ${JSON.stringify(geometry)}`);
        await page.waitForFunction(() => !document.querySelector('.reader-selection-popup').hidden);
        const annotationId = annotations.length;
        const tool = underline ? '[data-action=tool-underline]' : '[data-color]';
        await page.locator(tool).first().evaluate(button => button.click());
        await page.waitForFunction(count => document.querySelectorAll(`[data-annotation-id="${count}"]`).length > 0, annotationId);
        assert.equal(annotations[annotationId].kind, underline ? 'underline' : 'highlight');
        if (underline) await page.locator(tool).evaluate(button => button.click());
        const highlight = await page.evaluate(() => {
          const nodes = [...document.querySelectorAll('.reader-annotation')];
          const latest = nodes.at(-1).dataset.annotationId;
          const rects = nodes.filter(node => node.dataset.annotationId === latest).map(node => node.getBoundingClientRect());
          const origin = document.querySelector('.reader-page-wrapper').getBoundingClientRect();
          const left = Math.min(...rects.map(rect => rect.left));
          const top = Math.min(...rects.map(rect => rect.top));
          return { left: left - origin.left, top: top - origin.top, width: Math.max(...rects.map(rect => rect.right)) - left, height: Math.max(...rects.map(rect => rect.bottom)) - top };
        });
        for (const key of ['left', 'top', 'width', 'height']) assert.ok(Math.abs(highlight[key] - geometry.selection[key]) < 1,
          `Highlight mismatch DPR=${dpr} rotation=${rotation} ${key}`);
      }
      await page.evaluate(() => { for (let index = 0; index < 8; index++) document.querySelector('[data-action=zoom-in]').click(); });
      await ready();
      assert.equal(await page.locator('.reader-text-layer span').count(), 1, 'Stale text layers after rapid zoom');
      assert.ok(!(await page.locator('[data-output=status]').textContent()).includes('failed'));
      if (dpr === 1 && rotation === 0) {
        for (const width of [320, 375, 430, 768]) {
          await page.setViewportSize({ width, height: 800 });
          await page.locator('[data-action=fit-width]').evaluate(button => button.click());
          await page.waitForTimeout(250);
          await ready();
          const fits = await page.evaluate(() => {
            const area = document.querySelector('.reader-page-area');
            const wrapper = document.querySelector('.reader-page-wrapper').getBoundingClientRect();
            const bounds = area.getBoundingClientRect();
            return area.scrollWidth <= area.clientWidth + 1
              && wrapper.left >= bounds.left && wrapper.right <= bounds.right + 1
              && document.documentElement.scrollWidth <= innerWidth;
          });
          assert.ok(fits, `Fit width overflows at mobile width ${width}`);
        }
        await page.setViewportSize({ width: viewportWidth, height: 1100 });
        await page.evaluate(async () => {
          const host = document.createElement('div'); host.id = 'reader-host';
          Object.assign(host.style, { position: 'relative', width: '500px', height: '600px' }); document.body.append(host);
          const { openPdfReader } = await import('/src/features/reader/pdf-reader.ts');
          await openPdfReader({ articleId: 'regression', title: 'Hosted PDF', host, onReference: reference => { window.readerReference = reference; } });
        });
        await ready();
        const hosted = page.locator('.zotero-pdf-reader[data-hosted]');
        const bounds = await hosted.boundingBox(), hostBounds = await page.locator('#reader-host').boundingBox();
        assert.ok(Math.abs(bounds.width - hostBounds.width) < 1 && Math.abs(bounds.height - hostBounds.height) < 1);
        assert.equal(await hosted.getAttribute('role'), 'region'); assert.equal(await hosted.getAttribute('aria-modal'), null);
        await page.evaluate(() => {
          const span = document.querySelector('.reader-text-layer span'); const range = document.createRange(); range.selectNodeContents(span);
          getSelection().removeAllRanges(); getSelection().addRange(range);
          document.querySelector('.reader-page-wrapper').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        });
        await page.waitForFunction(() => !document.querySelector('.reader-selection-popup').hidden);
        await hosted.locator('[data-action=add-selection-context]').evaluate(button => button.click());
        const reference = await page.evaluate(() => window.readerReference);
        assert.equal(reference.page, 1); assert.equal(reference.text, 'Alignment regression test');
      }
      if (dpr === 1 && rotation === 90) {
        await page.evaluate(async () => {
          const { i18next } = await import('/src/features/reader/i18n.ts');
          await i18next.changeLanguage('en');
        });
        const openMarkup = () => page.locator('[data-action="page-markup"]').evaluate(button => button.click());
        const editor = page.getByTestId('pdf-page-markup');
        const overlay = page.locator('.reader-page-markup');
        await openMarkup();
        await editor.getByRole('button', { name: 'Draw', exact: true }).click();
        const drawing = await editor.getByTestId('image-markup-canvas').boundingBox();
        await page.mouse.move(drawing.x + drawing.width * 0.25, drawing.y + drawing.height * 0.25);
        await page.mouse.down();
        await page.mouse.move(drawing.x + drawing.width * 0.55, drawing.y + drawing.height * 0.45, { steps: 5 });
        await page.mouse.up();
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        await overlay.waitFor();
        assert.ok(await overlay.evaluate(canvas => {
          const { width, height } = canvas;
          const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
          return pixels.some((value, index) => index % 4 === 3 && value > 0);
        }));
        await page.locator('[data-action=zoom-in]').evaluate(button => button.click());
        await ready();
        await overlay.waitFor();
        await openMarkup();
        await editor.getByRole('button', { name: 'Undo', exact: true }).click();
        await overlay.waitFor({ state: 'detached' });
        await editor.getByRole('button', { name: 'Redo', exact: true }).click();
        await editor.getByRole('button', { name: 'Annotate', exact: true }).click();
        await editor.getByRole('complementary').waitFor();
        await page.waitForFunction(() => {
          const viewport = document.querySelector('[data-testid="pdf-page-markup"] [tabindex="0"][aria-label="Image viewport"]');
          return viewport && viewport.scrollWidth <= viewport.clientWidth;
        });
        const rect = await editor.getByTestId('image-markup-canvas').boundingBox();
        const drag = async (x1, y1, x2, y2) => {
          await page.mouse.move(rect.x + rect.width * x1, rect.y + rect.height * y1);
          await page.mouse.down();
          await page.mouse.move(rect.x + rect.width * x2, rect.y + rect.height * y2, { steps: 5 });
          await page.mouse.up();
        };
        await drag(0.8, 0.75, 0.4, 0.5);
        const note = editor.getByRole('textbox', { name: 'Write a note' });
        await note.fill('Check axis');
        assert.ok(await page.getByRole('button', { name: 'Done', exact: true }).isDisabled());
        await note.press('Enter');
        const box = editor.getByRole('button', { name: 'Note 1 · Check axis' });
        const initialBox = await box.boundingBox();
        assert.ok(Math.abs(initialBox.width - rect.width * 0.4) < 2 && Math.abs(initialBox.height - rect.height * 0.25) < 2);
        await drag(0.6, 0.6, 0.5, 0.5);
        const moved = await box.boundingBox();
        assert.ok(Math.abs(moved.x - initialBox.x + rect.width * 0.1) < 2);
        await editor.getByRole('button', { name: 'Add to context tray' }).click();
        const capture = await page.evaluate(() => window.pageMarkup);
        assert.equal(capture.description, '1. Check axis');
        assert.equal(capture.location.page, 1);
        assert.equal(capture.location.uri, 'bib:regression');
        assert.equal(capture.location.marks[1].points.length, 2);
        assert.match(capture.content, /^data:image\/png;base64,/);
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        await overlay.waitFor();
        const reopenPdf = async (articleId = 'regression') => {
          await page.locator('[data-action="close"]').evaluate(button => button.click());
          await page.locator('.zotero-pdf-reader').waitFor({ state: 'detached' });
          await page.evaluate(async articleId => {
            const { openPdfReader } = await import('/src/features/reader/pdf-reader.ts');
            await openPdfReader({ articleId, title: 'Alignment regression' });
          }, articleId);
          await ready();
        };
        const savedPixels = await overlay.evaluate(canvas => canvas.toDataURL());
        await reopenPdf('another-article');
        assert.equal(await overlay.count(), 0);
        await reopenPdf();
        await overlay.waitFor();
        assert.equal(await overlay.evaluate(canvas => canvas.toDataURL()), savedPixels);
        await page.getByRole('button', { name: 'Note 1 · Check axis' }).click();
        await note.waitFor();
        assert.equal(await note.inputValue(), 'Check axis');
        await note.fill('Not committed');
        await note.press('Escape');
        await box.waitFor();
        assert.equal(await note.count(), 0);
        await editor.getByRole('button', { name: 'Clear markup', exact: true }).click();
        await page.getByRole('button', { name: 'Done', exact: true }).click();
        await reopenPdf();
        assert.equal(await overlay.count(), 0);
        console.log('PASS image markup persists after closing, is scoped to the document, and stays deleted after reopening');
      }
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`PASS DPR=${dpr}, rotation=${rotation}: 100%, zoom, glyph bounds, highlights, rapid zoom`);
    }
  }
  const workbenchPage = await browser.newPage({ viewport: { width: 375, height: 812 } });
  await workbenchPage.route('**/api/session', route => route.fulfill({ json: {} }));
  await workbenchPage.route('**/api/v1/**', route => {
    const url = route.request().url();
    if (url.endsWith('/events')) return new Promise(() => {});
    if (url.endsWith('/state')) return route.fulfill({ json: {
      last_seq: 0, agents: [], contexts: {}, display_settings: {},
    } });
    if (url.endsWith('/acp/workspaces')) return route.fulfill({ json: [] });
    if (url.endsWith('/acp/usage')) return route.fulfill({ json: {
      providers: {}, credentials: {}, refreshing: false,
      preferences: { pinned_providers: [], enabled_providers: [], status_bar_windows: {}, status_bar_mode: 'selected' },
    } });
    if (url.endsWith('/fulltext/raw')) return route.fulfill({ contentType: 'application/pdf', body: fixture(0) });
    return route.fulfill({ json: { annotations: [], articles: [], collections: [], total: 0 } });
  });
  await workbenchPage.goto(origin);
  await workbenchPage.locator('[data-workbench]').waitFor();
  await workbenchPage.evaluate(async () => {
    localStorage.setItem('autonomics.pdf.sidebarOpen', '0');
    const { openEditor } = await import('/src/app/workbench/workbench-store.ts');
    openEditor({ kind: 'reader', params: { articleId: 'mobile-regression', title: 'Very long PDF document title '.repeat(12) }, activate: true });
  });
  await workbenchPage.locator('[data-reader-host] .reader-text-layer span').waitFor();
  for (const width of [320, 375, 430, 768]) {
    await workbenchPage.setViewportSize({ width, height: 812 });
    await workbenchPage.waitForTimeout(300);
    for (const action of ['fit-width', 'zoom-in', 'sidebar']) {
      await workbenchPage.locator(`[data-reader-host] [data-action="${action}"]`).evaluate(button => button.click());
      await workbenchPage.waitForTimeout(250);
      const bounds = await workbenchPage.evaluate(() => ({
        document: document.documentElement.scrollWidth,
        workbench: document.querySelector('[data-workbench]').getBoundingClientRect().width,
        host: document.querySelector('[data-reader-host]').getBoundingClientRect().right,
      }));
      assert.ok(bounds.document <= width && bounds.workbench <= width && bounds.host <= width + 1,
        `PDF expands workbench at ${width}px after ${action}: ${JSON.stringify(bounds)}`);
    }
  }
  await workbenchPage.setViewportSize({ width: 1280, height: 900 });
  const firstReader = workbenchPage.locator('[data-reader-host="mobile-regression"]');
  await firstReader.locator('.reader-page-wrapper[data-near-viewport]').first().waitFor();
  await workbenchPage.locator('[data-reader-loading]').waitFor({ state: 'detached' });
  const sidebar = firstReader.locator('.reader-sidebar-shell');
  if (await firstReader.locator('.zotero-pdf-reader').evaluate(reader => reader.classList.contains('sidebar-closed'))) {
    await firstReader.locator('[data-action="sidebar"]').evaluate(button => button.click());
  }
  await sidebar.waitFor({ state: 'visible' });
  assert.equal(await firstReader.locator('.reader-status').isVisible(), false);
  await sidebar.locator('.reader-rail-button[data-pane="search"]').evaluate(button => button.click());
  assert.equal(await sidebar.locator('[data-pane="search"].reader-sidebar-pane').isVisible(), true);
  const readerId = await workbenchPage.evaluate(async () => {
    const store = await import('/src/app/workbench/workbench-store.ts');
    const { activeEditorContext } = await import('/src/app/workbench/active-editor-context.ts');
    const id = activeEditorContext(store.getWorkbenchState()).editor.id;
    store.openEditor({ kind: 'reader', params: { articleId: 'second-reader', title: 'Second reader' }, activate: true });
    return id;
  });
  const secondReader = workbenchPage.locator('[data-reader-host="second-reader"]');
  await secondReader.locator('.reader-text-layer span').waitFor();
  assert.equal(await secondReader.locator('.reader-sidebar-shell').count(), 1);
  assert.equal(await sidebar.isVisible(), false);
  assert.equal(await sidebar.count(), 1);
  await workbenchPage.evaluate(async id => {
    const store = await import('/src/app/workbench/workbench-store.ts');
    store.activateEditorById(id);
  }, readerId);
  await sidebar.locator('[data-pane="search"].reader-sidebar-pane').waitFor({ state: 'visible' });
  assert.equal(await sidebar.count(), 1);
  await firstReader.locator('[data-action="zoom-in"]').evaluate(button => button.click());
  const area = firstReader.locator('.reader-page-area');
  await workbenchPage.waitForFunction(() => {
    const area = document.querySelector('[data-reader-host="mobile-regression"] .reader-page-area');
    return area && area.scrollHeight - area.clientHeight > 100;
  });
  await area.evaluate(el => { el.scrollTop = 100; });
  const { previousProject, previousOffset } = await workbenchPage.evaluate(async () => {
    const store = await import('/src/app/workbench/workbench-store.ts');
    const project = store.activeProjectId();
    const offset = document.querySelector('[data-reader-host="mobile-regression"] .reader-page-area').scrollTop;
    store.saveProject('PDF switch test', 'pdf-workspace');
    return { previousProject: project, previousOffset: offset };
  });
  assert.ok(previousOffset > 0);
  await firstReader.waitFor({ state: 'detached' });
  await workbenchPage.evaluate(async project => {
    const store = await import('/src/app/workbench/workbench-store.ts');
    store.switchProject(project);
  }, previousProject);
  await firstReader.locator('.reader-text-layer span').first().waitFor();
  await workbenchPage.waitForFunction(offset => {
    const area = document.querySelector('[data-reader-host="mobile-regression"] .reader-page-area');
    return area && Math.abs(area.scrollTop - offset) <= 1;
  }, previousOffset);
  await workbenchPage.close();
  console.log('PASS mobile PDF inside workbench: fit, zoom, sidebar, long title');

  // Stage 1 + Stage 2 zoom optimization verification:
  // - Existing canvas bitmap and TextLayer DOM nodes stay intact during zoom (no blank reload flash)
  // - Base canvas stays capped under MAX_BASE_CANVAS_PIXELS at high zoom
  // - High-DPI viewport tile overlay renders sharp ink for the visible slice, tracks panning, and clears when zoomed out
  const zoomPage = await browser.newPage({ viewport: { width: 800, height: 700 }, deviceScaleFactor: 2 });
  const zoomErrors = [];
  zoomPage.on('pageerror', error => zoomErrors.push(error.message));
  await zoomPage.route(`${origin}/`, route => route.fulfill({ contentType: 'text/html', body: '<html lang="zh-CN"><body></body></html>' }));
  await zoomPage.route('**/api/v1/**', route => route.request().url().endsWith('/fulltext/raw')
    ? route.fulfill({ contentType: 'application/pdf', body: fixture(0) })
    : route.fulfill({ json: { annotations: [] } }));
  await zoomPage.goto(origin);
  await zoomPage.evaluate(async () => {
    localStorage.setItem('autonomics.pdf.sidebarOpen', '0');
    await import('/src/app.css');
    const { default: RefreshRuntime } = await import('/@react-refresh');
    RefreshRuntime.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { openPdfReader } = await import('/src/features/reader/pdf-reader.ts');
    window.zoomReader = await openPdfReader({ articleId: 'zoom-opt', title: 'Zoom optimization regression' });
  });
  const zoomReady = () => zoomPage.waitForFunction(() =>
    document.querySelector('.reader-text-layer span') && !document.querySelector('.reader-page-wrapper.rendering'),
  );
  await zoomReady();
  await zoomPage.waitForTimeout(200);
  await zoomReady();

  // Immediately after rapid zoom clicks (before debounce settles), the previous canvas
  // must stay non-empty with data-has-bitmap="true", and the text span node must be reused.
  const midZoom = await zoomPage.evaluate(() => {
    const wrapper = document.querySelector('.reader-page-wrapper');
    const spanBefore = wrapper.querySelector('.reader-text-layer span');
    window.__zoomSpanBefore = spanBefore;
    const widthBefore = parseFloat(wrapper.style.width);
    for (let i = 0; i < 8; i++) document.querySelector('[data-action=zoom-in]').click();
    const canvas = wrapper.querySelector('.reader-page-canvas');
    const spanAfter = wrapper.querySelector('.reader-text-layer span');
    return {
      hasBitmap: wrapper.dataset.hasBitmap,
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
      widthBefore,
      widthAfter: parseFloat(wrapper.style.width),
      sameTextSpan: spanBefore === spanAfter,
    };
  });
  assert.equal(midZoom.hasBitmap, 'true', 'Wrapper must keep existing bitmap during zoom');
  assert.ok(midZoom.canvasWidth > 0 && midZoom.canvasHeight > 0, 'Base canvas must not be wiped to 0 during zoom');
  assert.ok(midZoom.widthAfter > midZoom.widthBefore * 3, 'Wrapper CSS width must scale immediately during zoom');
  assert.equal(midZoom.sameTextSpan, true, 'TextLayer DOM nodes must be reused on pure zoom');

  await zoomReady();
  // Scroll near the top where the fixture text ("Alignment regression test") lives so tile ink can be verified.
  await zoomPage.evaluate(() => {
    const area = document.querySelector('.reader-page-area');
    area.scrollLeft = 0;
    area.scrollTop = 0;
  });
  await zoomPage.waitForTimeout(250);
  await zoomReady();

  const highZoom = await zoomPage.evaluate(() => {
    const wrapper = document.querySelector('.reader-page-wrapper');
    const base = wrapper.querySelector('.reader-page-canvas');
    const tile = wrapper.querySelector('.reader-page-tile');
    const basePixels = base.width * base.height;
    const baseDensity = base.width / parseFloat(base.style.width);
    const tileDensity = tile.hidden ? 0 : tile.width / parseFloat(tile.style.width);
    const tilePixels = tile.hidden ? [] : tile.getContext('2d').getImageData(0, 0, tile.width, tile.height).data;
    let hasInk = false;
    for (let i = 0; i < tilePixels.length; i += 4) {
      if (tilePixels[i] < 100 && tilePixels[i + 1] < 100 && tilePixels[i + 2] < 100 && tilePixels[i + 3] > 200) {
        hasInk = true;
        break;
      }
    }
    return {
      sameTextSpan: wrapper.querySelector('.reader-text-layer span') === window.__zoomSpanBefore,
      basePixels,
      baseDensity,
      tileHidden: tile.hidden,
      tileWidth: tile.width,
      tileHeight: tile.height,
      tileLeft: parseFloat(tile.style.left || '0'),
      tileTop: parseFloat(tile.style.top || '0'),
      tileDensity,
      hasInk,
    };
  });
  assert.equal(highZoom.sameTextSpan, true, 'TextLayer span must remain intact after high-zoom render settles');
  assert.ok(highZoom.basePixels <= 6_100_000, `Base canvas pixels must be capped (got ${highZoom.basePixels})`);
  assert.equal(highZoom.tileHidden, false, 'High-DPI viewport tile must be visible at high zoom');
  assert.ok(highZoom.tileWidth > 0 && highZoom.tileHeight > 0, 'High-DPI viewport tile must have non-zero size');
  assert.ok(highZoom.tileDensity > highZoom.baseDensity * 1.1,
    `Tile density (${highZoom.tileDensity}) must exceed capped base density (${highZoom.baseDensity})`);
  assert.equal(highZoom.hasInk, true, 'High-DPI viewport tile must paint visible PDF ink');

  // Panning far outside the initial tile's overscan must reposition the tile to cover the new viewport.
  await zoomPage.evaluate(() => {
    const area = document.querySelector('.reader-page-area');
    area.scrollLeft = area.scrollWidth;
    area.scrollTop = area.scrollHeight;
  });
  await zoomPage.waitForTimeout(250);
  await zoomReady();
  const pannedTile = await zoomPage.evaluate(() => {
    const tile = document.querySelector('.reader-page-tile');
    return {
      hidden: tile.hidden,
      left: parseFloat(tile.style.left || '0'),
      top: parseFloat(tile.style.top || '0'),
    };
  });
  assert.equal(pannedTile.hidden, false, 'Tile must remain visible after panning');
  assert.ok(pannedTile.left > highZoom.tileLeft + 100 || pannedTile.top > highZoom.tileTop + 100,
    `Tile must reposition after panning: before=(${highZoom.tileLeft},${highZoom.tileTop}) after=(${pannedTile.left},${pannedTile.top})`);

  // Returning to fit-width (below the base pixel cap) must clear and hide the tile overlay.
  await zoomPage.locator('[data-action=fit-width]').evaluate(button => button.click());
  await zoomReady();
  const afterFit = await zoomPage.evaluate(() => {
    const tile = document.querySelector('.reader-page-tile');
    return { hidden: tile.hidden, width: tile.width, height: tile.height };
  });
  assert.equal(afterFit.hidden, true, 'Tile overlay must hide when base canvas is no longer capped');
  assert.equal(afterFit.width, 0, 'Hidden tile canvas must release its backing store');

  // Ctrl+Wheel zoom must use GPU transform preview without mutating wrapper layout mid-gesture,
  // and commit smoothly without re-rendering the base canvas when entering high-zoom tile mode.
  const wheelMid = await zoomPage.evaluate(async () => {
    const wrapper = document.querySelector('.reader-page-wrapper');
    const pages = document.querySelector('.reader-pages');
    window.__wheelBaseBefore = wrapper.querySelector('.reader-page-canvas');
    const widthBefore = parseFloat(wrapper.style.width);
    const areaRect = document.querySelector('.reader-page-area').getBoundingClientRect();
    for (let i = 0; i < 10; i++) {
      document.querySelector('.zotero-pdf-reader').dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, ctrlKey: true, deltaY: -120,
        clientX: areaRect.left + areaRect.width / 2, clientY: areaRect.top + areaRect.height / 2,
      }));
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      transform: pages.style.transform,
      widthDuringGesture: parseFloat(wrapper.style.width),
      widthBefore,
    };
  });
  assert.match(wheelMid.transform, /scale\(/, 'Wheel zoom must use GPU transform preview during gesture');
  assert.equal(wheelMid.widthDuringGesture, wheelMid.widthBefore, 'Wheel zoom must not reflow page wrappers mid-gesture');

  await zoomPage.waitForFunction(() => !document.querySelector('.reader-pages').style.transform);
  await zoomReady();
  const wheelAfter = await zoomPage.evaluate(() => {
    const wrapper = document.querySelector('.reader-page-wrapper');
    const tile = wrapper.querySelector('.reader-page-tile');
    return {
      widthAfter: parseFloat(wrapper.style.width),
      reusedBaseCanvas: wrapper.querySelector('.reader-page-canvas') === window.__wheelBaseBefore,
      tileHidden: tile.hidden,
      tileWidth: tile.width,
    };
  });
  assert.ok(wheelAfter.widthAfter > wheelMid.widthBefore * 2, 'Wheel zoom must commit final page layout');
  assert.equal(wheelAfter.reusedBaseCanvas, true, 'Entering high-zoom tile mode must not redundantly re-render base canvas');
  assert.equal(wheelAfter.tileHidden, false, 'Committed high-zoom wheel gesture must render crisp viewport tile');
  assert.ok(wheelAfter.tileWidth > 0, 'Committed tile canvas must be populated');

  assert.deepEqual(zoomErrors, []);
  await zoomPage.close();
  console.log('PASS smooth GPU wheel zoom, preserved bitmap/TextLayer, single-pass tile render, and panning');
} finally {
  await browser?.close();
  server.kill();
  if (server.exitCode === null) await once(server, 'exit');
}

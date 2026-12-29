// Verifies that opened workspace file viewers preserve and restore their
// viewport position (scroll, zoom, active sheet/pane) when files change on
// disk and reload live—including recovery from transient read/parse errors.
// Run with: node tests/acp-file-reload-viewport.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { strToU8, zipSync } from 'fflate';
import * as XLSX from 'xlsx';

function multiPagePdf(pageTexts) {
  const objects = [];
  const kids = [];
  // 1: Catalog, 2: Pages, 3: Font
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(''); // placeholder for Pages
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (let i = 0; i < pageTexts.length; i++) {
    const pageObj = objects.length + 1;
    const contentObj = objects.length + 2;
    kids.push(`${pageObj} 0 R`);
    const escaped = pageTexts[i].replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const stream = `BT /F1 18 Tf 40 700 Td (${escaped}) Tj ET\n`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}endstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pageTexts.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  return Buffer.from(pdf + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`, 'ascii');
}

function makeCsv(tag) {
  const cols = Array.from({ length: 18 }, (_, c) => `Column_${c + 1}`);
  const lines = [cols.join(',')];
  for (let r = 1; r <= 140; r++) {
    lines.push(cols.map((_, c) => `${tag}_R${r}_C${c + 1}_value`).join(','));
  }
  return lines.join('\n') + '\n';
}

function makeWorkbook(tag) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Metric', 'Value'], ['Version', tag]]), 'Summary');
  const header = Array.from({ length: 16 }, (_, c) => `Col_${c + 1}`);
  const rows = [header];
  for (let r = 1; r <= 120; r++) {
    rows.push(header.map((_, c) => `${tag}_S2_R${r}_C${c + 1}`));
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Measurements');
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

function makeText(tag) {
  const pad = 'x'.repeat(180);
  return Array.from({ length: 180 }, (_, i) => `${tag} line ${String(i + 1).padStart(3, '0')} ${pad}`).join('\n') + '\n';
}

const port = process.env.ACP_VIEWPORT_TEST_PORT ?? '1458';
const origin = `http://127.0.0.1:${port}`;
const server = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', port, '--strictPort', '--bypass-lock'],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

let output = '';
let browser;
const errors = [];
server.stdout.on('data', (chunk) => { output += chunk; });
server.stderr.on('data', (chunk) => { output += chunk; });

try {
  for (let n = 0; !output.includes(origin); n++) {
    if (server.exitCode !== null || n > 1200) throw new Error(output);
    await new Promise((r) => setTimeout(r, 50));
  }

  browser = await chromium.launch({
    executablePath:
      process.env.PDF_TEST_CHROMIUM ||
      (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined),
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(20000);
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error('PAGE ERROR', e.stack);
  });

  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    const workspaceStreams = new Set();
    window.EventSource = class extends EventTarget {
      constructor(url, options) {
        const target = new URL(url, location.origin);
        if (target.pathname !== '/api/v1/acp/workspace-file-events') return new NativeEventSource(url, options);
        super();
        this.workspaces = target.searchParams.get('workspaces').split(',');
        workspaceStreams.add(this);
      }
      close() {
        workspaceStreams.delete(this);
      }
    };
    window.emitWorkspaceFileChanges = (paths) => {
      for (const stream of workspaceStreams) {
        if (stream.workspaces.includes('ws-1')) {
          stream.dispatchEvent(new MessageEvent('ws-1', { data: JSON.stringify(paths) }));
        }
      }
      return workspaceStreams.size;
    };
    localStorage.setItem('autonomics.lang', 'en');
  });

  const now = Date.now();
  const harness = {
    id: 'harness-1', name: 'Viewport Harness', preset: null, command: 'mock-acp', args: [], env: {},
    env_remove: [], default_cwd: null, auth_method: null, permission_mode: 'ask',
    attach_mcp: false, mcp_access: 'read_only', enabled: true, created_at: now, updated_at: now,
  };
  const workspaces = [{
    id: 'ws-1', name: 'Manuscript', slug: 'Manuscript', kind: 'managed',
    root_path: '/data/workspaces/Manuscript', parent_workspace_id: null, git_branch: null,
    base_branch: null, mounts: [], default_harness_id: null, permission_mode: 'auto_allow_workspace',
    mcp_access: 'read_only', standing_instructions: null, wiki_entry_id: null, tags: [],
    pinned: false, archived: false, created_by_agent: null, created_at: now, updated_at: now,
    session_count: 1,
  }];
  const sessionSummary = {
    id: 'sess-1', workspace_id: 'ws-1', harness_id: 'harness-1', harness_name: 'Viewport Harness',
    title: 'Draft Session', cwd: '/data/workspaces/Manuscript', additional_dirs: [],
    external_session_id: 'ext-1', permission_mode: 'auto_allow_workspace', attach_mcp: false,
    mcp_attached: false, status: 'idle', live: true, pending_permissions_count: 0,
    last_error: null, created_at: now, updated_at: now,
  };
  const sessionDetail = {
    ...sessionSummary,
    agent_info: { name: 'mock', title: 'Viewport Harness', version: '1.0.0' },
    capabilities: { load_session: true, mcp_http: false },
    config_options: [], modes: null, models: null, available_commands: [], plan: [],
    usage: null, pending_permissions: [], queued_prompts: [], stderr: [],
    events: [
      { seq: 1, session_id: 'sess-1', turn_id: 't0', kind: 'user_prompt', payload: { text: 'Check outputs' }, created_at: now },
    ],
  };
  const fileEntry = (path, len = 1024) => ({ path, is_dir: false, len, modified_at: now, writable: true });

  let pdfBytes = multiPagePdf(['PDF_V1_PAGE_1', 'PDF_V1_PAGE_2', 'PDF_V1_PAGE_3', 'PDF_V1_PAGE_4', 'PDF_V1_PAGE_5']);
  let latePdfBytes = Buffer.from('corrupt-initial-pdf');
  let lateTextReady = false;
  let csvText = makeCsv('CSV_V1');
  const makeWord = text => Buffer.from(zipSync({
    'word/document.xml': strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`),
  }));
  let wordBytes = makeWord('WORD_V1');
  let wordReads = 0;
  let xlsxBytes = makeWorkbook('XLSX_V1');
  let textContent = makeText('TXT_V1');
  let textFailOnce = false;
  let imageColor = '#cc2222';
  let imageCorrupt = false;

  const renderPng = async (fill) => {
    const base64 = await page.evaluate((color) => {
      const canvas = document.createElement('canvas');
      canvas.width = 1600;
      canvas.height = 1200;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png').split(',')[1];
    }, fill);
    return Buffer.from(base64, 'base64');
  };

  await page.route(`${origin}/api/session`, (r) => r.fulfill({ json: {} }));
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace('/api/v1', '');
    const method = req.method();
    if (path === '/events') return;
    if (path === '/state') {
      return route.fulfill({ json: {
        last_seq: 0, agents: [], contexts: {},
        display_settings: { collapse_thinking: false, collapse_tool_calls: false, collapse_tool_results: false },
      } });
    }
    if (path === '/embedding-config') return route.fulfill({ json: { enabled: false, base_url: 'http://127.0.0.1:11434', model: 'qwen3-embedding:0.6b', batch_size: 32, timeout_secs: 30 } });
    if (path === '/storage/agents') return route.fulfill({ json: [] });
    if (path === '/settings') return route.fulfill({ json: {} });
    if (path === '/gateway/status') return route.fulfill({ json: { running: true } });
    if (path.startsWith('/bib/')) return route.fulfill({ json: { collections: [], articles: [], sources: [], rules: [], items: [], total: 0 } });
    if (path === '/acp/presets' || path === '/acp/registry') return route.fulfill({ json: [] });
    if (path === '/acp/sessions' && method === 'GET') return route.fulfill({ json: [sessionSummary] });
    if (path === '/acp/sessions/sess-1' && method === 'GET') return route.fulfill({ json: sessionDetail });
    if (path === '/acp/sessions/sess-1/mcp' && method === 'GET') return route.fulfill({ json: { servers: [], running: true, restart_recommended: false } });
    if (path === '/acp/sessions/sess-1/distillations' && method === 'GET') return route.fulfill({ json: [] });
    if (path === '/acp/harnesses') return route.fulfill({ json: [harness] });
    if (path === '/acp/usage') {
      return route.fulfill({ json: {
        providers: {}, credentials: {}, refreshing: false,
        preferences: { enabled_providers: {}, pinned_providers: [], percentage_display: 'used', status_bar_mode: 'off', status_bar_windows: {}, poll_interval_secs: 60 },
      } });
    }
    if (path === '/acp/workspaces' && method === 'GET') return route.fulfill({ json: workspaces });
    if (path === '/acp/workspaces/ws-1/outputs' && method === 'GET') return route.fulfill({ json: { workspace_id: 'ws-1', truncated: false, entries: [] } });
    if (path === '/acp/workspaces/ws-1/git' && method === 'GET') return route.fulfill({ json: null });
    if (path === '/acp/workspaces/ws-1/files' && method === 'GET') {
      return route.fulfill({ json: [
        fileEntry('notes.txt', textContent.length),
        fileEntry('report.pdf', pdfBytes.length),
        fileEntry('results.csv', csvText.length),
        fileEntry('paper.docx', wordBytes.length),
        fileEntry('workbook.xlsx', xlsxBytes.length),
        fileEntry('plot.png', 4096),
        fileEntry('late.pdf', latePdfBytes.length),
        fileEntry('late.txt', 256),
      ] });
    }
    if (path === '/acp/workspaces/ws-1/file/binary' && method === 'PUT') {
      assert.equal(url.searchParams.get('path'), 'workbook.xlsx');
      const size = Number(url.searchParams.get('original_size'));
      const body = req.postDataBuffer();
      if (!body.subarray(0, size).equals(xlsxBytes)) {
        return route.fulfill({ status: 412, json: { error: 'file_changed' } });
      }
      xlsxBytes = body.subarray(size);
      return route.fulfill({ status: 204 });
    }
    if (path === '/acp/workspaces/ws-1/file' && method === 'GET') {
      const filename = url.searchParams.get('path');
      if (filename === 'paper.docx') {
        wordReads++;
        return route.fulfill({ contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: wordBytes });
      }
      if (filename === 'notes.txt') {
        if (textFailOnce) {
          textFailOnce = false;
          return route.fulfill({ status: 500, json: { error: 'transient read error' } });
        }
        return route.fulfill({ contentType: 'text/plain', body: textContent });
      }
      if (filename === 'late.txt') {
        if (!lateTextReady) return route.fulfill({ status: 500, json: { error: 'initial read error' } });
        return route.fulfill({ contentType: 'text/plain', body: 'LATE_TEXT_RECOVERED\n' });
      }
      if (filename === 'report.pdf') {
        return route.fulfill({ contentType: 'application/pdf', body: pdfBytes });
      }
      if (filename === 'late.pdf') {
        return route.fulfill({ contentType: 'application/pdf', body: latePdfBytes });
      }
      if (filename === 'results.csv') {
        return route.fulfill({ contentType: 'text/csv', body: csvText });
      }
      if (filename === 'workbook.xlsx') {
        return route.fulfill({ contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: xlsxBytes });
      }
      if (filename === 'plot.png') {
        if (imageCorrupt) {
          return route.fulfill({ contentType: 'image/png', body: Buffer.from('not-a-png') });
        }
        return route.fulfill({ contentType: 'image/png', body: await renderPng(imageColor) });
      }
    }
    return route.fulfill({ status: 404, json: { error: 'Not mocked: ' + method + ' ' + path } });
  });
  await page.route('**/api/v1/events', () => new Promise(() => {}));

  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('main[data-workbench]').waitFor();

  const rail = page.locator('nav').first();
  await rail.getByRole('button', { name: 'External ACP', exact: true }).click();
  await page.locator('[data-acp-workspace-open="ws-1"]').click();
  const panel = page.locator('[data-testid="acp-workspace-panel"][data-workspace-kind="managed"]');
  await panel.waitFor();
  const filesTree = panel.locator('[data-testid="acp-workspace-files"]').getByTestId('file-manager');
  await filesTree.locator('[data-file-row="report.pdf"]').waitFor();
  const workspaceTabName = await page.locator('[data-editor-tabs-scroll]').getByRole('tab', { selected: true }).getAttribute('aria-label');
  const workspaceTab = page.locator('[data-editor-tabs-scroll]').getByRole('tab', { name: workspaceTabName, exact: true });

  // A writer can leave a partial ZIP on disk and send no further notification.
  await filesTree.locator('[data-file-row="paper.docx"]').click();
  const wordView = page.getByRole('region', { name: 'paper.docx', exact: true });
  await wordView.getByText('WORD_V1').waitFor();
  wordBytes = makeWord('WORD_V2').subarray(0, -22);
  wordReads = 0;
  const partial = page.waitForResponse(response => response.url().includes('/file?path=paper.docx'));
  await page.evaluate(() => {
    for (let i = 0; i < 4; i++) window.emitWorkspaceFileChanges(['paper.docx']);
  });
  await partial;
  wordBytes = makeWord('WORD_V2');
  await wordView.getByText('WORD_V2').waitFor();
  assert.equal(wordReads, 2);
  assert.equal(await wordView.getByRole('alert').count(), 0);

  wordBytes = Buffer.alloc(0);
  await page.evaluate(() => window.emitWorkspaceFileChanges(['paper.docx']));
  await wordView.getByRole('alert').filter({ hasText: 'last loaded version' }).waitFor();
  assert.ok(await wordView.getByText('WORD_V2').isVisible());
  wordBytes = makeWord('WORD_V3');
  await wordView.getByRole('alert').getByRole('button').click();
  await wordView.getByText('WORD_V3').waitFor();
  assert.equal(await wordView.getByRole('alert').count(), 0);
  await workspaceTab.click();

  // 1. PDF viewer: scroll, zoom, active sidebar pane survive live reload and transient corrupt PDF recovery.
  await filesTree.locator('[data-file-row="report.pdf"]').click();
  const pdfRegion = page.getByRole('region', { name: 'report.pdf', exact: true });
  await pdfRegion.locator('.reader-page-wrapper[data-page="1"] canvas.reader-page-canvas').waitFor();
  await pdfRegion.locator('[data-output="page-count"]').filter({ hasText: '/ 5' }).waitFor();
  await pdfRegion.locator('[data-action="zoom-in"]').click();
  await pdfRegion.locator('[data-action="zoom-in"]').click();
  const pdfZoomBefore = await pdfRegion.locator('[data-output="zoom"]').textContent();
  await pdfRegion.locator('.reader-rail-button[data-pane="outline"]').click();
  const pdfPageArea = pdfRegion.locator('.reader-page-area');
  const pdfTarget = await pdfPageArea.evaluate((el) => {
    const page3 = el.querySelector('.reader-page-wrapper[data-page="3"]');
    const top = Math.min(page3.offsetTop + 120, Math.max(0, el.scrollHeight - el.clientHeight));
    const left = Math.min(140, Math.max(0, el.scrollWidth - el.clientWidth));
    el.scrollTop = top;
    el.scrollLeft = left;
    el.dispatchEvent(new Event('scroll'));
    return { top: el.scrollTop, left: el.scrollLeft };
  });
  assert.ok(pdfTarget.top > 500, `expected scrolled PDF top, got ${pdfTarget.top}`);
  assert.ok(pdfTarget.left > 0, `expected scrolled PDF left, got ${pdfTarget.left}`);
  await pdfRegion.locator('.reader-page-wrapper[data-page="3"] .reader-text-layer').getByText('PDF_V1_PAGE_3').waitFor();

  pdfBytes = multiPagePdf(['PDF_V2_PAGE_1', 'PDF_V2_PAGE_2', 'PDF_V2_PAGE_3', 'PDF_V2_PAGE_4', 'PDF_V2_PAGE_5']);
  await page.evaluate(() => window.emitWorkspaceFileChanges(['report.pdf']));
  await pdfRegion.locator('.reader-page-wrapper[data-page="3"] .reader-text-layer').getByText('PDF_V2_PAGE_3').waitFor();
  const pdfAfterReload = await pdfPageArea.evaluate((el) => ({ top: el.scrollTop, left: el.scrollLeft }));
  assert.ok(Math.abs(pdfAfterReload.top - pdfTarget.top) <= 2, `PDF scrollTop restored: ${pdfAfterReload.top} vs ${pdfTarget.top}`);
  assert.ok(Math.abs(pdfAfterReload.left - pdfTarget.left) <= 2, `PDF scrollLeft restored: ${pdfAfterReload.left} vs ${pdfTarget.left}`);
  assert.equal(await pdfRegion.locator('[data-output="zoom"]').textContent(), pdfZoomBefore, 'PDF zoom preserved');
  assert.equal(await pdfRegion.locator('.reader-rail-button[data-pane="outline"]').evaluate((el) => el.classList.contains('active')), true, 'PDF sidebar pane preserved');

  // Corrupt PDF mid-write, then recover to v3: viewport still restores.
  pdfBytes = Buffer.from('corrupt-pdf-mid-write');
  await page.evaluate(() => window.emitWorkspaceFileChanges(['report.pdf']));
  await page.getByTestId('acp-workspace-file').filter({ visible: true }).getByRole('alert').waitFor();
  pdfBytes = multiPagePdf(['PDF_V3_PAGE_1', 'PDF_V3_PAGE_2', 'PDF_V3_PAGE_3', 'PDF_V3_PAGE_4', 'PDF_V3_PAGE_5']);
  await page.evaluate(() => window.emitWorkspaceFileChanges(['report.pdf']));
  await pdfRegion.locator('.reader-page-wrapper[data-page="3"] .reader-text-layer').getByText('PDF_V3_PAGE_3').waitFor();
  const pdfAfterRecovery = await pdfPageArea.evaluate((el) => ({ top: el.scrollTop, left: el.scrollLeft }));
  assert.ok(Math.abs(pdfAfterRecovery.top - pdfTarget.top) <= 2, `PDF scrollTop after recovery: ${pdfAfterRecovery.top} vs ${pdfTarget.top}`);
  assert.ok(Math.abs(pdfAfterRecovery.left - pdfTarget.left) <= 2, `PDF scrollLeft after recovery: ${pdfAfterRecovery.left} vs ${pdfTarget.left}`);
  assert.equal(await pdfRegion.locator('[data-output="zoom"]').textContent(), pdfZoomBefore, 'PDF zoom after recovery');
  assert.equal(await pdfRegion.locator('.reader-rail-button[data-pane="outline"]').evaluate((el) => el.classList.contains('active')), true, 'PDF sidebar pane after recovery');

  // 2. CSV viewer: scrollTop & scrollLeft survive live reload and transient empty-file recovery.
  await workspaceTab.click();
  await filesTree.locator('[data-file-row="results.csv"]').click();
  const csvView = page.getByTestId('acp-workspace-file').filter({ visible: true });
  const csvScroll = csvView.getByTestId('csv-scroll');
  await csvScroll.waitFor();
  await csvView.getByText('CSV_V1_R1_C1_value', { exact: true }).waitFor();
  const csvTarget = await csvScroll.evaluate((el) => {
    el.scrollTop = 900;
    el.scrollLeft = 420;
    el.dispatchEvent(new Event('scroll'));
    return { top: el.scrollTop, left: el.scrollLeft };
  });
  assert.ok(csvTarget.top >= 800 && csvTarget.left >= 350, `CSV scrolled: ${JSON.stringify(csvTarget)}`);
  await csvView.locator('[data-index="40"]').waitFor();

  csvText = makeCsv('CSV_V2');
  await page.evaluate(() => window.emitWorkspaceFileChanges(['results.csv']));
  await csvView.getByText(/CSV_V2_R\d+_C\d+_value/).first().waitFor();
  const csvAfterReload = await csvScroll.evaluate((el) => ({ top: el.scrollTop, left: el.scrollLeft }));
  assert.ok(Math.abs(csvAfterReload.top - csvTarget.top) <= 2, `CSV scrollTop restored: ${csvAfterReload.top} vs ${csvTarget.top}`);
  assert.ok(Math.abs(csvAfterReload.left - csvTarget.left) <= 2, `CSV scrollLeft restored: ${csvAfterReload.left} vs ${csvTarget.left}`);

  // Transient truncation to empty file, then rewritten as v3: scroll still restores.
  csvText = '';
  await page.evaluate(() => window.emitWorkspaceFileChanges(['results.csv']));
  await csvView.getByRole('status').waitFor();
  csvText = makeCsv('CSV_V3');
  await page.evaluate(() => window.emitWorkspaceFileChanges(['results.csv']));
  await csvView.getByText(/CSV_V3_R\d+_C\d+_value/).first().waitFor();
  const csvAfterRecovery = await csvScroll.evaluate((el) => ({ top: el.scrollTop, left: el.scrollLeft }));
  assert.ok(Math.abs(csvAfterRecovery.top - csvTarget.top) <= 2, `CSV scrollTop after recovery: ${csvAfterRecovery.top} vs ${csvTarget.top}`);
  assert.ok(Math.abs(csvAfterRecovery.left - csvTarget.left) <= 2, `CSV scrollLeft after recovery: ${csvAfterRecovery.left} vs ${csvTarget.left}`);

  // 3. XLSX spreadsheet viewer: active sheet tab and scroll position survive live reload.
  await workspaceTab.click();
  await filesTree.locator('[data-file-row="workbook.xlsx"]').click();
  const xlsxView = page.getByTestId('acp-workspace-file').filter({ visible: true });
  const measurementsTab = xlsxView.getByRole('tab', { name: 'Measurements', exact: true });
  await measurementsTab.click();
  await xlsxView.getByText('XLSX_V1_S2_R1_C1', { exact: true }).waitFor();
  const xlsxScroll = xlsxView.getByTestId('csv-scroll');
  const xlsxTarget = await xlsxScroll.evaluate((el) => {
    el.scrollTop = 760;
    el.scrollLeft = 360;
    el.dispatchEvent(new Event('scroll'));
    return { top: el.scrollTop, left: el.scrollLeft };
  });
  assert.ok(xlsxTarget.top >= 700 && xlsxTarget.left >= 300, `XLSX scrolled: ${JSON.stringify(xlsxTarget)}`);

  xlsxBytes = makeWorkbook('XLSX_V2');
  await page.evaluate(() => window.emitWorkspaceFileChanges(['workbook.xlsx']));
  await xlsxView.getByText(/XLSX_V2_S2_R\d+_C\d+/).first().waitFor();
  assert.equal(await measurementsTab.getAttribute('aria-selected'), 'true', 'XLSX active sheet preserved');
  const xlsxAfterReload = await xlsxScroll.evaluate((el) => ({ top: el.scrollTop, left: el.scrollLeft }));
  assert.ok(Math.abs(xlsxAfterReload.top - xlsxTarget.top) <= 2, `XLSX scrollTop restored: ${xlsxAfterReload.top} vs ${xlsxTarget.top}`);
  assert.ok(Math.abs(xlsxAfterReload.left - xlsxTarget.left) <= 2, `XLSX scrollLeft restored: ${xlsxAfterReload.left} vs ${xlsxTarget.left}`);

  // Editing starts on the current worksheet. External changes must preserve the draft.
  await xlsxView.getByRole('button', { name: 'Edit spreadsheet' }).click();
  await xlsxView.getByText('XLSX_V2_S2_R1_C1', { exact: true }).click();
  const cellEditor = xlsxView.getByRole('textbox', { name: 'Cell content' });
  assert.equal(await cellEditor.inputValue(), 'XLSX_V2_S2_R1_C1');
  await cellEditor.fill('Saved cell');
  await cellEditor.press('Enter');
  await xlsxView.getByRole('button', { name: 'Save', exact: true }).click();
  const preview = xlsxView.getByRole('button', { name: 'Back to preview' });
  assert.equal(await xlsxView.locator('header.tab-header').count(), 0);
  await xlsxView.getByTestId('office-viewer').getByRole('button', { name: 'Back to preview' }).waitFor();
  await preview.click();
  assert.equal(XLSX.read(xlsxBytes).Sheets.Measurements.A2.v, 'Saved cell');
  await measurementsTab.waitFor();
  assert.equal(await measurementsTab.getAttribute('aria-selected'), 'true');
  await xlsxView.getByRole('button', { name: 'Edit spreadsheet' }).click();
  await xlsxView.getByText('Saved cell', { exact: true }).click();
  await cellEditor.fill('My draft');
  xlsxBytes = makeWorkbook('XLSX_V3');
  await page.evaluate(() => window.emitWorkspaceFileChanges(['workbook.xlsx']));
  await cellEditor.press('Enter');
  await xlsxView.getByRole('button', { name: 'Save', exact: true }).click();
  await xlsxView.getByRole('alert').waitFor();
  await xlsxView.getByText('My draft', { exact: true }).waitFor();
  assert.equal(XLSX.read(xlsxBytes).Sheets.Measurements.A2.v, 'XLSX_V3_S2_R1_C1');

  // 4. Image viewer: zoom and scroll position survive live reload and transient decode error recovery.
  await workspaceTab.click();
  await filesTree.locator('[data-file-row="plot.png"]').click();
  const imageView = page.getByTestId('acp-workspace-image');
  await imageView.getByTestId('image-markup-canvas').waitFor();
  await imageView.getByRole('button', { name: '100%', exact: true }).click();
  await imageView.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await imageView.locator('output').filter({ hasText: /^125%$/ }).waitFor();
  const imageViewport = imageView.getByLabel('Image viewport', { exact: true });
  const imgTarget = await imageViewport.evaluate((el) => {
    el.scrollLeft = 320;
    el.scrollTop = 240;
    el.dispatchEvent(new Event('scroll'));
    return { left: el.scrollLeft, top: el.scrollTop };
  });
  assert.ok(imgTarget.left >= 250 && imgTarget.top >= 200, `Image scrolled: ${JSON.stringify(imgTarget)}`);

  imageColor = '#22aa44';
  await page.evaluate(() => window.emitWorkspaceFileChanges(['plot.png']));
  await page.waitForFunction(() => {
    const img = document.querySelector('[data-testid="acp-workspace-image"] img');
    if (!img || !img.complete || !img.naturalWidth) return false;
    const c = document.createElement('canvas');
    c.width = 4; c.height = 4;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 4, 4);
    const [r, g] = ctx.getImageData(2, 2, 1, 1).data;
    return g > 120 && r < 80;
  });
  const imgAfterReload = await imageViewport.evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop }));
  assert.equal(await imageView.locator('output').textContent(), '125%', 'Image zoom preserved');
  assert.ok(Math.abs(imgAfterReload.left - imgTarget.left) <= 2, `Image scrollLeft restored: ${imgAfterReload.left} vs ${imgTarget.left}`);
  assert.ok(Math.abs(imgAfterReload.top - imgTarget.top) <= 2, `Image scrollTop restored: ${imgAfterReload.top} vs ${imgTarget.top}`);

  // Corrupt image mid-write -> error -> recover with blue image -> zoom & scroll restore.
  imageCorrupt = true;
  await page.evaluate(() => window.emitWorkspaceFileChanges(['plot.png']));
  await imageView.getByRole('alert').waitFor();
  imageCorrupt = false;
  imageColor = '#2244cc';
  await page.evaluate(() => window.emitWorkspaceFileChanges(['plot.png']));
  await page.waitForFunction(() => {
    const img = document.querySelector('[data-testid="acp-workspace-image"] img');
    if (!img || !img.complete || !img.naturalWidth) return false;
    const c = document.createElement('canvas');
    c.width = 4; c.height = 4;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 4, 4);
    const [, g, b] = ctx.getImageData(2, 2, 1, 1).data;
    return b > 150 && g < 100;
  });
  const imgAfterRecovery = await imageViewport.evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop }));
  assert.equal(await imageView.locator('output').textContent(), '125%', 'Image zoom after recovery');
  assert.ok(Math.abs(imgAfterRecovery.left - imgTarget.left) <= 2, `Image scrollLeft after recovery: ${imgAfterRecovery.left} vs ${imgTarget.left}`);
  assert.ok(Math.abs(imgAfterRecovery.top - imgTarget.top) <= 2, `Image scrollTop after recovery: ${imgAfterRecovery.top} vs ${imgTarget.top}`);

  // 5. Monaco text editor: vertical & horizontal scroll survive live reload and transient loadError recovery.
  await workspaceTab.click();
  await filesTree.locator('[data-file-row="notes.txt"]').click();
  const textView = page.getByTestId('acp-workspace-file').filter({ visible: true });
  const monacoHost = textView.getByTestId('monaco-text-editor');
  await monacoHost.locator('.view-line').first().waitFor();
  const readMonacoViewport = () => monacoHost.evaluate((root) => {
    const lineNums = Array.from(root.querySelectorAll('.line-numbers')).map((n) => Number(n.textContent)).filter((n) => Number.isFinite(n));
    const hSlider = root.querySelector('.monaco-scrollable-element.editor-scrollable > .scrollbar.horizontal > .slider');
    const vSlider = root.querySelector('.monaco-scrollable-element.editor-scrollable > .scrollbar.vertical > .slider');
    return {
      minLine: lineNums.length ? Math.min(...lineNums) : 1,
      hLeft: parseFloat(hSlider?.style.left || '0'),
      vTop: parseFloat(vSlider?.style.top || '0'),
    };
  });
  const box = await monacoHost.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  let textTarget = await readMonacoViewport();
  for (let i = 0; i < 12 && (textTarget.minLine <= 20 || textTarget.hLeft <= 10); i++) {
    if (textTarget.minLine <= 20) await page.mouse.wheel(0, 500);
    if (textTarget.hLeft <= 10) await page.mouse.wheel(300, 0);
    await page.waitForTimeout(50);
    textTarget = await readMonacoViewport();
  }
  assert.ok(textTarget.minLine > 20, `Monaco scrolled down to line ${textTarget.minLine}`);
  assert.ok(textTarget.hLeft > 10, `Monaco scrolled right: ${textTarget.hLeft}`);

  const waitForMonacoViewport = async (expected, label) => {
    let latest = await readMonacoViewport();
    for (let i = 0; i < 40; i++) {
      if (Math.abs(latest.minLine - expected.minLine) <= 2 && Math.abs(latest.hLeft - expected.hLeft) <= 2) {
        return latest;
      }
      await page.waitForTimeout(50);
      latest = await readMonacoViewport();
    }
    assert.ok(Math.abs(latest.minLine - expected.minLine) <= 2, `${label} line restored: ${latest.minLine} vs ${expected.minLine}`);
    assert.ok(Math.abs(latest.hLeft - expected.hLeft) <= 2, `${label} horizontal scroll restored: ${latest.hLeft} vs ${expected.hLeft}`);
    return latest;
  };

  textContent = makeText('TXT_V2');
  await page.evaluate(() => window.emitWorkspaceFileChanges(['notes.txt']));
  await monacoHost.locator('.view-line').filter({ hasText: 'TXT_V2' }).first().waitFor();
  await waitForMonacoViewport(textTarget, 'Monaco');

  // Transient HTTP 500 unmounts Monaco, then next sync remounts and restores view state.
  textFailOnce = true;
  await page.evaluate(() => window.emitWorkspaceFileChanges(['notes.txt']));
  await textView.getByRole('alert').waitFor();
  textContent = makeText('TXT_V3');
  await page.evaluate(() => window.emitWorkspaceFileChanges(['notes.txt']));
  await monacoHost.locator('.view-line').filter({ hasText: 'TXT_V3' }).first().waitFor();
  await waitForMonacoViewport(textTarget, 'Monaco after recovery');

  // 6. Background tab live reload: update PDF, CSV, and text while occluded in background tabs,
  //    then switch back and confirm both new content and preserved viewport positions.
  await workspaceTab.click();
  pdfBytes = multiPagePdf(['PDF_V4_PAGE_1', 'PDF_V4_PAGE_2', 'PDF_V4_PAGE_3', 'PDF_V4_PAGE_4', 'PDF_V4_PAGE_5']);
  csvText = makeCsv('CSV_V4');
  textContent = makeText('TXT_V4');
  await page.evaluate(() => window.emitWorkspaceFileChanges(['report.pdf', 'results.csv', 'notes.txt']));
  await page.locator('[data-editor-tabs-scroll]').getByRole('tab', { name: 'report.pdf', exact: true }).click();
  await pdfRegion.locator('.reader-page-wrapper[data-page="3"] .reader-text-layer').getByText('PDF_V4_PAGE_3').waitFor();
  const pdfBgReload = await pdfPageArea.evaluate((el) => ({ top: el.scrollTop, left: el.scrollLeft }));
  assert.ok(Math.abs(pdfBgReload.top - pdfTarget.top) <= 2, `Background PDF scrollTop restored: ${pdfBgReload.top} vs ${pdfTarget.top}`);
  assert.ok(Math.abs(pdfBgReload.left - pdfTarget.left) <= 2, `Background PDF scrollLeft restored: ${pdfBgReload.left} vs ${pdfTarget.left}`);

  await page.locator('[data-editor-tabs-scroll]').getByRole('tab', { name: 'results.csv', exact: true }).click();
  await csvView.getByText(/CSV_V4_R\d+_C\d+_value/).first().waitFor();
  const csvBgReload = await csvScroll.evaluate((el) => ({ top: el.scrollTop, left: el.scrollLeft }));
  assert.ok(Math.abs(csvBgReload.top - csvTarget.top) <= 2, `Background CSV scrollTop restored: ${csvBgReload.top} vs ${csvTarget.top}`);
  assert.ok(Math.abs(csvBgReload.left - csvTarget.left) <= 2, `Background CSV scrollLeft restored: ${csvBgReload.left} vs ${csvTarget.left}`);

  await page.locator('[data-editor-tabs-scroll]').getByRole('tab', { name: 'notes.txt', exact: true }).click();
  await monacoHost.locator('.view-line').filter({ hasText: 'TXT_V4' }).first().waitFor();
  await waitForMonacoViewport(textTarget, 'Background Monaco');

  // 7. Composer input continuity: live reload, transient parse errors, background reloads,
  //    and initial-error recovery in open PDF / Monaco viewers must never clear the composer's
  //    DOM selection or steal focus away while the user is typing.
  await workspaceTab.click();
  await page.locator('[data-acp-sidebar-tab="list"]').click();
  await page.getByText('Draft Session', { exact: true }).first().click();
  const sessionRoot = page.locator('[data-acp-session="sess-1"]');
  const composerInput = sessionRoot.locator('[data-composer-input]');
  await composerInput.waitFor();

  // Global files open beside the active session.
  const globalSidebar = page.locator('[data-project-sidebar]');
  await globalSidebar.getByRole('tab', { name: 'Workspace files' }).click();
  const openGlobalFile = async (name) => {
    await globalSidebar.locator(`[data-file-row="${name}"]`).click();
  };
  await openGlobalFile('report.pdf');
  await pdfRegion.locator('.reader-page-wrapper[data-page="1"] canvas.reader-page-canvas').waitFor();

  const assertComposerOwnsFocusAndSelection = async (stage) => {
    const state = await composerInput.evaluate((el) => {
      const sel = window.getSelection();
      const active = document.activeElement;
      return {
        focused: Boolean(active && (active === el || el.contains(active))),
        rangeCount: sel?.rangeCount ?? 0,
        selectionInComposer: Boolean(
          sel &&
          sel.rangeCount > 0 &&
          sel.anchorNode &&
          el.contains(sel.anchorNode) &&
          sel.focusNode &&
          el.contains(sel.focusNode),
        ),
        value: el.dataset.composerValue ?? el.textContent ?? '',
      };
    });
    assert.equal(state.focused, true, `${stage}: composer must keep DOM focus`);
    assert.equal(state.rangeCount, 1, `${stage}: composer must keep active selection range`);
    assert.equal(state.selectionInComposer, true, `${stage}: window selection must stay inside composer`);
    return state.value;
  };

  await composerInput.click();
  await page.keyboard.type('Hello ');
  assert.equal(await assertComposerOwnsFocusAndSelection('initial typing'), 'Hello ');

  // 7a. Split-pane live PDF reload must not clear composer selection or focus.
  pdfBytes = multiPagePdf(['PDF_V5_PAGE_1', 'PDF_V5_PAGE_2', 'PDF_V5_PAGE_3', 'PDF_V5_PAGE_4', 'PDF_V5_PAGE_5']);
  await page.evaluate(() => window.emitWorkspaceFileChanges(['report.pdf']));
  await pdfRegion.locator('.reader-text-layer').getByText(/PDF_V5_PAGE_\d+/).first().waitFor();
  assert.equal(await assertComposerOwnsFocusAndSelection('split PDF live reload'), 'Hello ');
  await page.keyboard.type('world ');
  assert.equal(await assertComposerOwnsFocusAndSelection('typing after split PDF reload'), 'Hello world ');

  // 7b. Transient corrupt PDF mid-write (`closeSilently` -> `dispose()`) + recovery must not steal focus.
  pdfBytes = Buffer.from('corrupt-mid-write-while-typing');
  await page.evaluate(() => window.emitWorkspaceFileChanges(['report.pdf']));
  await pdfRegion.getByRole('alert').waitFor();
  assert.equal(await assertComposerOwnsFocusAndSelection('corrupt PDF mid-write'), 'Hello world ');
  pdfBytes = multiPagePdf(['PDF_V6_PAGE_1', 'PDF_V6_PAGE_2', 'PDF_V6_PAGE_3', 'PDF_V6_PAGE_4', 'PDF_V6_PAGE_5']);
  await page.evaluate(() => window.emitWorkspaceFileChanges(['report.pdf']));
  await pdfRegion.locator('.reader-text-layer').getByText(/PDF_V6_PAGE_\d+/).first().waitFor();
  assert.equal(await assertComposerOwnsFocusAndSelection('recovered PDF reload'), 'Hello world ');
  await page.keyboard.type('again ');
  assert.equal(await assertComposerOwnsFocusAndSelection('typing after PDF recovery'), 'Hello world again ');

  // 7c. Occluded background PDF tab live reload must not interrupt composer either.
  await openGlobalFile('notes.txt');
  await monacoHost.locator('.view-line').first().waitFor();
  await composerInput.click();
  await page.keyboard.press('End');
  pdfBytes = multiPagePdf(['PDF_V7_PAGE_1', 'PDF_V7_PAGE_2', 'PDF_V7_PAGE_3', 'PDF_V7_PAGE_4', 'PDF_V7_PAGE_5']);
  await page.evaluate(() => window.emitWorkspaceFileChanges(['report.pdf']));
  await page.waitForTimeout(300);
  assert.equal(await assertComposerOwnsFocusAndSelection('background PDF reload'), 'Hello world again ');
  await page.keyboard.type('bg ');
  assert.equal(await assertComposerOwnsFocusAndSelection('typing after background PDF reload'), 'Hello world again bg ');

  // 7d. Initial-error PDF (`late.pdf`) recovering via auto-refresh must not auto-focus away from composer.
  await openGlobalFile('late.pdf');
  const latePdfRegion = page.getByRole('region', { name: 'late.pdf', exact: true });
  await latePdfRegion.getByRole('alert').waitFor();
  await composerInput.click();
  await page.keyboard.press('End');
  assert.equal(await assertComposerOwnsFocusAndSelection('before initial-error PDF recovery'), 'Hello world again bg ');
  latePdfBytes = multiPagePdf(['LATE_PDF_READY']);
  await page.evaluate(() => window.emitWorkspaceFileChanges(['late.pdf']));
  await latePdfRegion.locator('.reader-text-layer').getByText('LATE_PDF_READY').first().waitFor();
  assert.equal(await assertComposerOwnsFocusAndSelection('after initial-error PDF recovery'), 'Hello world again bg ');
  await page.keyboard.type('pdf ');
  assert.equal(await assertComposerOwnsFocusAndSelection('typing after initial-error PDF recovery'), 'Hello world again bg pdf ');

  // 7e. Initial-error Monaco (`late.txt`) recovering via auto-refresh must not auto-focus away from composer.
  await openGlobalFile('late.txt');
  const lateTextRegion = page.getByRole('region', { name: 'late.txt', exact: true });
  await lateTextRegion.getByRole('alert').waitFor();
  await composerInput.click();
  await page.keyboard.press('End');
  assert.equal(await assertComposerOwnsFocusAndSelection('before initial-error Monaco recovery'), 'Hello world again bg pdf ');
  lateTextReady = true;
  await page.evaluate(() => window.emitWorkspaceFileChanges(['late.txt']));
  await lateTextRegion.getByTestId('monaco-text-editor').locator('.view-line').filter({ hasText: 'LATE_TEXT_RECOVERED' }).first().waitFor();
  assert.equal(await assertComposerOwnsFocusAndSelection('after initial-error Monaco recovery'), 'Hello world again bg pdf ');
  await page.keyboard.type('done');
  assert.equal(await assertComposerOwnsFocusAndSelection('final typing'), 'Hello world again bg pdf done');

  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: acp-file-reload-viewport.mjs');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}

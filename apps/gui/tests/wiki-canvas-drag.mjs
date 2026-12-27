// Run with: node tests/wiki-canvas-drag.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const origin = 'http://127.0.0.1:1467';
const server = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '1467', '--strictPort', '--bypass-lock'],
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(60000);
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error('PAGE ERROR', e.stack);
  });

  await page.addInitScript(() => {
    localStorage.setItem('autonomics.lang', 'zh');
  });

  const now = Math.floor(Date.now() / 1000);
  const entry = {
    id: '22222222-2222-4222-8222-222222222222',
    title: '画布拖动测试',
    alias: [],
    tags: [],
    content: '初始段落',
    ctime: now,
    mtime: 1,
    cells: ['above', 'middle', 'below'].map((id, position) => ({
      id, position, kind: 'md', body: id, stored: false, layout: { width: 420 },
    })),
    edges: [],
  };
  await page.route(`${origin}/api/session`, (r) => r.fulfill({ json: {} }));
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const method = req.method();
    const body = req.postData() ? JSON.parse(req.postData()) : undefined;

    if (path === '/state') {
      return route.fulfill({
        json: {
          last_seq: 0,
          agents: [],
          contexts: {},
          display_settings: {
            collapse_thinking: false,
            collapse_tool_calls: false,
            collapse_tool_results: false,
          },
        },
      });
    }
    if (path === '/status' || path === '/gateway/status') return route.fulfill({ json: { status: 'ok', running: true, version: 'test', uptime_secs: 1 } });
    if (path === '/agents' || path === '/storage/agents') return route.fulfill({ json: [] });
    if (path === '/settings') return route.fulfill({ json: {} });
    if (path === '/embedding-config') return route.fulfill({ json: { enabled: false, base_url: '', model: '', batch_size: 32, timeout_secs: 30 } });
    if (path === '/auth/chatgpt/status' || path === '/auth/gemini/status') return route.fulfill({ json: { logged_in: false } });
    if (path.startsWith('/bib/')) return route.fulfill({ json: { collections: [], articles: [], sources: [], rules: [], items: [], total: 0 } });
    if (path === '/acp/presets' || path === '/acp/harnesses' || path === '/acp/sessions') return route.fulfill({ json: [] });
    if (path === '/wiki/entries' && method === 'GET') {
      return route.fulfill({
        json: { entries: [{ id: entry.id, title: entry.title, alias: [], tags: [], ctime: entry.ctime, mtime: entry.mtime }], total: 1 },
      });
    }
    if (path === '/wiki/graph') return route.fulfill({ json: { nodes: [], edges: [] } });
    if (path === `/wiki/entries/${entry.id}` && method === 'GET') return route.fulfill({ json: entry });
    if (path === `/wiki/entries/${entry.id}/cells`) {
      return route.fulfill({ json: { id: entry.id, mtime: entry.mtime, cells: entry.cells, edges: entry.edges } });
    }
    if (path === `/wiki/entries/${entry.id}/canvas` && method === 'PATCH') {
      for (const { id, ...layout } of body.cell_layouts) {
        Object.assign(entry.cells.find(cell => cell.id === id).layout, layout);
      }
      entry.mtime++;
      return route.fulfill({ json: { id: entry.id, mtime: entry.mtime, edges: entry.edges } });
    }
    if (path === `/wiki/entries/${entry.id}/links`) return route.fulfill({ json: { in_links: [], out_links: [] } });
    if (path === `/wiki/entries/${entry.id}/mentions`) return route.fulfill({ json: { mentions: [] } });
    if (path === `/wiki/entries/${entry.id}/attachments`) return route.fulfill({ json: { attachments: [] } });
    if (path === `/wiki/entries/${entry.id}/versions`) return route.fulfill({ json: { versions: [] } });
    if (path === '/wiki/artifacts') return route.fulfill({ json: { artifacts: [] } });
    if (path === '/wiki/recycle') return route.fulfill({ json: { items: [] } });

    return route.fulfill({ status: 404, json: { error: 'Not mocked: ' + path } });
  });
  await page.route('**/api/v1/events', () => new Promise(() => {}));

  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.locator('main[data-workbench]').waitFor();

  await page.getByRole('navigation').getByRole('button', { name: '知识库', exact: true }).click();
  await page.getByRole('button', { name: /画布拖动测试/ }).first().click();
  await page.getByRole('heading', { name: '画布拖动测试' }).first().waitFor();
  const middle = page.locator('.wiki-canvas-node[data-cell-id="middle"]');
  await middle.hover();
  const positions = () => page.locator('.wiki-canvas-node').evaluateAll(nodes =>
    Object.fromEntries(nodes.map(node => [node.dataset.cellId, node.style.transform])));
  const before = await positions();
  const box = await middle.boundingBox();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 100, box.y + box.height / 2 + 40, { steps: 6 });
  await page.locator('.wiki-canvas-node.is-dragging').waitFor();
  const during = await positions();
  assert.notEqual(during.middle, before.middle);
  assert.equal(during.above, before.above);
  assert.equal(during.below, before.below);
  const saved = page.waitForResponse(response => response.url().endsWith('/canvas'));
  await page.mouse.up();
  await saved;
  assert.deepEqual(await positions(), during);
  for (const { id, layout } of entry.cells) {
    assert.equal(`translate(${layout.x}px, ${layout.y}px)`, during[id]);
  }
  await page.reload({ waitUntil: 'domcontentloaded' });
  await middle.waitFor();
  assert.deepEqual(await positions(), during);
  // A positioned card can also anchor other cards that still lack coordinates.
  for (const cell of entry.cells) {
    if (cell.id !== 'middle') cell.layout = { width: 420 };
  }
  entry.mtime++;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await middle.click();
  const mixed = await positions();
  const nudged = page.waitForResponse(response => response.url().endsWith('/canvas'));
  await page.keyboard.press('ArrowRight');
  await nudged;
  const after = await positions();
  assert.notEqual(after.middle, mixed.middle);
  assert.equal(after.above, mixed.above);
  assert.equal(after.below, mixed.below);
  assert.deepEqual(errors, []);
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}

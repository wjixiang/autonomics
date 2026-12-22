// Run with: node tests/wiki-canvas-group-label.mjs
// Verifies that wiki canvas group labels adapt to zoom scale so they remain
// legible across zoom-in, default, and deep zoom-out levels.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const origin = 'http://127.0.0.1:1443';
const screenshotDir = process.env.GROUP_LABEL_SCREENSHOT_DIR || '';

const ENTRY = {
  id: 'entry-group-zoom-1',
  title: 'Canvas Group Label Zoom Adaptation',
  alias: [],
  tags: ['test'],
  ctime: 1760000000,
  mtime: 1760000200,
  content: '',
};

const server = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '1443', '--strictPort', '--bypass-lock'],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
let output = '';
server.stdout.on('data', (chunk) => { output += chunk; });
server.stderr.on('data', (chunk) => { output += chunk; });

let browser;
try {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (server.exitCode !== null || Date.now() > deadline) throw new Error(`Vite failed: ${output}`);
    if (output.includes(origin)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const executablePath =
    process.env.PDF_TEST_CHROMIUM || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  const context = await browser.newContext({
    locale: 'zh-CN',
    colorScheme: 'dark',
    viewport: { width: 1280, height: 820 },
  });
  await context.addInitScript(() => {
    localStorage.setItem('autonomics.theme', 'dark');
    localStorage.setItem('autonomics.language', 'zh');
  });

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const doc = {
    mtime: ENTRY.mtime,
    cells: [
      {
        id: 'group-case1',
        position: 0,
        kind: 'group',
        body: { label: '长标题分组测试 - 多组学引导的小口径人工血管协同设计' },
        stored: false,
        layout: { x: -940, y: -260, width: 860, height: 520, color: '4', z_index: 0, collapsed: false },
      },
      {
        id: 'cell-case1-md',
        position: 1,
        kind: 'md',
        body: '## Case 1 - 基线研究\n\n多模态组学分析与验证记录。',
        stored: false,
        layout: { x: -900, y: -210, width: 780, height: null, color: '', z_index: 1, collapsed: false },
      },
      {
        id: 'group-case3',
        position: 2,
        kind: 'group',
        body: { label: 'case3' },
        stored: false,
        layout: { x: 40, y: -260, width: 860, height: 520, color: '5', z_index: 0, collapsed: false },
      },
      {
        id: 'cell-case3-md',
        position: 3,
        kind: 'md',
        body: '## Case 3 - 完整研究记录\n\n- 协议编号：AUTONOMICS-P3-CASE3-V1\n- 目标器件：4.0 mm 内径双层小口径人工血管',
        stored: false,
        layout: { x: 80, y: -210, width: 780, height: null, color: '', z_index: 2, collapsed: false },
      },
      {
        id: 'group-long',
        position: 4,
        kind: 'group',
        body: { label: 'case4' },
        stored: false,
        layout: { x: 980, y: -260, width: 860, height: 520, color: '', z_index: 0, collapsed: false },
      },
      {
        id: 'cell-long-md',
        position: 5,
        kind: 'md',
        body: '## 补充实验\n\n用于验证长分组标题在缩小状态下的可读性与截断。',
        stored: false,
        layout: { x: 1020, y: -210, width: 780, height: null, color: '', z_index: 3, collapsed: false },
      },
    ],
    edges: [],
  };

  await context.route('**/api/session', (route) =>
    route.fulfill({ status: 200, json: { authenticated: true, expires_in_secs: 43200 } }),
  );
  await context.route('**/api/v1/events', () => new Promise(() => {}));
  await context.route('**/api/v1/state', (route) =>
    route.fulfill({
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
    }),
  );
  await context.route('**/api/v1/storage/agents**', (route) => route.fulfill({ json: [] }));
  await context.route('**/api/v1/bib/**', (route) =>
    route.fulfill({ json: { collections: [], articles: [], total: 0 } }),
  );
  await context.route('**/api/v1/wiki/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/v1/wiki/entries' && request.method() === 'GET') {
      await route.fulfill({ json: { entries: [ENTRY] } });
      return;
    }
    if (path === `/api/v1/wiki/entries/${ENTRY.id}` && request.method() === 'GET') {
      await route.fulfill({ json: ENTRY });
      return;
    }
    if (path === `/api/v1/wiki/entries/${ENTRY.id}/cells`) {
      await route.fulfill({ json: { id: ENTRY.id, mtime: doc.mtime, cells: doc.cells, edges: doc.edges } });
      return;
    }
    if (path === `/api/v1/wiki/entries/${ENTRY.id}/canvas`) {
      await route.fulfill({ json: { id: ENTRY.id, mtime: doc.mtime, edges: doc.edges } });
      return;
    }
    if (path.endsWith('/links')) {
      await route.fulfill({ json: { entry: { id: ENTRY.id, title: ENTRY.title }, out_links: [], in_links: [] } });
      return;
    }
    if (path.endsWith('/mentions')) {
      await route.fulfill({ json: { count: 0, unlinked_mentions: [] } });
      return;
    }
    if (path.endsWith('/attachments')) {
      await route.fulfill({ json: { attachments: [] } });
      return;
    }
    if (path === '/api/v1/wiki/artifacts') {
      await route.fulfill({ json: { artifacts: [] } });
      return;
    }
    await route.fulfill({ json: {} });
  });

  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

  const openAtViewport = async (vp) => {
    await page.addInitScript(({ id, state }) => {
      localStorage.setItem(`autonomics:wiki-canvas-vp:${id}`, JSON.stringify(state));
    }, { id: ENTRY.id, state: vp });
    await page.goto(origin);
    await page.evaluate(({ id, state }) => {
      localStorage.setItem(`autonomics:wiki-canvas-vp:${id}`, JSON.stringify(state));
    }, { id: ENTRY.id, state: vp });
    await page.getByRole('button', { name: /知识库|Wiki/i }).first().click();
    await page.getByText(ENTRY.title, { exact: true }).first().click();
    await page.locator('.wiki-canvas-node[data-cell-id="group-case3"] .wiki-canvas-group-label').waitFor({ state: 'visible' });
    await page.waitForTimeout(350);
  };

  const measureGroupLabel = (cellId) =>
    page.evaluate((id) => {
      const wrapper = document.querySelector('.wiki-canvas-wrapper');
      const node = document.querySelector(`.wiki-canvas-node[data-cell-id="${id}"]`);
      const label = node?.querySelector('.wiki-canvas-group-label');
      const container = node?.querySelector('.wiki-canvas-node-container');
      if (!wrapper || !node || !label || !container) return null;
      const lr = label.getBoundingClientRect();
      const cr = container.getBoundingClientRect();
      return {
        labelWidth: lr.width,
        labelHeight: lr.height,
        labelBottom: lr.bottom,
        containerTop: cr.top,
        containerWidth: cr.width,
        gapAboveContainer: cr.top - lr.bottom,
        scaleVar: Number.parseFloat(getComputedStyle(wrapper).getPropertyValue('--wiki-group-label-scale')),
        zoomedOut: wrapper.classList.contains('mod-zoomed-out'),
      };
    }, cellId);

  const levels = [
    { name: 'zoom-0', vp: { x: 470, y: 0, zoom: 0 }, minH: 22, maxH: 32 },
    { name: 'zoom-neg1', vp: { x: 470, y: 0, zoom: -1.0 }, minH: 22, maxH: 32 },
    { name: 'zoom-neg2', vp: { x: 470, y: 0, zoom: -2.0 }, minH: 22, maxH: 32 },
    { name: 'zoom-min', vp: { x: 470, y: 0, zoom: -3.5 }, minH: 22, maxH: 32 },
    { name: 'zoom-max', vp: { x: 300, y: -120, zoom: 1.2 }, minH: 28, maxH: 46 },
  ];

  const results = {};
  for (const lvl of levels) {
    await openAtViewport(lvl.vp);
    const m = await measureGroupLabel('group-case3');
    assert.ok(m, `measured label at ${lvl.name}`);
    results[lvl.name] = m;
    assert.ok(
      m.labelHeight >= lvl.minH && m.labelHeight <= lvl.maxH,
      `${lvl.name}: expected label height in [${lvl.minH}, ${lvl.maxH}], got ${m.labelHeight.toFixed(2)}`,
    );
    assert.ok(
      m.gapAboveContainer >= 3 && m.gapAboveContainer <= 14,
      `${lvl.name}: expected clean gap above group box, got ${m.gapAboveContainer.toFixed(2)}`,
    );
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, `${lvl.name}.png`) });
    }
  }

  // Verify adjacent long-titled group does not collide with neighbor label at min zoom
  await openAtViewport({ x: 470, y: 0, zoom: -3.5 });
  const neighborOverlap = await page.evaluate(() => {
    const left = document.querySelector('.wiki-canvas-node[data-cell-id="group-case1"] .wiki-canvas-group-label');
    const right = document.querySelector('.wiki-canvas-node[data-cell-id="group-case3"] .wiki-canvas-group-label');
    if (!left || !right) return null;
    const lr = left.getBoundingClientRect();
    const rr = right.getBoundingClientRect();
    return { leftRight: lr.right, rightLeft: rr.left, overlaps: lr.right > rr.left };
  });
  assert.ok(neighborOverlap, 'measured adjacent group labels at min zoom');
  assert.equal(
    neighborOverlap.overlaps,
    false,
    `adjacent group labels should not overlap at min zoom (leftRight=${neighborOverlap.leftRight.toFixed(1)}, rightLeft=${neighborOverlap.rightLeft.toFixed(1)})`,
  );

  // Verify clicking & double-clicking a group label at deep zoom-out works without clipping the input
  const labelLoc = page.locator('.wiki-canvas-node[data-cell-id="group-case3"] .wiki-canvas-group-label');
  await labelLoc.click();
  await page.waitForTimeout(150);

  // Check floating toolbar doesn't overlap group label when selected
  const overlap = await page.evaluate(() => {
    const label = document.querySelector('.wiki-canvas-node[data-cell-id="group-case3"] .wiki-canvas-group-label');
    const menu = document.querySelector('.wiki-canvas-floating-menu');
    if (!label || !menu) return null;
    const lr = label.getBoundingClientRect();
    const mr = menu.getBoundingClientRect();
    return {
      menuBottom: mr.bottom,
      labelTop: lr.top,
      overlapsVertically: mr.bottom > lr.top && mr.top < lr.bottom,
    };
  });
  assert.ok(overlap, 'floating menu appeared when group selected');
  assert.equal(
    overlap.overlapsVertically,
    false,
    `floating menu should not overlap group label (menuBottom=${overlap.menuBottom.toFixed(1)}, labelTop=${overlap.labelTop.toFixed(1)})`,
  );

  // Double-click to edit at min zoom and confirm input stays unclipped and readable
  await labelLoc.dblclick();
  const inputLoc = page.locator('.wiki-canvas-node[data-cell-id="group-case3"] .wiki-canvas-group-label-input');
  await inputLoc.waitFor({ state: 'visible' });
  const inputRect = await inputLoc.boundingBox();
  assert.ok(inputRect, 'group label input visible at min zoom');
  assert.ok(inputRect.width >= 150, `group label input not clipped at min zoom (got width=${inputRect.width.toFixed(1)})`);
  assert.ok(inputRect.height >= 16, `group label input readable height at min zoom (got height=${inputRect.height.toFixed(1)})`);

  assert.equal(errors.length, 0, `no uncaught page errors: ${errors.join('; ')}`);
  console.log('PASS: Group label adapts cleanly across zoom levels:', JSON.stringify(results, null, 2));
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}

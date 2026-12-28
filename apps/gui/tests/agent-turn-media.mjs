// Run with: npm run test:agent-turn-media
// Covers in-turn image rendering in ACP sessions:
// 1. Tool-returned persisted images (`autonomics_media_ref`) surfaced in TurnMediaStrip
//    outside collapsed work containers;
// 2. Workspace disk images (`turn_media.disk_images`) surfaced and deduplicated when
//    already referenced in assistant Markdown;
// 3. Markdown local image links automatically upgraded into inline image previews;
// 4. Clicking an image opens the unified TurnImageLightbox (`ImageMarkupDialog`);
// 5. Standalone `::autonomics-visual{...}` renders a sandboxed `<iframe srcDoc>` with strict CSP;
// 6. Fine-grained image rendering settings toggle disk images, viewed images, link previews,
//    inline HTML visuals, and the turn media strip live via Settings UI.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';

const MOCK_PORT = 14418;
const VITE_PORT = 1462;
const origin = `http://127.0.0.1:${VITE_PORT}`;

const WORKSPACE_ROOT = '/mnt/projects/demo-repo';
// Valid 1x1 red PNG
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const stateSnapshot = {
  last_seq: 0,
  agents: [{ path: '/root/alpha', agent_id: 'a1', status: 'Idle' }],
  contexts: { '/root/alpha': { id: 's1', title: 'Alpha main', created_at: 1, last_active: 2 } },
  display_settings: {
    collapse_thinking: false,
    collapse_tool_calls: true,
    collapse_tool_results: true,
    hide_turn_images: false,
    hide_workspace_disk_images: false,
    hide_viewed_images: false,
    disable_markdown_local_images: false,
    disable_image_link_previews: false,
    disable_inline_visuals: false,
    restrict_images_to_workspace: false,
  },
};

let dynamicDisplaySettings = { ...stateSnapshot.display_settings };
const savedSettings = [];

const acpSessionSummary = {
  id: 'sess-media',
  harness_id: 'h-codex',
  harness_name: 'Codex',
  workspace_id: 'ws-1',
  title: 'Turn Media Check',
  cwd: WORKSPACE_ROOT,
  additional_dirs: [],
  external_session_id: 'cx-media',
  permission_mode: 'ask',
  attach_mcp: true,
  mcp_attached: false,
  status: 'idle',
  live: false,
  pending_permissions_count: 0,
  last_error: null,
  created_at: 1700000000,
  updated_at: 1700000000,
};

const acpSessionDetail = {
  ...acpSessionSummary,
  agent_info: { name: 'codex', title: 'Codex', version: '1.0.0' },
  capabilities: { load_session: true, mcp_http: true },
  config_options: [],
  modes: null,
  models: null,
  available_commands: [],
  plan: [],
  usage: null,
  pending_permissions: [],
  stderr: [],
  events: [
    {
      seq: 1,
      session_id: 'sess-media',
      turn_id: 't1',
      kind: 'user_prompt',
      payload: { text: 'Plot the survival curve and summarize visually' },
      created_at: 1700000001,
    },
    {
      seq: 2,
      session_id: 'sess-media',
      turn_id: 't1',
      kind: 'tool_call',
      payload: {
        toolCallId: 'tc-plot',
        kind: 'other',
        title: 'Render screenshot',
        status: 'completed',
        content: [
          {
            type: 'autonomics_media_ref',
            media_id: 'aaaa1111bbbb2222cccc3333dddd4444',
            mime_type: 'image/png',
            byte_size: PNG_BYTES.length,
            width: 1,
            height: 1,
            alt: 'Tool screenshot',
            origin: 'tool_output',
          },
        ],
      },
      created_at: 1700000002,
    },
    {
      seq: 3,
      session_id: 'sess-media',
      turn_id: 't1',
      kind: 'tool_call',
      payload: {
        toolCallId: 'tc-read-img',
        kind: 'read',
        title: 'read_file',
        status: 'completed',
        rawInput: {
          path: 'figures/reference.png',
        },
      },
      created_at: 1700000002,
    },
    {
      seq: 4,
      session_id: 'sess-media',
      turn_id: 't1',
      kind: 'assistant_message',
      payload: {
        text: [
          'Here is the linked figure [km_plot.png](figures/km_plot.png).',
          '',
          '::autonomics-visual{file="summary.html" title="Survival Summary"}',
        ].join('\n'),
      },
      created_at: 1700000003,
    },
    {
      seq: 5,
      session_id: 'sess-media',
      turn_id: 't1',
      kind: 'turn_media',
      payload: {
        disk_images: [
          // Already linked in assistant markdown -> should be deduplicated out of TurnMediaStrip
          {
            rel_path: 'figures/km_plot.png',
            host_path: `${WORKSPACE_ROOT}/figures/km_plot.png`,
            mime_type: 'image/png',
            size: PNG_BYTES.length,
            modified_at: 1700000003,
          },
          // NOT mentioned in markdown -> should be surfaced in TurnMediaStrip
          {
            rel_path: 'figures/volcano.png',
            host_path: `${WORKSPACE_ROOT}/figures/volcano.png`,
            mime_type: 'image/png',
            size: PNG_BYTES.length,
            modified_at: 1700000004,
          },
        ],
      },
      created_at: 1700000004,
    },
    {
      seq: 6,
      session_id: 'sess-media',
      turn_id: 't1',
      kind: 'turn_end',
      payload: { stop_reason: 'end_turn' },
      created_at: 1700000005,
    },
  ],
};

const mock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://mock');
  const path = decodeURIComponent(url.pathname);
  const json = (body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (path === '/api/session') return json({});
  if (path === '/api/v1/state') return json({ ...stateSnapshot, display_settings: dynamicDisplaySettings });
  if (path === '/api/v1/settings' && req.method === 'PUT') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      savedSettings.push(parsed);
      dynamicDisplaySettings = { ...dynamicDisplaySettings, [parsed.key]: parsed.value === '1' };
      res.writeHead(204);
      res.end();
    });
    return;
  }
  if (path === '/api/v1/settings' && req.method === 'GET') {
    return json({
      settings: Object.fromEntries(
        Object.entries(dynamicDisplaySettings).map(([k, v]) => [k, v ? '1' : '0']),
      ),
    });
  }
  if (path === '/api/v1/embedding-config') return json({ enabled: false, base_url: '', model: '', batch_size: 16, timeout_secs: 30 });
  if (path === '/api/v1/config') return json({ sections: [] });
  if (path === '/api/v1/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    return;
  }
  if (path.startsWith('/api/v1/bib/')) return json({ collections: [], articles: [], total: 0, revision: 0 });
  if (path === '/api/v1/acp/workspaces') {
    return json([
      {
        id: 'ws-1',
        name: 'demo-repo',
        slug: 'demo-repo',
        kind: 'local',
        root_path: WORKSPACE_ROOT,
        parent_workspace_id: null,
        git_branch: null,
        base_branch: null,
        mounts: [],
        default_harness_id: null,
        permission_mode: 'auto_allow_workspace',
        mcp_access: 'read_only',
        standing_instructions: null,
        wiki_entry_id: null,
        tags: [],
        pinned: false,
        archived: false,
        created_by_agent: null,
        session_count: 1,
        created_at: 1700000000,
        updated_at: 1700000000,
      },
    ]);
  }
  if (path === '/api/v1/acp/presets') return json([]);
  if (path === '/api/v1/acp/harnesses') {
    return json([
      {
        id: 'h-codex',
        name: 'Codex',
        preset: 'codex',
        command: 'codex',
        args: ['acp'],
        env: {},
        env_remove: [],
        default_cwd: WORKSPACE_ROOT,
        auth_method: null,
        permission_mode: 'ask',
        attach_mcp: true,
        enabled: true,
        created_at: 1700000000,
        updated_at: 1700000000,
      },
    ]);
  }
  if (path === '/api/v1/acp/sessions') return json([acpSessionSummary]);
  if (path === '/api/v1/acp/sessions/sess-media') return json(acpSessionDetail);
  if (path === '/api/v1/acp/sessions/sess-media/mcp') {
    return json({ servers: [], running: false, restart_recommended: false });
  }
  if (path === '/api/v1/acp/sessions/sess-media/media/aaaa1111bbbb2222cccc3333dddd4444') {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=31536000, immutable' });
    res.end(PNG_BYTES);
    return;
  }
  if (path === '/api/v1/acp/sessions/sess-media/image') {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, no-cache' });
    res.end(PNG_BYTES);
    return;
  }
  if (path === '/api/v1/acp/sessions/sess-media/visual/summary.html') {
    return json({
      file: 'summary.html',
      path: '/tmp/chat-scratch/summary.html',
      html: `<!doctype html><html><body><div id="chart-ok">Inlined visual</div><img src="data:image/png;base64,${PNG_BYTES.toString('base64')}"></body></html>`,
      revision: 'rev1234567890abcdef',
      has_local_images: true,
      static_links: [],
    });
  }
  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => mock.listen(MOCK_PORT, '127.0.0.1', resolve));

const vite = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort', '--bypass-lock'],
  {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, AUTONOMICS_HTTP_API_ADDR: `127.0.0.1:${MOCK_PORT}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

let viteOutput = '';
vite.stdout.on('data', (chunk) => { viteOutput += chunk; });
vite.stderr.on('data', (chunk) => { viteOutput += chunk; });

let browser;
try {
  for (let attempt = 0; ; attempt += 1) {
    if (vite.exitCode !== null || attempt > 200) {
      throw new Error(`Vite failed to start: ${viteOutput}`);
    }
    if (viteOutput.includes(origin)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const executablePath = [
    process.env.PDF_TEST_CHROMIUM,
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find((p) => p && existsSync(p));
  browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox'],
    ...(executablePath ? { executablePath } : {}),
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const errors = [];
  page.on('pageerror', (err) => {
    errors.push(err.message);
    console.error('MEDIA PAGE ERROR:', err.stack);
  });
  await page.addInitScript(() => {
    try { localStorage.setItem('autonomics.lang', 'en'); } catch {}
  });

  await page.goto(origin);
  await page.getByRole('button', { name: 'External ACP', exact: true }).click();
  await page.locator('[data-acp-sidebar-tab="list"]').click();
  await page.getByText('Turn Media Check').first().click();

  const sessionView = page.locator('[data-acp-session="sess-media"]');
  await sessionView.getByText('Here is the linked figure').waitFor({ state: 'visible', timeout: 10000 });

  // 1) Auto-upgraded Markdown link preview renders inline `<img>` for `figures/km_plot.png`.
  const inlineImg = sessionView.locator('img[data-agent-image-src="figures/km_plot.png"]');
  try {
    await inlineImg.waitFor({ state: 'visible', timeout: 5000 });
  } catch (err) {
    const mdHtml = await sessionView.locator('.md').evaluateAll((els) => els.map((e) => e.innerHTML));
    const stripCount = await sessionView.locator('[data-turn-media-strip]').count();
    const visualCount = await sessionView.locator('[data-agent-visual-frame]').count();
    throw new Error(`${err.message}\nmdHtml=${JSON.stringify(mdHtml)}\nstripCount=${stripCount} visualCount=${visualCount}`);
  }
  const inlineSrc = await inlineImg.getAttribute('src');
  assert.ok(
    inlineSrc?.includes('/api/v1/acp/sessions/sess-media/image?path=figures%2Fkm_plot.png'),
    `Expected hydrated gateway image src, got: ${inlineSrc}`,
  );

  // 2) TurnMediaStrip surfaces BOTH the tool-output image and unmentioned disk image,
  //    while deduplicating `figures/km_plot.png` which is already inline in Markdown.
  const strip = sessionView.locator('[data-turn-media-strip="t1"]');
  await strip.waitFor({ state: 'visible', timeout: 10000 });
  const tiles = strip.locator('[data-turn-media-tile]');
  assert.equal(await tiles.count(), 2, 'Expected 2 surfaced tiles (tool output + volcano.png, km_plot.png deduplicated)');
  await strip.locator('[data-turn-media-tile="media:aaaa1111bbbb2222cccc3333dddd4444"]').waitFor({ state: 'visible' });
  await strip.locator('[data-turn-media-tile="path:figures/volcano.png"]').waitFor({ state: 'visible' });

  // 3) Inline HTML visual renders sandboxed iframe with nonce-only script CSP (since has_local_images=true).
  const visualFrame = sessionView.locator('[data-agent-visual-frame="summary.html"]');
  await visualFrame.waitFor({ state: 'visible', timeout: 10000 });
  const iframe = visualFrame.locator('iframe');
  assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
  const srcDoc = await iframe.getAttribute('srcdoc');
  assert.ok(srcDoc?.includes("connect-src 'none'"), 'CSP must block network requests');
  assert.ok(srcDoc?.includes("script-src 'nonce-"), 'Local-image visual must lock script-src to bridge nonce');
  assert.ok(!srcDoc?.includes('cdn.jsdelivr.net'), 'Local-image visual must not allow external CDNs');

  // 4) Clicking an image opens the unified TurnImageLightbox (`ImageMarkupDialog`).
  await inlineImg.click();
  await page.locator('[data-testid="turn-image-lightbox"]').waitFor({ state: 'visible', timeout: 10000 });
  const lightbox = page.getByTestId('turn-image-lightbox');
  const saveToTray = lightbox.getByRole('button', { name: 'Add to context tray' });
  await lightbox.getByRole('button', { name: 'Annotate', exact: true }).click();
  await lightbox.getByLabel('Image viewport', { exact: true }).press('Enter');
  assert.equal(await saveToTray.isDisabled(), true);
  await lightbox.getByRole('textbox', { name: 'Write a note' }).fill('Check this point');
  await saveToTray.click();
  await lightbox.getByRole('button', { name: 'Note 1 · Check this point' }).waitFor();
  await page.getByText('Added to context tray', { exact: true }).first().waitFor();
  // Counter shows all 4 turn images (1 inline + 2 surfaced + 1 viewed) and Next advances to 2 / 4.
  await page.getByText('1 / 4', { exact: true }).waitFor({ state: 'visible', timeout: 5000 });
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('2 / 4', { exact: true }).waitFor({ state: 'visible', timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.locator('[data-testid="turn-image-lightbox"]').waitFor({ state: 'hidden', timeout: 5000 });

  await page.locator('footer [data-selection-tray-drop]').click();
  const tray = page.getByTestId('context-tray-popover');
  await tray.locator('[data-context-card]').filter({ hasText: 'figures/km_plot.png' }).waitFor();
  await tray.getByRole('button', { name: 'Preview', exact: true }).click();
  const preview = page.getByRole('dialog').filter({ hasText: '1. Check this point' });
  await preview.waitFor();
  assert.match(await preview.getByRole('img').getAttribute('src'), /^data:image\/png;base64,/);
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'hidden' });
  if (await tray.isVisible()) await page.keyboard.press('Escape');

  // The borderless toggle spans the card and only expands the viewed images.
  const viewedToggle = strip.getByRole('button', { name: /Viewed 1 image/i });
  await viewedToggle.waitFor({ state: 'visible', timeout: 5000 });

  const viewedCard = viewedToggle.locator('..');
  assert.equal(await viewedCard.evaluate(el => el.offsetWidth), await strip.evaluate(el => el.clientWidth));
  assert.equal(await viewedToggle.evaluate(el => el.offsetWidth), await viewedCard.evaluate(el => el.clientWidth));
  assert.equal(await viewedToggle.evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
  await viewedToggle.click();
  assert.equal(await viewedToggle.getAttribute('aria-expanded'), 'true');
  assert.ok(await viewedToggle.getByText('Collapse', { exact: true }).isVisible());
  assert.equal(await viewedCard.locator('[data-turn-media-tile]').count(), 1);
  await viewedToggle.click();
  assert.equal(await viewedToggle.getAttribute('aria-expanded'), 'false');
  assert.ok(await viewedToggle.getByText('Expand', { exact: true }).isVisible());
  assert.equal(await tiles.count(), 2);

  // 5) Fine-grained image rendering settings in Settings -> Appearance & Display
  await page.locator('nav').first().getByRole('button', { name: 'Settings', exact: true }).click();
  const systemSettings = page.locator('[data-settings-shell]');
  await systemSettings.getByRole('tab', { name: 'Appearance' }).click();
  await systemSettings.getByText('Turn Images & Visuals', { exact: true }).waitFor({ state: 'visible', timeout: 5000 });

  // Toggle off: workspace disk images, viewed images, link previews, and inline visuals
  await systemSettings.getByRole('switch', { name: 'Auto-surface generated disk images' }).click();
  await systemSettings.getByRole('switch', { name: 'Show viewed images toggle' }).click();
  await systemSettings.getByRole('switch', { name: 'Auto-preview local image links' }).click();
  await systemSettings.getByRole('switch', { name: 'Render inline HTML visuals' }).click();

  // Verify settings were persisted via PUT /api/v1/settings
  await page.waitForTimeout(200);
  const savedMap = Object.fromEntries(savedSettings.map((s) => [s.key, s.value]));
  assert.equal(savedMap.hide_workspace_disk_images, '1');
  assert.equal(savedMap.hide_viewed_images, '1');
  assert.equal(savedMap.disable_image_link_previews, '1');
  assert.equal(savedMap.disable_inline_visuals, '1');

  // Return to the ACP session tab and confirm all 4 fine-grained toggles took effect live
  await page.getByRole('tab', { name: 'Turn Media Check', exact: true }).click();
  await sessionView.getByText('Here is the linked figure').waitFor({ state: 'visible', timeout: 10000 });

  // Disk image `figures/volcano.png` and viewed toggle are hidden, while tool-output image remains
  assert.equal(await strip.locator('[data-turn-media-tile="media:aaaa1111bbbb2222cccc3333dddd4444"]').count(), 1);
  assert.equal(await strip.locator('[data-turn-media-tile="path:figures/volcano.png"]').count(), 0);
  assert.equal(await strip.getByRole('button', { name: /Viewed 1 image/i }).count(), 0);

  // Markdown image link is no longer auto-expanded into an inline `<img>`, only the `<a>` link remains
  assert.equal(await sessionView.locator('img[data-agent-image-src="figures/km_plot.png"]').count(), 0);
  await sessionView.locator('a', { hasText: 'km_plot.png' }).waitFor({ state: 'visible', timeout: 5000 });

  // Inline HTML visual is replaced by the disabled notice (no iframe rendered)
  assert.equal(await sessionView.locator('[data-agent-visual-frame="summary.html"]').count(), 0);
  await sessionView.locator('[data-agent-visual-disabled="summary.html"]').waitFor({ state: 'visible', timeout: 5000 });

  // Finally turn off the master Turn image gallery switch and confirm dependent sub-switches disable
  await page.locator('nav').first().getByRole('button', { name: 'Settings', exact: true }).click();
  await systemSettings.getByRole('tab', { name: 'Appearance' }).click();
  await systemSettings.getByRole('switch', { name: 'Show turn image gallery' }).click();
  const diskSwitch = systemSettings.getByRole('switch', { name: 'Auto-surface generated disk images' });
  const isDisabled = await diskSwitch.evaluate(
    (el) => el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled') || el.hasAttribute('data-disabled'),
  );
  assert.equal(isDisabled, true, 'dependent disk images switch should be disabled when turn gallery is off');
  await page.getByRole('tab', { name: 'Turn Media Check', exact: true }).click();
  await sessionView.getByText('Here is the linked figure').waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await sessionView.locator('[data-turn-media-strip="t1"]').count(), 0);

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('agent-turn-media Playwright checks passed.');
} finally {
  if (browser) await browser.close();
  vite.kill('SIGTERM');
  mock.close();
}

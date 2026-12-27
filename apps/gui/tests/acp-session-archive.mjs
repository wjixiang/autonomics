// ACP session archive UI test: archiving from a workspace collapses the session
// into that workspace's Archived section, opening an archived session shows its
// history and top unarchive banner, sending a message auto-unarchives it, and
// the flat Sessions list has its own collapsible Archived section.
// Run with: node tests/acp-session-archive.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const port = process.env.ACP_ARCHIVE_TEST_PORT ?? '1458';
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
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error('PAGE ERROR', e.stack);
  });
  await page.addInitScript(() => {
    localStorage.setItem('autonomics.lang', 'en');
  });

  const now = Date.now();
  const harness = {
    id: 'harness-1', name: 'Archive Harness', preset: null, command: 'mock-acp', args: [], env: {},
    env_remove: [], default_cwd: '/tmp/ws1', permission_mode: 'ask', attach_mcp: false,
    mcp_access: 'curate', enabled: true, created_at: now, updated_at: now,
  };
  const workspace = {
    id: 'ws-1', name: 'Genomics Study', slug: 'genomics-study', kind: 'managed',
    root_path: '/tmp/ws1', mounts: [], permission_mode: 'auto_allow_workspace',
    tags: [], pinned: false, archived: false, created_at: now, updated_at: now,
  };
  const sessions = new Map([
    ['s1', {
      id: 's1', harness_id: 'harness-1', harness_name: 'Archive Harness', title: 'Variant calling',
      cwd: '/tmp/ws1', additional_dirs: [], workspace_id: 'ws-1', read_only_dirs: [],
      permission_mode: 'auto_allow_workspace', attach_mcp: false, mcp_access: 'curate',
      mcp_attached: false, status: 'idle', live: true, pending_permissions_count: 0,
      archived: false, created_at: now - 2000, updated_at: now - 1000,
    }],
    ['s2', {
      id: 's2', harness_id: 'harness-1', harness_name: 'Archive Harness', title: 'QC report',
      cwd: '/tmp/ws1', additional_dirs: [], workspace_id: 'ws-1', read_only_dirs: [],
      permission_mode: 'auto_allow_workspace', attach_mcp: false, mcp_access: 'curate',
      mcp_attached: false, status: 'stopped', live: false, pending_permissions_count: 0,
      archived: false, created_at: now - 1500, updated_at: now - 500,
    }],
  ]);
  const eventsBySession = new Map([
    ['s1', [
      { seq: 1, session_id: 's1', turn_id: 't1', kind: 'user_prompt', payload: { text: 'Run QC check' }, created_at: now - 1500 },
      { seq: 2, session_id: 's1', turn_id: 't1', kind: 'assistant_message', payload: { text: 'QC passed for 12 samples.' }, created_at: now - 1400 },
    ]],
    ['s2', []],
  ]);

  const calls = [];
  const sessionQueries = [];
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const method = req.method();
    if (path === '/events') return;
    if (path === '/state') {
      return route.fulfill({
        json: {
          last_seq: 0, agents: [], contexts: {},
          display_settings: { collapse_thinking: false, collapse_tool_calls: false, collapse_tool_results: false },
        },
      });
    }
    if (path === '/embedding-config') return route.fulfill({ json: { enabled: false, base_url: '', model: '', batch_size: 32, timeout_secs: 30 } });
    if (path === '/storage/agents') return route.fulfill({ json: [] });
    if (path === '/settings') return route.fulfill({ json: {} });
    if (path === '/gateway/status') return route.fulfill({ json: { running: true } });
    if (path.startsWith('/bib/')) return route.fulfill({ json: { collections: [], articles: [], sources: [], rules: [], items: [], total: 0 } });
    if (path === '/acp/presets') return route.fulfill({ json: [] });
    if (path === '/acp/harnesses' && method === 'GET') return route.fulfill({ json: [harness] });
    if (path === '/acp/workspaces' && method === 'GET') {
      const activeCount = Array.from(sessions.values()).filter((s) => s.workspace_id === 'ws-1' && !s.archived).length;
      return route.fulfill({ json: [{ ...workspace, session_count: activeCount }] });
    }
    if (path === '/acp/sessions' && method === 'GET') {
      const includeArchived = url.searchParams.get('include_archived') === 'true';
      sessionQueries.push(includeArchived);
      const list = Array.from(sessions.values()).filter((s) => includeArchived || !s.archived);
      return route.fulfill({ json: list });
    }
    const detailMatch = path.match(/^\/acp\/sessions\/([^/]+)$/);
    if (detailMatch && method === 'GET') {
      const s = sessions.get(detailMatch[1]);
      if (!s) return route.fulfill({ status: 404, json: { error: 'not found' } });
      return route.fulfill({
        json: {
          ...s,
          config_options: [], available_commands: [], plan: [],
          pending_permissions: [], queued_prompts: [], stderr: [],
          events: eventsBySession.get(s.id) ?? [],
        },
      });
    }
    if (detailMatch && method === 'PATCH') {
      const id = detailMatch[1];
      const s = sessions.get(id);
      const body = req.postDataJSON();
      calls.push({ method, path, body });
      if (typeof body.archived === 'boolean') {
        s.archived = body.archived;
        if (body.archived) {
          s.live = false;
          s.status = 'stopped';
        }
        s.updated_at = Date.now();
      }
      return route.fulfill({ json: s });
    }
    const startMatch = path.match(/^\/acp\/sessions\/([^/]+)\/start$/);
    if (startMatch && method === 'POST') {
      const id = startMatch[1];
      const s = sessions.get(id);
      calls.push({ method, path });
      s.live = true;
      s.status = 'idle';
      if (s.archived) s.archived = false;
      s.updated_at = Date.now();
      return route.fulfill({
        json: {
          ...s,
          config_options: [], available_commands: [], plan: [],
          pending_permissions: [], queued_prompts: [], stderr: [],
          events: eventsBySession.get(s.id) ?? [],
        },
      });
    }
    const promptMatch = path.match(/^\/acp\/sessions\/([^/]+)\/prompt$/);
    if (promptMatch && method === 'POST') {
      const id = promptMatch[1];
      const s = sessions.get(id);
      const body = req.postDataJSON();
      calls.push({ method, path, body });
      if (s.archived) s.archived = false;
      const list = eventsBySession.get(id) ?? [];
      list.push({ seq: list.length + 1, session_id: id, turn_id: 't2', kind: 'user_prompt', payload: { text: body.text }, created_at: Date.now() });
      eventsBySession.set(id, list);
      return route.fulfill({ status: 202, json: { turn_id: 't2', queued: false } });
    }
    if (path.endsWith('/mcp')) return route.fulfill({ json: { servers: [], restart_recommended: false } });
    if (path.endsWith('/commands')) return route.fulfill({ json: [] });
    if (path.endsWith('/git')) return route.fulfill({ json: null });
    if (path.endsWith('/files')) return route.fulfill({ json: [] });
    return route.fulfill({ status: 404, json: { error: `Not mocked: ${method} ${path}` } });
  });
  await page.route('**/api/v1/events', () => new Promise(() => {}));

  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('main[data-workbench]').waitFor({ timeout: 30000 });
  await page.waitForFunction(async () => {
    const { getAcpState } = await import('/src/features/acp/acp-store.ts');
    return getAcpState().loaded;
  });
  assert.deepEqual(sessionQueries, [false], 'startup should only fetch active sessions');
  await page.locator('nav').first().getByRole('button', { name: 'External ACP', exact: true }).click();

  const tree = page.locator('[data-testid="acp-workspace-tree"]:visible');
  await tree.locator('[data-acp-session-row="s1"]').waitFor({ state: 'visible' });
  await tree.locator('[data-acp-session-row="s2"]').waitFor({ state: 'visible' });

  // 1. Archive s1 via the hover button in the workspace tree.
  await tree.locator('[data-acp-session-row="s1"]').hover();
  await tree.locator('[data-acp-session-archive="s1"]').click();

  // s1 leaves the active list; the workspace shows a collapsed Archived (1) toggle.
  await tree.locator('[data-acp-workspace-archived-toggle="ws-1"]').waitFor({ state: 'visible' });
  assert.equal(await tree.locator('[data-acp-session-row="s1"]').isVisible(), false, 'archived session is hidden while collapsed');
  assert.equal(await tree.locator('[data-acp-session-row="s2"]').isVisible(), true, 'other active session stays visible');
  assert.ok(
    calls.some((c) => c.method === 'PATCH' && c.path === '/acp/sessions/s1' && c.body?.archived === true),
    'PATCH archived: true was sent',
  );

  // 2. Expand the workspace's Archived section and open s1.
  await tree.locator('[data-acp-workspace-archived-toggle="ws-1"]').click();
  await tree.locator('[data-acp-session-row="s1"]').waitFor({ state: 'visible' });
  await tree.locator('[data-acp-session-row="s1"]').click();

  assert.ok(sessionQueries.includes(true), 'history opens with the complete archive');
  // History is readable and the top archived badge + banner with Unarchive button appear.
  await page.locator('[data-acp-session-archived-badge]').waitFor({ state: 'visible' });
  await page.locator('[data-acp-session-archived-banner]').waitFor({ state: 'visible' });
  await page.getByText('QC passed for 12 samples.').waitFor({ state: 'visible' });

  // 3. Starting / sending a prompt on the archived session auto-unarchives it.
  const sessionView = page.locator('[data-acp-session="s1"]');
  const composer = sessionView.getByRole('textbox');
  await composer.click();
  await composer.fill('Follow up on sample 4');
  // Stopped ACP sessions wake up on first submit, which also auto-unarchives.
  await composer.press('Control+Enter');
  await page.locator('[data-acp-session-archived-banner]').waitFor({ state: 'hidden' });
  // Now send the follow-up message on the live restored session.
  await composer.press('Control+Enter');
  for (let n = 0; n < 40 && !calls.some((c) => c.method === 'POST' && c.path === '/acp/sessions/s1/prompt'); n++) {
    await page.waitForTimeout(50);
  }
  assert.ok(
    calls.some((c) => c.method === 'POST' && c.path === '/acp/sessions/s1/start'),
    'start was sent to wake and auto-unarchive',
  );
  assert.ok(
    calls.some((c) => c.method === 'POST' && c.path === '/acp/sessions/s1/prompt'),
    'prompt was sent after waking',
  );

  // Open the session's left navigation sidebar to confirm s1 returned to active list.
  await sessionView.getByRole('button', { name: 'Toggle side bar' }).click();
  await tree.locator('[data-acp-session-row="s1"]').waitFor({ state: 'visible' });
  assert.equal(await tree.locator('[data-acp-workspace-archived-toggle="ws-1"]').count(), 0);

  // 4. Archive s2 via right-click context menu, then check the flat Sessions tab and unarchive from banner.
  await tree.locator('[data-acp-session-row="s2"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Archive session' }).click();
  await tree.locator('[data-acp-workspace-archived-toggle="ws-1"]').waitFor({ state: 'visible' });

  await page.locator('[data-acp-sidebar-tab="list"]:visible').click();
  const listPanel = page.locator('#acp-sidebar-list:visible');
  await listPanel.locator('[data-acp-session-row="s1"]').waitFor({ state: 'visible' });
  assert.equal(await listPanel.locator('[data-acp-session-row="s2"]').isVisible(), false, 's2 hidden in flat list until expanded');
  await listPanel.locator('[data-acp-list-archived-toggle]').click();
  await listPanel.locator('[data-acp-session-row="s2"]').waitFor({ state: 'visible' });
  await listPanel.locator('[data-acp-session-row="s2"]').click();
  await page.locator('[data-acp-session="s2"] [data-acp-session-unarchive-btn]').click();
  await page.locator('[data-acp-session="s2"] [data-acp-session-archived-banner]').waitFor({ state: 'hidden' });
  await page.locator('[data-acp-session="s2"]').getByRole('button', { name: 'Toggle side bar' }).click();
  await page.locator('[data-acp-sidebar-tab="list"]:visible').click();
  await page.locator('#acp-sidebar-list:visible [data-acp-session-row="s2"]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#acp-sidebar-list:visible [data-acp-list-archived-toggle]').count(), 0);

  assert.deepEqual(errors, [], 'no uncaught page errors');
  console.log('acp-session-archive.mjs: ALL PASSED');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}

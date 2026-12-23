// Wiki experience auto-distillation UI test: verifies global distillation
// settings under Settings -> Wiki, per-session opt-out toggle and manual
// "Distill to Wiki" trigger in the session inspector, and the inline
// wiki_distillation timeline card with clickable Wiki entry and Fork links.
// Run with: node tests/acp-wiki-distillation.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const port = process.env.ACP_DISTILL_TEST_PORT ?? '1459';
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
    id: 'harness-1', name: 'Distill Harness', preset: null, command: 'mock-acp', args: [], env: {},
    env_remove: [], default_cwd: '/tmp/ws1', permission_mode: 'ask', attach_mcp: true,
    mcp_access: 'curate', enabled: true, created_at: now, updated_at: now,
  };
  const workspace = {
    id: 'ws-1', name: 'Distill Workspace', slug: 'distill-workspace', kind: 'managed',
    root_path: '/tmp/ws1', mounts: [], permission_mode: 'auto_allow_workspace',
    tags: [], pinned: false, archived: false, created_at: now, updated_at: now,
  };
  const sourceSession = {
    id: 's1', harness_id: 'harness-1', harness_name: 'Distill Harness', title: 'WAL Debug',
    cwd: '/tmp/ws1', additional_dirs: [], workspace_id: 'ws-1', read_only_dirs: [],
    permission_mode: 'auto_allow_workspace', attach_mcp: true, mcp_access: 'curate',
    mcp_attached: true, status: 'idle', live: false, pending_permissions_count: 0,
    archived: false, distillation_opt_out: false, created_at: now - 5000, updated_at: now - 1000,
  };
  const emptySession = {
    ...sourceSession,
    id: 's-empty',
    title: 'Fresh Session',
    updated_at: now - 500,
  };
  const forkSession = {
    ...sourceSession,
    id: 'fork-1',
    title: '[Distill] WAL Debug',
    research_task: 'experience_distillation',
    archived: true,
    distillation_opt_out: true,
    forked_from: { session_id: 's1', through_seq: 2, kind: 'portable', source_name: 'WAL Debug' },
  };
  const distillConfig = {
    enabled: false,
    idle_threshold_secs: 600,
    min_turns_since_last: 1,
    cooldown_secs: 300,
    max_concurrent: 1,
    default_tags: 'experience,distilled',
    prompt_template: '',
  };
  const distillations = [
    {
      id: 'dist-1',
      source_session_id: 's1',
      source_through_seq: 2,
      fork_session_id: 'fork-1',
      trigger_kind: 'idle',
      status: 'completed',
      wiki_entries: [{ id: 'wiki-1', title: 'Turso WAL Tips', action: 'created' }],
      summary: 'Distilled WAL busy_timeout troubleshooting notes.',
      error: null,
      created_at: now - 500,
      finished_at: now - 200,
    },
  ];
  const events = [
    { seq: 1, session_id: 's1', turn_id: 't1', kind: 'user_prompt', payload: { text: 'Fix SQLITE_BUSY' }, created_at: now - 4000 },
    { seq: 2, session_id: 's1', turn_id: 't1', kind: 'assistant_message', payload: { text: 'Set busy_timeout pragma.' }, created_at: now - 3000 },
    {
      seq: 3,
      session_id: 's1',
      turn_id: null,
      kind: 'wiki_distillation',
      payload: {
        distillation_id: 'dist-1',
        trigger_kind: 'idle',
        status: 'completed',
        fork_session_id: 'fork-1',
        entries: [{ id: 'wiki-1', title: 'Turso WAL Tips', action: 'created' }],
        summary: 'Distilled WAL busy_timeout troubleshooting notes.',
        error: null,
      },
      created_at: now - 200,
    },
  ];

  const calls = [];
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
    if (path === '/config/wiki.preferences' && method === 'GET') {
      return route.fulfill({ json: { namespace: 'wiki.preferences', restart_required: false, values: {}, sources: {} } });
    }
    if (path === '/config/wiki.distillation' && method === 'GET') {
      return route.fulfill({ json: { namespace: 'wiki.distillation', restart_required: false, values: { ...distillConfig }, sources: {} } });
    }
    if (path === '/config/wiki.distillation' && method === 'PUT') {
      const body = req.postDataJSON();
      Object.assign(distillConfig, body);
      calls.push({ method, path, body });
      return route.fulfill({ json: { namespace: 'wiki.distillation', restart_required: false, applied: body, overridden: {} } });
    }
    if (path === '/acp/presets') return route.fulfill({ json: [] });
    if (path === '/acp/harnesses' && method === 'GET') return route.fulfill({ json: [harness] });
    if (path === '/acp/workspaces' && method === 'GET') return route.fulfill({ json: [{ ...workspace, session_count: 2 }] });
    if (path === '/acp/sessions' && method === 'GET') return route.fulfill({ json: [sourceSession, emptySession, forkSession] });
    if (path === '/acp/sessions/s1' && method === 'GET') {
      return route.fulfill({
        json: {
          ...sourceSession, config_options: [], available_commands: [], plan: [],
          pending_permissions: [], queued_prompts: [], stderr: [], events,
        },
      });
    }
    if (path === '/acp/sessions/s-empty' && method === 'GET') {
      return route.fulfill({
        json: {
          ...emptySession, config_options: [], available_commands: [], plan: [],
          pending_permissions: [], queued_prompts: [], stderr: [], events: [],
        },
      });
    }
    if (path === '/acp/sessions/s-empty/distillations' && method === 'GET') {
      return route.fulfill({ json: [] });
    }
    if (path === '/acp/sessions/fork-1' && method === 'GET') {
      return route.fulfill({
        json: {
          ...forkSession, config_options: [], available_commands: [], plan: [],
          pending_permissions: [], queued_prompts: [], stderr: [], events: events.slice(0, 2),
        },
      });
    }
    if (path === '/acp/sessions/s1' && method === 'PATCH') {
      const body = req.postDataJSON();
      calls.push({ method, path, body });
      Object.assign(sourceSession, body);
      return route.fulfill({ json: sourceSession });
    }
    if (path === '/acp/sessions/s1/distillations' && method === 'GET') {
      return route.fulfill({ json: distillations });
    }
    if (path === '/acp/sessions/s1/distill' && method === 'POST') {
      const body = req.postDataJSON();
      calls.push({ method, path, body });
      const created = {
        id: 'dist-2',
        source_session_id: 's1',
        source_through_seq: 2,
        fork_session_id: null,
        trigger_kind: 'manual',
        status: 'running',
        wiki_entries: [],
        summary: null,
        error: null,
        created_at: Date.now(),
        finished_at: null,
      };
      distillations.unshift(created);
      return route.fulfill({ status: 202, json: created });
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

  // 1. Open External ACP, verify empty session disables the Distill button.
  await page.locator('nav').first().getByRole('button', { name: 'External ACP', exact: true }).click();
  const tree = page.locator('[data-testid="acp-workspace-tree"]:visible');
  await tree.locator('[data-acp-session-row="s-empty"]').click();
  const emptyDistillBtn = page.locator('[data-acp-session="s-empty"] [data-testid="acp-session-distill"]');
  await emptyDistillBtn.waitFor({ state: 'visible' });
  assert.equal(await emptyDistillBtn.isDisabled(), true, 'distill button disabled on empty session');

  // Return to External ACP tree and open source session s1, verify timeline distillation card + fork link.
  await page.locator('nav').first().getByRole('button', { name: 'External ACP', exact: true }).click();
  await tree.locator('[data-acp-session-row="s1"]').click();

  const distillCard = page.locator('[data-wiki-distillation="dist-1"]');
  await distillCard.waitFor({ state: 'visible' });
  await distillCard.getByText('Experience distilled to Wiki').waitFor({ state: 'visible' });
  await distillCard.locator('[data-wiki-distillation-entry="wiki-1"]').waitFor({ state: 'visible' });

  // 2. Open right-hand Session Settings sidebar -> check opt-out toggle, manual Distill button, and history.
  const sessionView = page.locator('[data-acp-session="s1"]');
  const settingsSidebar = page.locator('aside[data-container-sidebar][data-sidebar-side="right"]:visible');
  if (await settingsSidebar.count() === 0) {
    await sessionView.getByRole('button', { name: 'Toggle session settings' }).click();
  }
  await settingsSidebar.getByRole('tab', { name: 'Session settings' }).click();
  await settingsSidebar.locator('[data-testid="acp-session-distillations"]').waitFor({ state: 'visible' });

  // Toggle per-session auto-distill switch off -> sends PATCH { distillation_opt_out: true }.
  await settingsSidebar.locator('[data-testid="acp-session-distill-opt-out"]').click();
  for (let n = 0; n < 40 && !calls.some((c) => c.method === 'PATCH' && c.body?.distillation_opt_out === true); n++) {
    await page.waitForTimeout(50);
  }
  assert.ok(
    calls.some((c) => c.method === 'PATCH' && c.path === '/acp/sessions/s1' && c.body?.distillation_opt_out === true),
    'opt-out PATCH sent',
  );

  // Trigger manual distillation from the composer toolbar (binding button was replaced).
  assert.equal(await sessionView.locator('[data-agent-context-binding]').count(), 0, 'binding button removed');
  await sessionView.locator('[data-testid="acp-session-distill"]').click();
  for (let n = 0; n < 40 && !calls.some((c) => c.method === 'POST' && c.path === '/acp/sessions/s1/distill'); n++) {
    await page.waitForTimeout(50);
  }
  assert.ok(
    calls.some((c) => c.method === 'POST' && c.path === '/acp/sessions/s1/distill'),
    'manual distill POST sent',
  );

  // 3. Click "View fork" in timeline card -> opens archived distillation fork with Distillation badge.
  await distillCard.locator('[data-wiki-distillation-fork="fork-1"]').click();
  await page.locator('[data-acp-session="fork-1"] [data-acp-session-distill-badge]').waitFor({ state: 'visible' });
  await page.locator('[data-acp-session="fork-1"] [data-acp-session-archived-badge]').waitFor({ state: 'visible' });

  // 4. Open Settings -> Wiki Preferences -> toggle global idle distillation and update threshold.
  await page.locator('nav').first().getByRole('button', { name: 'Settings', exact: true }).click();
  const shell = page.locator('[data-settings-shell]');
  await shell.waitFor();
  await shell.getByRole('tab', { name: 'Wiki' }).click();
  const distillSettings = page.locator('[data-testid="wiki-distillation-settings"]');
  await distillSettings.waitFor({ state: 'visible' });
  await distillSettings.locator('[data-testid="wiki-distillation-enabled-switch"]').click();
  for (let n = 0; n < 40 && !calls.some((c) => c.method === 'PUT' && c.path === '/config/wiki.distillation' && c.body?.enabled === true); n++) {
    await page.waitForTimeout(50);
  }
  assert.ok(
    calls.some((c) => c.method === 'PUT' && c.path === '/config/wiki.distillation' && c.body?.enabled === true),
    'PUT wiki.distillation enabled=true sent',
  );

  const idleInput = distillSettings.locator('[data-testid="wiki-distillation-idle-input"]');
  await idleInput.fill('300');
  await idleInput.blur();
  for (let n = 0; n < 40 && !calls.some((c) => c.method === 'PUT' && c.path === '/config/wiki.distillation' && c.body?.idle_threshold_secs === 300); n++) {
    await page.waitForTimeout(50);
  }
  assert.ok(
    calls.some((c) => c.method === 'PUT' && c.path === '/config/wiki.distillation' && c.body?.idle_threshold_secs === 300),
    'PUT wiki.distillation idle_threshold_secs=300 sent',
  );

  assert.deepEqual(errors, [], 'no uncaught page errors');
  console.log('acp-wiki-distillation.mjs: ALL PASSED');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}

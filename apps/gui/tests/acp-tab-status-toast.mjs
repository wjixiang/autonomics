// End-to-end Playwright test verifying ACP Agent tab indicators and task completion toasts:
//   1. Tab icon shows a spinning animation while session is starting or running,
//      and shows approval or question indicators while waiting for the user.
//   2. Finishing a task shows a success toast (without redundant View button when active).
//   3. Finishing a task in a background tab shows a success toast with a View button
//      that activates the ACP tab when clicked.
//   4. Queued turns do not trigger a premature toast until the final turn settles.
//   5. Cancelled turns do not show a completion toast; failed turns show an error toast.
// Run with: node tests/acp-tab-status-toast.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';

const MOCK_PORT = 14412;
const VITE_PORT = 1456;
const origin = `http://127.0.0.1:${VITE_PORT}`;

const snapshot = {
  last_seq: 0,
  agents: [],
  contexts: {},
  display_settings: { collapse_thinking: false, collapse_tool_calls: false, collapse_tool_results: false },
};

const sessionSummary = {
  id: 'sess-tab-status',
  harness_id: 'h-fh',
  harness_name: 'Freehand',
  title: 'Analysis Run',
  cwd: '/workspace',
  additional_dirs: [],
  external_session_id: 'fh-tab-1',
  permission_mode: 'ask',
  attach_mcp: true,
  mcp_attached: false,
  status: 'idle',
  live: true,
  pending_permissions_count: 0,
  last_error: null,
  created_at: 1700000000,
  updated_at: 1700000000,
};

const sessionDetail = {
  ...sessionSummary,
  agent_info: { name: 'freehand', title: 'Freehand', version: '0.1.5' },
  capabilities: { load_session: true, mcp_http: true },
  config_options: [],
  modes: null,
  models: null,
  available_commands: [],
  plan: [],
  usage: null,
  pending_permissions: [],
  queued_prompts: [],
  stderr: [],
  events: [
    { seq: 1, session_id: 'sess-tab-status', turn_id: 't0', kind: 'user_prompt', payload: { text: 'Initial prompt' }, created_at: 1700000001 },
  ],
};

let nextFrameId = 1;
let pushFrame = null;
const buffered = [];
const sendAcp = (data) => {
  const frame = { id: nextFrameId++, event: 'acp', data };
  if (pushFrame) pushFrame(frame);
  else buffered.push(frame);
};

const mock = http.createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://mock').pathname);
  const json = (body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (path === '/api/session') return json({});
  if (path === '/api/v1/state') return json(snapshot);
  if (path === '/api/v1/bib/collections/changes') return json({ revision: 0 });
  if (path === '/api/v1/acp/workspaces') return json([]);
  if (path === '/api/v1/acp/presets') return json([]);
  if (path === '/api/v1/acp/harnesses') {
    return json([
      {
        id: 'h-fh',
        name: 'Freehand',
        preset: 'freehand',
        command: 'freehand',
        args: ['acp'],
        env: {},
        env_remove: [],
        default_cwd: '/workspace',
        auth_method: null,
        permission_mode: 'ask',
        attach_mcp: true,
        enabled: true,
        created_at: 1700000000,
        updated_at: 1700000000,
      },
    ]);
  }
  if (path === '/api/v1/acp/sessions') return json([sessionSummary]);
  if (path === '/api/v1/acp/sessions/sess-tab-status') return json(sessionDetail);
  if (path === '/api/v1/acp/sessions/sess-tab-status/mcp') {
    return json({ servers: [], running: true, restart_recommended: false });
  }
  if (path === '/api/v1/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    pushFrame = (frame) => res.write(`id: ${frame.id}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
    while (buffered.length) pushFrame(buffered.shift());
    req.on('close', () => { pushFrame = null; });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not mocked"}');
});

const server = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort', '--bypass-lock'],
  {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AUTONOMICS_HTTP_API_ADDR: `127.0.0.1:${MOCK_PORT}` },
  },
);

let output = '';
server.stdout.on('data', (chunk) => { output += chunk; });
server.stderr.on('data', (chunk) => { output += chunk; });

let browser;
try {
  await new Promise((resolve) => mock.listen(MOCK_PORT, '127.0.0.1', resolve));
  for (let attempt = 0; ; attempt += 1) {
    if (server.exitCode !== null || attempt > 200) throw new Error(`Vite failed: ${output}`);
    if (output.includes(origin)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const executablePath =
    process.env.PDF_TEST_CHROMIUM ||
    (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('autonomics.lang', 'en');
  });

  await page.goto(origin);
  await page.getByRole('button', { name: 'External ACP', exact: true }).click();
  await page.locator('[data-acp-sidebar-tab="list"]').click();
  await page.getByText('Analysis Run').first().click();

  const tab = page.locator('[role="tab"]').filter({ hasText: 'Analysis Run' });
  const tabIcon = tab.locator('[data-acp-tab-icon="sess-tab-status"]');
  const sidebarIcon = page.locator('[data-project-sidebar] [data-acp-tab-icon="sess-tab-status"]');
  const spinner = tabIcon.locator('[data-acp-tab-spinner]');
  const approval = tab.locator('[data-acp-tab-attention="approval"]');
  const question = tab.locator('[data-acp-tab-attention="question"]');

  await tabIcon.waitFor({ state: 'visible' });
  await sidebarIcon.waitFor({ state: 'visible' });
  await page.waitForTimeout(200);
  assert.notEqual(pushFrame, null, 'SSE connection must be established');

  // 1. Idle state: not spinning.
  assert.equal(await tabIcon.getAttribute('data-acp-working'), 'false');
  assert.equal(await spinner.count(), 0);

  assert.equal(await sidebarIcon.locator('svg path').first().getAttribute('d'), await tabIcon.locator('svg path').first().getAttribute('d'), 'same harness icon in both locations');

  async function checkSidebarAlignment() {
    const rows = await page.locator('.project-open-tab').evaluateAll(items => items.map(item => {
      const icon = item.querySelector('[data-acp-tab-icon] > span[aria-hidden], :scope > span > svg').getBoundingClientRect();
      return [icon.x + icon.width / 2, item.lastElementChild.getBoundingClientRect().x];
    }));
    assert.ok(rows.length >= 2);
    for (const row of rows) assert.deepEqual(row, rows[0]);
  }
  await checkSidebarAlignment();

  // 2. Starting -> spinning animation active.
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'starting', updated_at: 1700000010 } });
  await spinner.waitFor({ state: 'visible' });
  assert.equal(await tabIcon.getAttribute('data-acp-working'), 'true');
  await sidebarIcon.locator('[data-acp-tab-spinner]').waitFor({ state: 'visible' });
  await checkSidebarAlignment();
  const animationName = await spinner.evaluate((el) => getComputedStyle(el).animationName);
  assert.notEqual(animationName, 'none', 'spinner must have an active CSS rotation animation');

  // 3. Running -> still spinning.
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'running', updated_at: 1700000011 } });
  await page.waitForTimeout(50);
  assert.equal(await tabIcon.getAttribute('data-acp-working'), 'true');
  assert.equal(await spinner.count(), 1);

  // 4. Waiting permission -> stops spinning until approved.
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'waiting_permission', pending_permissions_count: 1, updated_at: 1700000012 } });
  await approval.waitFor({ state: 'visible' });
  await spinner.waitFor({ state: 'detached' });
  assert.equal(await approval.getAttribute('title'), 'Needs approval');
  assert.equal(await sidebarIcon.getAttribute('data-acp-tab-attention'), 'approval');
  assert.equal(await sidebarIcon.getAttribute('data-acp-working'), 'false');
  assert.equal(await tabIcon.getAttribute('data-acp-working'), 'false');

  await checkSidebarAlignment();

  // 5. Resumed running -> spins again.
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'running', pending_permissions_count: 0, updated_at: 1700000013 } });
  await spinner.waitFor({ state: 'visible' });
  assert.equal(await approval.count(), 0);

  // 6. Active tab completes -> spinner stops + success toast appears (no redundant View button).
  sendAcp({ kind: 'turn_finished', session_id: 'sess-tab-status', turn_id: 't1', stop_reason: 'end_turn', error: null });
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'idle', updated_at: 1700000014 } });
  await spinner.waitFor({ state: 'detached' });
  assert.equal(await tabIcon.getAttribute('data-acp-working'), 'false');
  const activeToast = page.locator('[data-sonner-toast]').filter({ hasText: '"Analysis Run" finished its task' });
  await activeToast.first().waitFor({ state: 'visible' });
  assert.equal(await activeToast.first().getByRole('button', { name: 'View' }).count(), 0, 'active tab toast should not show redundant View button');

  // Wait for active toast to be dismissed or ignore by matching fresh toast on background completion.
  const acpWorkspaceTab = page.locator('[role="tab"]').filter({ hasText: 'External ACP' });
  await acpWorkspaceTab.click();
  assert.equal(await tab.getAttribute('aria-selected'), 'false');

  // 7. Background tab runs and completes -> tab spins in background, toast has View action that focuses tab.
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'running', updated_at: 1700000020 } });
  await spinner.waitFor({ state: 'visible' });
  sendAcp({
    kind: 'permission_requested',
    session_id: sessionSummary.id,
    permission: {
      request_id: 'ask-t2',
      session_id: sessionSummary.id,
      turn_id: 't2',
      title: 'Continue?',
      locations: [],
      options: [],
      kind: 'question',
      created_at: 1700000020,
      question: { fields: [{ key: 'answer', label: 'Continue?', kind: 'string', choices: [], required: true }] },
    },
  });
  await question.waitFor({ state: 'visible' });
  assert.equal(await sidebarIcon.getAttribute('data-acp-tab-attention'), 'question');
  assert.equal(await question.getAttribute('title'), 'Waiting for your answer');
  assert.equal(await spinner.count(), 0);
  assert.equal(await tab.getAttribute('aria-selected'), 'false');
  sendAcp({ kind: 'question_resolved', session_id: sessionSummary.id, request_id: 'ask-t2' });
  await question.waitFor({ state: 'detached' });
  await spinner.waitFor({ state: 'visible' });
  sendAcp({ kind: 'turn_finished', session_id: 'sess-tab-status', turn_id: 't2', stop_reason: 'end_turn', error: null });
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'idle', updated_at: 1700000021 } });
  await spinner.waitFor({ state: 'detached' });
  const bgViewBtn = page.locator('[data-sonner-toast]').getByRole('button', { name: 'View' }).last();
  await bgViewBtn.waitFor({ state: 'visible' });
  await bgViewBtn.press('Enter');
  assert.equal(await tab.getAttribute('aria-selected'), 'true', 'clicking toast View must activate the ACP tab');

  // 8. Queued turn drains without premature toast; final turn triggers toast.
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'running', updated_at: 1700000030 } });
  sendAcp({
    kind: 'queue_updated',
    session_id: 'sess-tab-status',
    queued_prompts: [{ id: 't4', text: 'Follow up', created_at: 1700000030 }],
  });
  await spinner.waitFor({ state: 'visible' });
  const toastCountBeforeQueue = await page.locator('[data-sonner-toast]').count();
  sendAcp({ kind: 'turn_finished', session_id: 'sess-tab-status', turn_id: 't3', stop_reason: 'end_turn', error: null });
  sendAcp({ kind: 'queue_updated', session_id: 'sess-tab-status', queued_prompts: [] });
  sendAcp({
    kind: 'session_event',
    session_id: 'sess-tab-status',
    event: { seq: 10, session_id: 'sess-tab-status', turn_id: 't4', kind: 'user_prompt', payload: { text: 'Follow up' }, created_at: 1700000031 },
  });
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'running', updated_at: 1700000031 } });
  await page.waitForTimeout(200);
  assert.equal(await tabIcon.getAttribute('data-acp-working'), 'true');
  assert.ok(
    (await page.locator('[data-sonner-toast]').count()) <= toastCountBeforeQueue,
    'queued intermediate turn must not trigger a premature completion toast',
  );

  sendAcp({ kind: 'turn_finished', session_id: 'sess-tab-status', turn_id: 't4', stop_reason: 'end_turn', error: null });
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'idle', updated_at: 1700000032 } });
  await spinner.waitFor({ state: 'detached' });
  await page.locator('[data-sonner-toast]').filter({ hasText: '"Analysis Run" finished its task' }).last().waitFor({ state: 'visible' });

  // 9. Cancelled turn -> stops spinning, no completion or error toast.
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'running', updated_at: 1700000040 } });
  await spinner.waitFor({ state: 'visible' });
  const toastsBeforeCancel = await page.locator('[data-sonner-toast]').count();
  sendAcp({ kind: 'turn_finished', session_id: 'sess-tab-status', turn_id: 't5', stop_reason: 'cancelled', error: null });
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'idle', updated_at: 1700000041 } });
  await spinner.waitFor({ state: 'detached' });
  await page.waitForTimeout(200);
  assert.ok(
    (await page.locator('[data-sonner-toast]').count()) <= toastsBeforeCancel,
    'cancelled turn must not fire a completion toast',
  );

  // 10. Failed turn -> stops spinning and fires an error toast.
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'running', updated_at: 1700000050 } });
  await spinner.waitFor({ state: 'visible' });
  sendAcp({
    kind: 'turn_finished',
    session_id: 'sess-tab-status',
    turn_id: 't6',
    stop_reason: 'error',
    error: 'Process exited unexpectedly',
  });
  sendAcp({ kind: 'session_updated', session: { ...sessionSummary, status: 'error', last_error: 'Process exited unexpectedly', updated_at: 1700000051 } });
  await spinner.waitFor({ state: 'detached' });
  const errorToast = page.locator('[data-sonner-toast]').filter({ hasText: '"Analysis Run" task failed' });
  await errorToast.first().waitFor({ state: 'visible' });
  await errorToast.first().getByText('Process exited unexpectedly').waitFor({ state: 'visible' });

  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
  console.log('acp-tab-status-toast: PASS');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  mock.close();
}

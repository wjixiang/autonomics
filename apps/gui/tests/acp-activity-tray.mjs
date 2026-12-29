// End-to-end Playwright test verifying the StatusBar Agent Activity Tray (Option A):
//   1. While staying in a non-ACP view (Bibliography), the StatusBar trigger shows
//      live counts for running agents and pending approvals without switching tabs.
//   2. Opening the popover displays Needs Attention (with inline AcpPermissionGate),
//      Running (with plan progress, current step, latest tool call, and quiet warning),
//      and Completed (unread) sections.
//   3. Approving a pending permission inline inside the popover resolves it over HTTP
//      without leaving the current view.
//   4. Live SSE updates (`plan_updated`, `tool_call`, `turn_finished`) update progress
//      for unopened background sessions, record persistent unread completions, and
//      clearing unread via Mark Read updates the StatusBar pill immediately.
// Run with: node tests/acp-activity-tray.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';

const MOCK_PORT = 14419;
const VITE_PORT = 1459;
const origin = `http://127.0.0.1:${VITE_PORT}`;

const now = Date.now();

const snapshot = {
  last_seq: 0,
  agents: [],
  contexts: {},
  display_settings: { collapse_thinking: false, collapse_tool_calls: false, collapse_tool_results: false },
};

const sessionA = {
  id: 'sess-algo-a',
  harness_id: 'h-fh',
  harness_name: 'Freehand',
  title: 'Agent A · Algo A Benchmark',
  cwd: '/workspace/bench-a',
  additional_dirs: [],
  external_session_id: 'ext-a',
  permission_mode: 'ask',
  attach_mcp: true,
  mcp_access: 'curate',
  mcp_attached: true,
  status: 'running',
  live: true,
  pending_permissions_count: 0,
  last_error: null,
  activity: {
    turn_started_at: now - 45_000,
    last_activity_at: now - 3_000,
    plan_total: 3,
    plan_completed: 1,
    current_step: 'Evaluate Algorithm A on fold 2',
    last_tool_title: 'pytest bench_algo_a.py',
    last_tool_kind: 'execute',
    last_tool_status: 'in_progress',
    last_message_preview: null,
    pending_question_count: 0,
    pending_attention_title: null,
  },
  created_at: now - 60_000,
  updated_at: now - 3_000,
};

const permB = {
  request_id: 'perm-b-1',
  session_id: 'sess-algo-b',
  turn_id: 'turn-b-1',
  tool_call_id: 'tc-b-1',
  title: 'Run GPU benchmark for Algorithm B',
  kind: 'execute',
  locations: [],
  raw_input: { command: 'python run_algo_b.py --gpu', cwd: '/workspace/bench-b' },
  options: [
    { option_id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { option_id: 'reject-once', name: 'Reject', kind: 'reject_once' },
  ],
  created_at: now - 25_000,
};

const sessionB = {
  id: 'sess-algo-b',
  harness_id: 'h-fh',
  harness_name: 'Freehand',
  title: 'Agent B · Algo B Benchmark',
  cwd: '/workspace/bench-b',
  additional_dirs: [],
  external_session_id: 'ext-b',
  permission_mode: 'ask',
  attach_mcp: true,
  mcp_access: 'curate',
  mcp_attached: true,
  status: 'waiting_permission',
  live: true,
  pending_permissions_count: 1,
  last_error: null,
  activity: {
    turn_started_at: now - 80_000,
    last_activity_at: now - 25_000,
    plan_total: 2,
    plan_completed: 0,
    current_step: 'Run Algorithm B benchmark',
    last_tool_title: null,
    last_tool_kind: null,
    last_tool_status: null,
    last_message_preview: null,
    pending_question_count: 0,
    pending_attention_title: permB.title,
  },
  created_at: now - 90_000,
  updated_at: now - 25_000,
};

const sessionC = {
  id: 'sess-algo-c',
  harness_id: 'h-fh',
  harness_name: 'Freehand',
  title: 'Agent C · Algo C Benchmark',
  cwd: '/workspace/bench-c',
  additional_dirs: [],
  external_session_id: 'ext-c',
  permission_mode: 'ask',
  attach_mcp: true,
  mcp_access: 'curate',
  mcp_attached: true,
  status: 'running',
  live: true,
  pending_permissions_count: 0,
  last_error: null,
  activity: {
    turn_started_at: now - 180_000,
    last_activity_at: now - 125_000,
    plan_total: 0,
    plan_completed: 0,
    current_step: null,
    last_tool_title: 'python train_algo_c.py',
    last_tool_kind: 'execute',
    last_tool_status: 'in_progress',
    last_message_preview: null,
    pending_question_count: 0,
    pending_attention_title: null,
  },
  created_at: now - 190_000,
  updated_at: now - 125_000,
};

const sessions = [sessionA, sessionB, sessionC];
const resolvedPermissions = [];

let nextFrameId = 1;
let pushFrame = null;
const buffered = [];
const sendAcp = (data) => {
  const frame = { id: nextFrameId++, event: 'acp', data };
  if (pushFrame) pushFrame(frame);
  else buffered.push(frame);
};

const mock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://mock');
  const path = decodeURIComponent(url.pathname);
  const json = (body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (path === '/api/session') return json({});
  if (path === '/api/v1/state') return json(snapshot);
  if (path === '/api/v1/bib/collections/changes') return json({ revision: 0 });
  if (path.startsWith('/api/v1/bib/')) {
    return json({ collections: [], articles: [], sources: [], rules: [], items: [], total: 0 });
  }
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
        mcp_access: 'curate',
        enabled: true,
        created_at: now - 200_000,
        updated_at: now - 200_000,
      },
    ]);
  }
  if (path === '/api/v1/acp/sessions') return json(sessions);

  if (path === '/api/v1/acp/sessions/sess-algo-b' && req.method === 'GET') {
    return json({
      ...sessionB,
      agent_info: { name: 'freehand', title: 'Freehand', version: '0.1.5' },
      capabilities: { load_session: true, mcp_http: true },
      config_options: [],
      modes: null,
      models: null,
      available_commands: [],
      plan: [],
      usage: null,
      pending_permissions: sessionB.pending_permissions_count > 0 ? [permB] : [],
      queued_prompts: [],
      stderr: [],
      events: [],
    });
  }

  const permMatch = path.match(/^\/api\/v1\/acp\/sessions\/([^/]+)\/permissions\/([^/]+)$/);
  if (permMatch && req.method === 'POST') {
    const [, sid, reqId] = permMatch;
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      resolvedPermissions.push({ sid, reqId, decision: JSON.parse(body || '{}') });
      sessionB.pending_permissions_count = 0;
      sessionB.status = 'running';
      sessionB.activity = {
        ...sessionB.activity,
        pending_attention_title: null,
        last_activity_at: Date.now(),
        last_tool_title: 'python run_algo_b.py --gpu',
      };
      sendAcp({
        kind: 'permission_resolved',
        session_id: sid,
        request_id: reqId,
        decision: { outcome: 'selected', option_id: 'allow-once' },
        auto_approved: false,
      });
      sendAcp({ kind: 'session_updated', session: { ...sessionB } });
      json({ ok: true });
    });
    return;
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
const pageErrors = [];
try {
  await new Promise((resolve) => mock.listen(MOCK_PORT, '127.0.0.1', resolve));
  for (let attempt = 0; ; attempt += 1) {
    if (server.exitCode !== null || attempt > 200) throw new Error(`Vite failed: ${output}`);
    if (output.includes(origin)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  browser = await chromium.launch({
    executablePath:
      process.env.PDF_TEST_CHROMIUM ||
      (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined),
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(15000);
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
    console.error('PAGE ERROR:', err.stack);
  });

  await page.addInitScript(() => {
    localStorage.setItem('autonomics.lang', 'en');
    window.soundCount = 0;
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (...args) {
      window.soundCount++;
      return start.apply(this, args);
    };
  });

  await page.goto(origin, { waitUntil: 'domcontentloaded' });

  // 1. Stay on Bibliography (non-ACP view) and verify StatusBar trigger shows live counts.
  const trigger = page.getByTestId('acp-activity-trigger');
  await trigger.waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="acp-activity-trigger"]');
    return el?.getAttribute('data-has-attention') === 'true' && el?.getAttribute('data-running-count') === '2';
  });
  const initialTriggerText = await trigger.textContent();
  assert.match(initialTriggerText, /1 needs input/, `Expected attention chip, got: ${initialTriggerText}`);
  assert.match(initialTriggerText, /2 running/, `Expected running chip, got: ${initialTriggerText}`);

  // 2. Open the popover and check Needs Attention + Running cards (including plan, tool, quiet indicator).
  await trigger.click();
  const popover = page.getByTestId('acp-activity-popover');
  await popover.waitFor({ state: 'visible' });

  const cardB = popover.locator('[data-acp-activity-card="sess-algo-b"]');
  await cardB.waitFor({ state: 'visible' });
  await cardB.locator('[data-acp-permission-gate="perm-b-1"]').waitFor({ state: 'visible' });
  assert.match(await cardB.textContent(), /python run_algo_b\.py --gpu/);

  const cardA = popover.locator('[data-acp-activity-card="sess-algo-a"]');
  const textA = await cardA.textContent();
  assert.match(textA, /Evaluate Algorithm A on fold 2/);
  assert.match(textA, /1\/3/);
  assert.match(textA, /pytest bench_algo_a\.py/);

  const cardC = popover.locator('[data-acp-activity-card="sess-algo-c"]');
  const textC = await cardC.textContent();
  assert.match(textC, /python train_algo_c\.py/);
  assert.match(textC, /Quiet for 2m/);

  // 3. Approve Agent B inline right inside the popover without leaving Bibliography.
  await cardB.getByRole('button', { name: 'Allow once' }).click();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="acp-activity-trigger"]');
    return el?.getAttribute('data-has-attention') === null && el?.getAttribute('data-running-count') === '3';
  });
  assert.equal(resolvedPermissions.length, 1);
  assert.equal(resolvedPermissions[0].sid, 'sess-algo-b');
  assert.equal(resolvedPermissions[0].reqId, 'perm-b-1');

  // 4. Push live SSE plan + tool updates and then completion for unopened Agent A.
  sendAcp({
    kind: 'plan_updated',
    session_id: 'sess-algo-a',
    entries: [
      { content: 'Load data', status: 'completed' },
      { content: 'Evaluate Algorithm A on fold 2', status: 'completed' },
      { content: 'Summarize metrics', status: 'in_progress' },
    ],
  });
  sendAcp({
    kind: 'tool_call',
    session_id: 'sess-algo-a',
    turn_id: 'turn-a-1',
    tool_call: { toolCallId: 'tc-a-2', title: 'python summarize_a.py', kind: 'execute', status: 'in_progress' },
  });
  await page.waitForFunction(() => {
    const card = document.querySelector('[data-acp-activity-card="sess-algo-a"]');
    return card?.textContent?.includes('Summarize metrics') && card?.textContent?.includes('2/3') && card?.textContent?.includes('python summarize_a.py');
  });

  // Complete Agent A in the background.
  sessionA.status = 'idle';
  sessionA.activity = {
    ...sessionA.activity,
    plan_completed: 3,
    current_step: null,
    last_message_preview: 'Algorithm A reached 0.94 AUROC across 5 folds.',
    last_activity_at: Date.now(),
  };
  sendAcp({ kind: 'turn_finished', session_id: 'sess-algo-a', turn_id: 'turn-a-1', stop_reason: 'end_turn', error: null });
  sendAcp({ kind: 'session_updated', session: { ...sessionA } });

  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="acp-activity-trigger"]');
    return el?.getAttribute('data-running-count') === '2' && el?.getAttribute('data-unread-count') === '1';
  });

  const unreadCardA = popover.locator('[data-acp-activity-card="sess-algo-a"][data-acp-activity-group="unread"]');
  await unreadCardA.waitFor({ state: 'visible' });
  assert.match(await unreadCardA.textContent(), /Algorithm A reached 0\.94 AUROC/);

  assert.equal(await page.evaluate(() => window.soundCount), 1);

  // 5. Mark read clears unread count without opening the ACP tab.
  await unreadCardA.getByRole('button', { name: 'Mark read' }).click();
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="acp-activity-trigger"]');
    return el?.getAttribute('data-unread-count') === '0';
  });

  const finish = (turn_id, stop_reason) => sendAcp({
    kind: 'turn_finished', session_id: sessionA.id, turn_id, stop_reason, error: null,
  });
  finish('turn-a-1', 'end_turn');
  finish('turn-a-2', 'cancelled');
  finish('turn-a-3', 'error');
  await unreadCardA.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => window.soundCount), 2);
  await page.evaluate(() => localStorage.setItem('autonomics.completionSound', 'off'));
  await unreadCardA.getByRole('button', { name: 'Mark read' }).click();
  await unreadCardA.waitFor({ state: 'hidden' });
  finish('turn-a-4', 'end_turn');
  await unreadCardA.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => window.soundCount), 2);
  const request = (request_id, question) => sendAcp({
    kind: 'permission_requested', session_id: sessionB.id,
    permission: { ...permB, request_id, question },
  });
  request('new-permission');
  request('new-permission');
  request('new-question', { fields: [
    { key: 'input', label: 'Which file?', kind: 'string', choices: [], required: true },
  ] });
  await page.waitForFunction(() => window.soundCount >= 4);
  assert.equal(await page.evaluate(() => window.soundCount), 4);
  await page.evaluate(() => {
    localStorage.setItem('autonomics.attentionSound', 'off');
    localStorage.setItem('autonomics.failureSound', 'off');
    localStorage.setItem('autonomics.completionSound', 'low');
  });
  await unreadCardA.getByRole('button', { name: 'Mark read' }).click();
  await unreadCardA.waitFor({ state: 'hidden' });
  request('muted-permission');
  finish('turn-a-5', 'error');
  await unreadCardA.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => window.soundCount), 4);
  await unreadCardA.getByRole('button', { name: 'Mark read' }).click();
  await unreadCardA.waitFor({ state: 'hidden' });
  finish('turn-a-6', 'end_turn');
  await unreadCardA.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => window.soundCount), 5);
  await page.evaluate(() => {
    localStorage.removeItem('autonomics.attentionSound');
    localStorage.removeItem('autonomics.failureSound');
    localStorage.setItem('autonomics.agentSoundsEnabled', 'false');
  });
  await unreadCardA.getByRole('button', { name: 'Mark read' }).click();
  await unreadCardA.waitFor({ state: 'hidden' });
  request('globally-muted-permission');
  finish('turn-a-7', 'error');
  await unreadCardA.waitFor({ state: 'visible' });
  await unreadCardA.getByRole('button', { name: 'Mark read' }).click();
  await unreadCardA.waitFor({ state: 'hidden' });
  finish('turn-a-8', 'end_turn');
  await unreadCardA.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => window.soundCount), 5);
  assert.deepEqual(pageErrors, []);
  console.log('PASS: acp-activity-tray');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  mock.close();
}

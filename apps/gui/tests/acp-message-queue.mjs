// End-to-end Playwright test verifying ACP message queueing while a turn is active:
//   1. While an ACP turn is running/streaming, typing a follow-up switches the
//      primary action from Cancel to Send. Click and Ctrl+Enter both submit.
//   2. Submitted prompts show in `QueuedMessages` ("发送中…" -> "已排队 · 等待 Agent 接收")
//      above the composer, matching built-in agent behavior.
//   3. As each turn completes and `queue_updated` + `user_prompt` SSE frames arrive,
//      queued messages drain in FIFO order into the transcript.
//   4. A failed queued prompt is removed from the queue and restores the draft.
// Run with: node tests/acp-message-queue.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';

const MOCK_PORT = 14396;
const VITE_PORT = 1448;
const origin = `http://127.0.0.1:${VITE_PORT}`;

const snapshot = {
  last_seq: 0,
  agents: [],
  contexts: {},
  display_settings: { collapse_thinking: false, collapse_tool_calls: false, collapse_tool_results: false },
};

const sessionSummary = {
  id: 'sess-queue',
  harness_id: 'h-fh',
  harness_name: 'Freehand',
  title: 'Queue Check',
  cwd: '/workspace',
  additional_dirs: [],
  external_session_id: 'fh-q1',
  permission_mode: 'ask',
  attach_mcp: true,
  mcp_attached: false,
  status: 'running',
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
    { seq: 1, session_id: 'sess-queue', turn_id: 't1', kind: 'user_prompt', payload: { text: 'Initial running prompt' }, created_at: 1700000001 },
  ],
};

let pushFrame = null;
const buffered = [];
let nextFrameId = 1;
const sendFrame = (frame) => {
  const stamped = { ...frame, id: frame.id ?? nextFrameId++ };
  if (pushFrame) pushFrame(stamped);
  else buffered.push(stamped);
};

let releasePrompt = null;
let releaseSteer = null;
let failNextPrompt = false;
let nextTurnSeq = 2;
const receivedPrompts = [];
const queueOps = [];

const mock = http.createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://mock').pathname);
  const json = (body, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (path === '/api/session') return json({});
  if (path === '/api/v1/state') return json(snapshot);
  if (path === '/api/v1/bib/collections/changes') return json({ revision: 0 });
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
  if (path === '/api/v1/acp/sessions/sess-queue') return json(sessionDetail);
  if (path === '/api/v1/acp/sessions/sess-queue/mcp') {
    return json({ servers: [], running: true, restart_recommended: false });
  }
  if (path === '/api/v1/acp/sessions/sess-queue/prompt' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      if (failNextPrompt) {
        failNextPrompt = false;
        return json({ error: 'Queue send failed for test' }, 500);
      }
      const turnId = `t${nextTurnSeq++}`;
      receivedPrompts.push({ turnId, text: parsed.text });
      const complete = () => {
        sessionDetail.queued_prompts.push({
          id: turnId, text: parsed.text, created_at: Date.now(), scheduled_at: parsed.scheduled_at,
        });
        sendFrame({
          event: 'acp',
          data: {
            kind: 'queue_updated',
            session_id: 'sess-queue',
            queued_prompts: [...sessionDetail.queued_prompts],
          },
        });
        json({ turn_id: turnId, queued: true }, 202);
      };
      if (releasePrompt === 'hold') {
        releasePrompt = complete;
      } else {
        complete();
      }
    });
    return;
  }
  if (path === '/api/v1/acp/sessions/sess-queue/queue/reorder' && req.method === 'PUT') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const { ids } = JSON.parse(body || '{}');
      queueOps.push({ op: 'reorder', ids });
      const byId = new Map(sessionDetail.queued_prompts.map((item) => [item.id, item]));
      const next = [];
      for (const id of ids) {
        if (byId.has(id)) {
          next.push(byId.get(id));
          byId.delete(id);
        }
      }
      for (const leftover of byId.values()) next.push(leftover);
      sessionDetail.queued_prompts = next;
      sendFrame({
        event: 'acp',
        data: { kind: 'queue_updated', session_id: 'sess-queue', queued_prompts: [...next] },
      });
      json(next);
    });
    return;
  }
  const steerMatch = path.match(/^\/api\/v1\/acp\/sessions\/sess-queue\/queue\/([^/]+)\/steer$/);
  if (steerMatch && req.method === 'POST') {
    const turnId = steerMatch[1];
    queueOps.push({ op: 'steer', turnId });
    const target = sessionDetail.queued_prompts.find((item) => item.id === turnId);
    if (!target) return json({ error: 'not found' }, 404);
    sessionDetail.queued_prompts = [
      target,
      ...sessionDetail.queued_prompts.filter((item) => item.id !== turnId),
    ];
    sendFrame({
      event: 'acp',
      data: { kind: 'queue_updated', session_id: 'sess-queue', queued_prompts: [...sessionDetail.queued_prompts] },
    });
    const promotedQueue = sessionDetail.queued_prompts;
    releaseSteer = () => json(promotedQueue);
    return;
  }
  const itemMatch = path.match(/^\/api\/v1\/acp\/sessions\/sess-queue\/queue\/([^/]+)$/);
  if (itemMatch && req.method === 'PATCH') {
    const turnId = itemMatch[1];
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const { text } = JSON.parse(body || '{}');
      queueOps.push({ op: 'edit', turnId, text });
      sessionDetail.queued_prompts = sessionDetail.queued_prompts.map((item) =>
        item.id === turnId ? { ...item, text } : item,
      );
      sendFrame({
        event: 'acp',
        data: { kind: 'queue_updated', session_id: 'sess-queue', queued_prompts: [...sessionDetail.queued_prompts] },
      });
      json(sessionDetail.queued_prompts);
    });
    return;
  }
  if (itemMatch && req.method === 'DELETE') {
    const turnId = itemMatch[1];
    queueOps.push({ op: 'delete', turnId });
    sessionDetail.queued_prompts = sessionDetail.queued_prompts.filter((item) => item.id !== turnId);
    sendFrame({
      event: 'acp',
      data: { kind: 'queue_updated', session_id: 'sess-queue', queued_prompts: [...sessionDetail.queued_prompts] },
    });
    return json(sessionDetail.queued_prompts);
  }
  if (path === '/api/v1/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    pushFrame = (frame) => res.write(`id: ${frame.id}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
    while (buffered.length) pushFrame(buffered.shift());
    req.on('close', () => { pushFrame = null; });
    return;
  }
  json({ error: 'not mocked' }, 404);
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
    if (server.exitCode !== null || attempt > 120) throw new Error(`Vite failed: ${output}`);
    if (output.includes(origin)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const executablePath =
    process.env.PDF_TEST_CHROMIUM ||
    (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.locator('main[data-workbench]').waitFor();

  // Open the running ACP session from the sidebar.
  await page.locator('nav').first().getByRole('button', { name: '外部 ACP', exact: true }).click();
  await page.locator('[data-acp-sidebar-tab="list"]').click();
  await page.getByText('Queue Check').first().click();

  const sessionPane = page.locator('[data-acp-session="sess-queue"]');
  await sessionPane.waitFor({ state: 'visible' });
  const composer = sessionPane.getByPlaceholder('输入消息…');
  await composer.waitFor({ state: 'visible' });

  // Wait for SSE and emit a live streaming chunk so turn 1 is actively streaming.
  for (let i = 0; i < 60 && !pushFrame; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(pushFrame, 'SSE stream connected');

  sendFrame({
    event: 'acp',
    data: { kind: 'message_chunk', session_id: 'sess-queue', turn_id: 't1', text: 'Working on turn 1...' },
  });
  await sessionPane.getByText('Working on turn 1...').waitFor({ state: 'visible' });

  // Empty draft while running: cancel button visible, send button hidden.
  const cancelBtn = sessionPane.getByRole('button', { name: '终止', exact: true });
  await cancelBtn.waitFor({ state: 'visible' });
  assert.equal(await sessionPane.getByRole('button', { name: '发送', exact: true }).count(), 0);

  // Typing a follow-up switches the primary action to Send. Hold the POST
  // so we verify the optimistic "发送中…" state before server acknowledgement.
  releasePrompt = 'hold';
  await composer.fill('Follow-up one');
  const sendBtn = sessionPane.getByRole('button', { name: '发送', exact: true });
  await sendBtn.waitFor({ state: 'visible' });
  assert.equal(await cancelBtn.count(), 0);

  const queue = sessionPane.getByRole('region', { name: '待处理消息' });
  await sendBtn.click();
  assert.equal(await composer.getAttribute('data-composer-value'), '', 'draft clears immediately on queue submit');
  await cancelBtn.waitFor({ state: 'visible' });
  assert.equal(await sendBtn.count(), 0);
  await queue.getByText('Follow-up one', { exact: true }).waitFor({ state: 'visible' });
  await queue.getByText('发送中…').waitFor({ state: 'visible' });

  // Release the HTTP response -> transitions cleanly to queued.
  for (let i = 0; i < 60 && typeof releasePrompt !== 'function'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(typeof releasePrompt, 'function', 'POST reached mock server');
  releasePrompt();
  releasePrompt = null;
  await queue.locator('[data-queued-message-state="queued"]').getByText('Follow-up one').waitFor({ state: 'visible' });
  assert.equal(await queue.getByText('发送中…').count(), 0);

  // Queue a second and third follow-up using Ctrl+Enter while turn 1 is still streaming.
  await composer.fill('Follow-up two');
  await composer.press('Control+Enter');
  await composer.fill('Follow-up three');
  await composer.press('Control+Enter');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-acp-session="sess-queue"] [aria-label="待处理消息"] ol > li[data-queued-message-state="queued"]').length === 3,
  );
  assert.deepEqual(
    receivedPrompts.map((p) => p.text),
    ['Follow-up one', 'Follow-up two', 'Follow-up three'],
  );

  // 1) Edit the first queued message inline.
  const firstRow = queue.locator('ol > li').nth(0);
  await firstRow.hover();
  await firstRow.getByRole('button', { name: '编辑这条消息' }).click();
  const editInput = firstRow.locator('[data-queued-edit-input]');
  await editInput.waitFor({ state: 'visible' });
  await editInput.fill('Follow-up one edited');
  await editInput.press('Enter');
  await firstRow.getByText('Follow-up one edited', { exact: true }).waitFor({ state: 'visible' });

  // 2) Delete the third queued message.
  const thirdRow = queue.locator('ol > li').nth(2);
  await thirdRow.hover();
  await thirdRow.getByRole('button', { name: '删除这条消息' }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('[data-acp-session="sess-queue"] [aria-label="待处理消息"] ol > li').length === 2,
  );

  // 3) Reorder: move the second item ("Follow-up two") up to position 0.
  const secondRow = queue.locator('ol > li').nth(1);
  await secondRow.hover();
  await secondRow.getByRole('button', { name: '上移' }).click();
  await page.waitForFunction(() => {
    const items = [...document.querySelectorAll('[data-acp-session="sess-queue"] [aria-label="待处理消息"] ol > li p')];
    return items.map((el) => el.textContent).join('|') === 'Follow-up two|Follow-up one edited';
  });

  // 4) Steer: click the visible Steer button on "Follow-up one edited" (index 1) -> moves to front.
  const steerRow = queue.locator('ol > li').nth(1);
  await steerRow.getByRole('button', { name: 'Steer' }).click();
  await page.waitForFunction(() => {
    const items = [...document.querySelectorAll('[data-acp-session="sess-queue"] [aria-label="待处理消息"] ol > li p')];
    return items.map((el) => el.textContent).join('|') === 'Follow-up one edited|Follow-up two';
  });
  assert.deepEqual(
    queueOps.map((entry) => entry.op),
    ['edit', 'delete', 'reorder', 'steer'],
  );

  // Turn 1 finishes and Turn 2 is promoted from the queue into the transcript.
  sessionDetail.queued_prompts = sessionDetail.queued_prompts.slice(1);
  sendFrame({
    event: 'acp',
    data: {
      kind: 'session_event',
      session_id: 'sess-queue',
      event: { seq: 2, session_id: 'sess-queue', turn_id: 't1', kind: 'assistant_message', payload: { text: 'Working on turn 1... done.' }, created_at: 1700000002 },
    },
  });
  sendFrame({
    event: 'acp',
    data: { kind: 'turn_finished', session_id: 'sess-queue', turn_id: 't1', stop_reason: 'end_turn', error: null },
  });
  sendFrame({
    event: 'acp',
    data: { kind: 'queue_updated', session_id: 'sess-queue', queued_prompts: [...sessionDetail.queued_prompts] },
  });
  sendFrame({
    event: 'acp',
    data: {
      kind: 'session_event',
      session_id: 'sess-queue',
      event: { seq: 3, session_id: 'sess-queue', turn_id: 't2', kind: 'user_prompt', payload: { text: 'Follow-up one edited' }, created_at: 1700000003 },
    },
  });

  await page.waitForFunction(
    () => document.querySelectorAll('[data-acp-session="sess-queue"] [aria-label="待处理消息"] ol > li').length === 1,
  );
  await sessionPane.locator('[data-queued-message-state="queued"]').getByText('Follow-up two').waitFor({ state: 'visible' });
  await sessionPane.getByText('Follow-up one edited', { exact: true }).waitFor({ state: 'visible' });

  // The HTTP response may still carry the promoted queue from before handoff.
  releaseSteer();
  await page.waitForFunction(async () => {
    const { getAcpState } = await import('/src/features/acp/acp-store.ts');
    return getAcpState().details['sess-queue']?.queued_prompts.some((item) => item.id === 't2');
  });
  // Wait for React to paint the queue after the store receives the response.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await queue.getByText('Follow-up one edited', { exact: true }).count(), 0);
  assert.equal(await queue.getByText('Follow-up two', { exact: true }).count(), 1);

  // Turn 2 finishes and Turn 3 is promoted -> queue drains completely.
  sessionDetail.queued_prompts = [];
  sendFrame({
    event: 'acp',
    data: { kind: 'turn_finished', session_id: 'sess-queue', turn_id: 't2', stop_reason: 'end_turn', error: null },
  });
  sendFrame({
    event: 'acp',
    data: { kind: 'queue_updated', session_id: 'sess-queue', queued_prompts: [] },
  });
  sendFrame({
    event: 'acp',
    data: {
      kind: 'session_event',
      session_id: 'sess-queue',
      event: { seq: 4, session_id: 'sess-queue', turn_id: 't3', kind: 'user_prompt', payload: { text: 'Follow-up two' }, created_at: 1700000004 },
    },
  });
  await queue.waitFor({ state: 'detached' });

  // Failed queued prompt removes itself from the queue and restores the draft.
  failNextPrompt = true;
  await composer.fill('Failed follow-up');
  await composer.press('Control+Enter');
  await sessionPane.getByText('Queue send failed for test', { exact: false }).waitFor({ state: 'visible' });
  assert.equal(await queue.count(), 0, 'failed prompt must not linger in queue');
  assert.equal(await composer.getAttribute('data-composer-value'), 'Failed follow-up', 'failed prompt restores draft');

  await composer.fill('Scheduled follow-up');
  const sendGroup = sessionPane.locator('[data-composer-send-group]');
  assert.equal(await sendGroup.locator('button[type="submit"]').count(), 1);
  await sendGroup.getByRole('button', { name: '定时发送', exact: true }).click();
  const scheduleDialog = page.getByRole('dialog', { name: '定时发送' });
  const timeInput = scheduleDialog.getByLabel('发送时间（本地时间）');
  await timeInput.fill('2000-01-01T10:00');
  await scheduleDialog.getByRole('button', { name: '定时发送', exact: true }).click();
  await scheduleDialog.getByRole('alert').getByText('请选择未来的发送时间。').waitFor();
  assert.equal(await composer.getAttribute('data-composer-value'), 'Scheduled follow-up');
  const localTime = await page.evaluate(() => {
    const future = new Date(Date.now() + 3_600_000);
    return new Date(future.getTime() - future.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  await timeInput.fill(localTime);
  await scheduleDialog.getByRole('button', { name: '定时发送', exact: true }).click();
  await scheduleDialog.waitFor({ state: 'hidden' });
  const scheduledRow = queue.locator('ol > li').filter({ hasText: 'Scheduled follow-up' });
  await scheduledRow.locator('time').waitFor({ state: 'visible' });
  const scheduledAt = await page.evaluate((value) => new Date(value).getTime(), localTime);
  assert.equal(sessionDetail.queued_prompts[0].scheduled_at, scheduledAt);
  assert.equal(await scheduledRow.locator('time').getAttribute('datetime'), new Date(scheduledAt).toISOString());
  assert.equal(await scheduledRow.getByRole('button', { name: 'Steer' }).count(), 0);
  assert.equal(await composer.getAttribute('data-composer-value'), '');

  const longPrompt = Array.from({ length: 20 }, (_, index) => `Long prompt line ${index + 1}`).join('\n');
  sendFrame({
    event: 'acp',
    data: {
      kind: 'session_event',
      session_id: 'sess-queue',
      event: { seq: 5, session_id: 'sess-queue', turn_id: 'long', kind: 'user_prompt', payload: { text: longPrompt }, created_at: 1700000005 },
    },
  });
  const expand = sessionPane.getByRole('button', { name: '展开全文', exact: true });
  await expand.waitFor({ state: 'visible' });
  assert.equal(await expand.count(), 1, 'short user messages have no expand button');
  assert.equal(await expand.getAttribute('aria-expanded'), 'false');
  const textId = await expand.getAttribute('aria-controls');
  const messageText = page.locator(`[id="${textId}"]`);
  const collapsedHeight = await messageText.evaluate((element) => element.clientHeight);
  await expand.click();
  const collapse = sessionPane.getByRole('button', { name: '收起消息', exact: true });
  assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
  assert.ok(await messageText.evaluate((element) => element.clientHeight) > collapsedHeight);
  await collapse.click();
  assert.equal(await messageText.evaluate((element) => element.clientHeight), collapsedHeight);

  assert.deepEqual(errors, []);
  console.log('acp-message-queue: all assertions passed');
} finally {
  await browser?.close();
  server.kill();
  mock.close();
}

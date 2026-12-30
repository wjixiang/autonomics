// Run with npm run test:composer-slash.
// Covers Orca-style slash command triggering, autocomplete, decoration & sending:
//   - ACP Session: dormant `GET /acp/sessions/{id}/commands?probe=true` discovery,
//     grouped Commands + Skills, exact-match ranking, zero-arg immediate send (`/compact`),
//     Tab/Enter completion + inline `.cm-composer-slash-cmd` pill + `.cm-composer-slash-hint`,
//     combining `/command` with live-rendered `[[wikilink]]`, and Codex `$` skill trigger
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';

const MOCK_PORT = 14396;
const origin = 'http://127.0.0.1:1426';

const neuralEntry = {
  id: 'entry-neural',
  title: '神经网络',
  content: '# 神经网络\n\n反向传播基础。',
  alias: [],
  tags: ['AI'],
  ctime: 1760000000,
  mtime: 1760000100,
};

const probedCommands = [
  {
    name: 'compact-all',
    kind: 'command',
    source: 'reported',
    invoke_prefix: '/',
    invoke_name: 'compact-all',
    description: 'Compact all branches',
    input_hint: null,
    builtin: false,
  },
  {
    name: 'compact',
    kind: 'command',
    source: 'reported',
    invoke_prefix: '/',
    invoke_name: 'compact',
    description: 'Compact conversation history',
    input_hint: null,
    builtin: true,
  },
  {
    name: 'review',
    kind: 'command',
    source: 'reported',
    invoke_prefix: '/',
    invoke_name: 'review',
    description: 'Review code or notes',
    input_hint: '<target>',
    builtin: false,
  },
  {
    name: 'probe',
    kind: 'skill',
    source: 'scanned',
    invoke_prefix: '/',
    invoke_name: 'skill:probe',
    description: 'Run probe skill',
    input_hint: 'instructions',
    builtin: false,
  },
  {
    name: 'rename',
    kind: 'command',
    source: 'reported',
    invoke_prefix: '/',
    invoke_name: 'rename',
    description: 'Rename the current session.',
    input_hint: 'new name',
    builtin: false,
  },
  {
    name: 'codex-skill',
    kind: 'skill',
    source: 'reported',
    invoke_prefix: '$',
    invoke_name: 'codex-skill',
    description: 'Codex dollar-prefixed skill',
    input_hint: null,
    builtin: false,
  },
];

const acpSession = {
  id: 'sess-1',
  harness_id: 'h1',
  harness_name: 'Claude Code',
  title: 'Slash Test Session',
  cwd: '/tmp/work',
  additional_dirs: [],
  permission_mode: 'ask',
  attach_mcp: false,
  mcp_access: 'read_only',
  mcp_attached: false,
  status: 'stopped',
  live: false,
  pending_permissions_count: 0,
  created_at: 1760000000,
  updated_at: 1760000000,
  config_options: [],
  available_commands: [],
  plan: [],
  pending_permissions: [],
  queued_prompts: [],
  stderr: [],
  events: [],
};

const snapshot = {
  last_seq: 0,
};

const stats = {
  acpCommandProbes: 0,
  acpPrompts: [],
  acpStarts: 0,
  acpRenames: [],
  sideQuestions: [],
};

const firstChunk = Promise.withResolvers();
const pendingQuestion = Promise.withResolvers();
const mock = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://mock');
  const path = decodeURIComponent(url.pathname);
  const json = (body, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (path === '/api/session') return json({});
  if (path === '/api/v1/state') return json(snapshot);
  if (path === '/api/v1/bib/collections/changes') return json({ revision: 0 });
  if (path === '/api/v1/config/wiki.preferences') return json({ namespace: 'wiki.preferences', restart_required: false, values: {} });
  if (path === '/api/v1/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(': connected\n\n');
    return;
  }

  if (path === '/api/v1/wiki/entries') {
    const title = url.searchParams.get('title');
    if (title !== null) {
      return json({ entries: title === neuralEntry.title ? [neuralEntry] : [] });
    }
    return json({ entries: [neuralEntry] });
  }
  if (path === `/api/v1/wiki/entries/${neuralEntry.id}`) return json(neuralEntry);

  if (path === '/api/v1/acp/presets') return json([]);
  if (path === '/api/v1/acp/harnesses') {
    return json([{ id: 'h1', name: 'Claude Code', preset: 'claude-code', command: 'claude', args: [], env: {}, env_remove: [], permission_mode: 'ask', attach_mcp: false, mcp_access: 'read_only', enabled: true, created_at: 1, updated_at: 1 }]);
  }
  if (path === '/api/v1/acp/sessions') return json([acpSession]);
  if (path === '/api/v1/acp/sessions/sess-1' && req.method === 'PATCH') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const patch = JSON.parse(body || '{}');
      stats.acpRenames.push(patch);
      if (typeof patch.title === 'string') acpSession.title = patch.title.trim();
      json(acpSession);
    });
    return;
  }
  if (path === '/api/v1/acp/sessions/sess-1') return json(acpSession);
  if (path === '/api/v1/acp/sessions/sess-1/start' && req.method === 'POST') {
    stats.acpStarts += 1;
    acpSession.live = true;
    acpSession.status = 'idle';
    return json(acpSession);
  }
  if (path === '/api/v1/acp/sessions/sess-1/commands') {
    if (url.searchParams.get('probe') === 'true') stats.acpCommandProbes += 1;
    acpSession.available_commands = probedCommands;
    return json(probedCommands);
  }
  if (path === '/api/v1/acp/sessions/sess-1/btw' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      stats.sideQuestions.push(JSON.parse(body));
      const answer = 'A **side answer**.' + '\n\nMore details.'.repeat(80);
      if (stats.sideQuestions.at(-1).question === 'Question while stopped?') {
        return json({ answer }); // Legacy gateway.
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (data) => `data: ${JSON.stringify(data)}\n\n`;
      if (stats.sideQuestions.at(-1).question === 'Cancel me') {
        res.write(': waiting\n\n');
        pendingQuestion.resolve(() => res.end(frame({ done: true })));
        return;
      }
      if (stats.sideQuestions.length === 1) {
        return res.end(frame({ delta: 'Partial answer' }) + frame({ error: 'Stream failed' }));
      }
      res.write(frame({ delta: '第一段' }));
      firstChunk.resolve(() => res.end(frame({ delta: '\n\n' + answer }) + frame({ done: true })));
    });
    return;
  }
  if (path === '/api/v1/acp/sessions/sess-1/prompt' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      stats.acpPrompts.push(JSON.parse(body));
      json({ turn_id: `turn-${stats.acpPrompts.length}`, queued: false });
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not mocked"}');
});

const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '1426', '--strictPort', '--bypass-lock'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, AUTONOMICS_HTTP_API_ADDR: `127.0.0.1:${MOCK_PORT}` },
});
let output = '';
server.stdout.on('data', (chunk) => { output += chunk; });
server.stderr.on('data', (chunk) => { output += chunk; });

let browser;
try {
  mock.listen(MOCK_PORT, '127.0.0.1');
  for (let attempt = 0; ; attempt++) {
    if (server.exitCode !== null || attempt > 600) throw new Error(`Vite failed: ${output}`);
    if (output.includes(origin)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const executablePath = process.env.PDF_TEST_CHROMIUM || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(origin);
  // External ACP session: dormant command discovery, ranking, send and Wiki links.
  await page.evaluate(async () => {
    const { openAcpSessionTab } = await import('/src/features/acp/acp-store.ts');
    openAcpSessionTab('sess-1', 'Slash Test Session');
  });
  const acpPane = page.locator('[data-acp-session="sess-1"]');
  const acpComposer = acpPane.locator('[data-composer-input]');
  await acpComposer.waitFor({ state: 'visible' });
  assert.equal(await acpPane.getByTestId('composer-slash-trigger').count(), 0, 'desktop toolbar has no slash command button');

  // Trigger `/` on dormant session -> probes commands and groups Commands + Skills
  await acpComposer.click();
  await acpComposer.pressSequentially('/');
  const acpMenu = acpPane.getByTestId('composer-slash-menu');
  await acpMenu.waitFor({ state: 'visible' });
  await acpMenu.locator('[data-slash-option="/compact"]').waitFor({ state: 'visible' });
  await acpMenu.locator('[data-slash-option="/skill:probe"]').waitFor({ state: 'visible' });
  assert.equal(stats.acpCommandProbes, 1, 'dormant ACP session lazily probed commands once');

  await acpMenu.locator('[data-slash-option="/btw"]').waitFor({ state: 'visible' });

  // Exact match `/compact` ranks ahead of `/compact-all`; clicking option completes `/compact ` without sending
  await acpComposer.pressSequentially('compact');
  const firstSelected = await acpMenu.locator('[aria-selected="true"]').getAttribute('data-slash-option');
  assert.equal(firstSelected, '/compact', 'exact match /compact must outrank /compact-all');
  await acpMenu.locator('[data-slash-option="/compact"]').click();
  await acpMenu.waitFor({ state: 'detached' });
  assert.equal(await acpComposer.getAttribute('data-composer-value'), '/compact ', 'clicking command option completes instead of sending');
  assert.equal(stats.acpPrompts.length, 0, 'clicking command option must not send prompt');
  await acpPane.getByRole('button', { name: '发送', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[data-acp-session="sess-1"] [data-composer-input]')?.getAttribute('data-composer-value') === '',
  );
  assert.equal(stats.acpPrompts.length, 1);
  assert.equal(stats.acpStarts, 0, "sending directly uses the prompt endpoint");
  assert.equal(stats.acpPrompts[0].text, '/compact');

  // Command with input_hint: Tab/Enter completes `/review `, highlights pill, shows ghost hint
  await acpComposer.pressSequentially('/rev');
  await acpMenu.waitFor({ state: 'visible' });
  await page.keyboard.press('Tab');
  await acpMenu.waitFor({ state: 'detached' });
  assert.equal(await acpComposer.getAttribute('data-composer-value'), '/review ');
  await acpComposer.locator('.cm-composer-slash-cmd[data-slash-command="review"]').waitFor({ state: 'visible' });
  await acpComposer.locator('.cm-composer-slash-hint').filter({ hasText: '<target>' }).waitFor({ state: 'visible' });

  // Combine `/review ` with a live-rendered Wiki `[[神经网络]]` link and send
  await acpComposer.pressSequentially('分析 [[神经网络]]');
  assert.equal(await acpComposer.locator('.cm-composer-slash-hint').count(), 0, 'ghost hint hides once args are typed');
  await acpComposer.locator('[data-wikilink="神经网络"].md-wikilink--resolved').waitFor({ state: 'visible' });
  await acpComposer.locator('.cm-composer-slash-cmd[data-slash-command="review"]').waitFor({ state: 'visible' });
  await acpComposer.press('Control+Enter');
  await page.waitForFunction(
    () => document.querySelector('[data-acp-session="sess-1"] [data-composer-input]')?.getAttribute('data-composer-value') === '',
  );
  assert.equal(stats.acpPrompts.length, 2);
  assert.equal(stats.acpPrompts[1].text, '/review 分析 [[神经网络]]');

  // Codex `$` trigger filters strictly to `$`-prefixed skills
  await acpComposer.pressSequentially('$cod');
  await acpMenu.waitFor({ state: 'visible' });
  assert.equal(await acpMenu.locator('[role="option"]').count(), 1);
  await acpMenu.locator('[data-slash-option="$codex-skill"]').waitFor({ state: 'visible' });
  await page.keyboard.press('Enter');
  await acpMenu.waitFor({ state: 'detached' });
  await acpComposer.pressSequentially('检查公式');
  await acpComposer.press('Control+Enter');
  await page.waitForFunction(
    () => document.querySelector('[data-acp-session="sess-1"] [data-composer-input]')?.getAttribute('data-composer-value') === '',
  );
  assert.equal(stats.acpPrompts.length, 3);
  assert.equal(stats.acpPrompts[2].text, '$codex-skill 检查公式');

  // `/rename <title>` is a local ACP session command even when the harness
  // (like Codex) advertises its own `rename` command: the picker shows a single
  // `/rename` entry, and submitting PATCHes the title without sending a prompt
  // to the external harness — including while the session is stopped or running.
  await acpComposer.pressSequentially('/ren');
  await acpMenu.waitFor({ state: 'visible' });
  assert.equal(await acpMenu.locator('[role="option"]').count(), 1, 'harness rename must not duplicate local /rename');
  await acpMenu.locator('[data-slash-option="/rename"]').click();
  await acpMenu.waitFor({ state: 'detached' });
  assert.equal(await acpComposer.getAttribute('data-composer-value'), '/rename ');
  await acpComposer.pressSequentially('Renamed ACP chat');
  await acpComposer.press('Control+Enter');
  await page.waitForFunction(
    () => document.querySelector('[data-acp-session="sess-1"] [data-composer-input]')?.getAttribute('data-composer-value') === '',
  );
  assert.deepEqual(stats.acpRenames, [{ title: 'Renamed ACP chat' }]);
  assert.equal(stats.acpPrompts.length, 3, '/rename must not be sent to the harness');
  await acpPane.getByText('Renamed ACP chat', { exact: true }).first().waitFor({ state: 'visible' });

  // `/rename` also works independently while the session is stopped or running.
  for (const { live, status, title } of [
    { live: false, status: 'stopped', title: 'Renamed while stopped' },
    { live: true, status: 'running', title: 'Renamed while running' },
  ]) {
    await page.evaluate(async (detail) => {
      const { cacheAcpSessionDetail } = await import('/src/features/acp/acp-store.ts');
      cacheAcpSessionDetail(detail);
    }, { ...acpSession, live, status });
    await acpComposer.fill(`/rename ${title}`);
    await acpPane.getByRole('button', { name: '发送', exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector('[data-acp-session="sess-1"] [data-composer-input]')?.getAttribute('data-composer-value') === '',
    );
    await acpPane.getByText(title, { exact: true }).first().waitFor({ state: 'visible' });
  }
  assert.deepEqual(stats.acpRenames, [
    { title: 'Renamed ACP chat' },
    { title: 'Renamed while stopped' },
    { title: 'Renamed while running' },
  ]);
  assert.equal(stats.acpPrompts.length, 3, 'independent /rename must never send a harness prompt');

  // Side questions use their own endpoint even while the main turn is active or stopped.
  for (const { live, status } of [{ live: true, status: 'running' }, { live: false, status: 'stopped' }]) {
    await page.evaluate(async (detail) => {
      const { cacheAcpSessionDetail } = await import('/src/features/acp/acp-store.ts');
      cacheAcpSessionDetail(detail);
    }, { ...acpSession, live, status });
    await acpComposer.fill(`/btw Question while ${status}?`);
    await acpPane.getByRole('button', { name: '发送', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '/btw' });
    await dialog.locator('[data-slot="drawer-swipe-handle"]').waitFor();
    await dialog.getByText(`Question while ${status}?`, { exact: true }).waitFor();
    if (live) {
      await dialog.getByRole('alert').filter({ hasText: 'Stream failed' }).waitFor();
      await dialog.getByText('Partial answer').waitFor();
      await dialog.getByRole('button', { name: '重试' }).click();
      await dialog.getByText('第一段', { exact: true }).waitFor();
      assert.equal(await dialog.getByText('Partial answer').count(), 0);
      const finish = await firstChunk.promise;
      finish();
    }
    await dialog.getByText('side answer', { exact: true }).waitFor();
    await dialog.getByText('More details.', { exact: true }).last().scrollIntoViewIfNeeded();
    if (!live) await page.setViewportSize({ width: 390, height: 680 });
    const close = dialog.getByRole('button', { name: '关闭临时问答' });
    const bounds = await close.boundingBox();
    assert.ok(bounds && bounds.y >= 0 && bounds.x + bounds.width <= page.viewportSize().width);
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    if (live) await page.keyboard.press('Escape');
    else await close.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await acpPane.getByText('side answer', { exact: true }).count(), 0);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const pending = page.getByRole('dialog', { name: '/btw' });
  const requestFailed = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/btw'));
  await acpComposer.fill('/btw Cancel me');
  await acpPane.getByRole('button', { name: '发送', exact: true }).click();
  const answerPendingQuestion = await pendingQuestion.promise;
  await pending.getByRole('status').waitFor();
  await page.keyboard.press('Escape');
  await requestFailed;
  answerPendingQuestion();
  await pending.waitFor({ state: 'hidden' });
  assert.deepEqual(stats.sideQuestions, [
    { stream: true, question: 'Question while running?' },
    { stream: true, question: 'Question while running?' },
    { stream: true, question: 'Question while stopped?' },
    { stream: true, question: 'Cancel me' },
  ]);
  assert.equal(stats.acpPrompts.length, 3);
  assert.deepEqual(errors, []);
  console.log('composer-slash-commands: all assertions passed');
} finally {
  await browser?.close();
  server.kill();
  mock.close();
}

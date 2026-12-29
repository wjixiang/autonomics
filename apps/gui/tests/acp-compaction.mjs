// Run with npm run test:acp-compaction.
// Verifies Orca-style ACP compaction feedback & live waiting indicator:
//   1. Sending `/compact` immediately renders a shimmering running CompactionRow
//      (`正在压缩上下文`) with no duplicate generic tail activity row.
//   2. Settling the compaction event updates the SAME row in place to
//      `上下文已压缩 · 32.6k → 17.1k tokens` with expandable summary.
//   3. Sending a normal prompt while the harness is thinking (no chunks yet)
//      renders the tail activity indicator (`等待 Antigravity 响应…`), which
//      yields cleanly once streaming output arrives.
//   4. Skipped and failed compaction rows render accurately.
//   5. Skill recommendations track confirmed reads per turn in live and replayed sessions.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';

const MOCK_PORT = 14397;
const origin = 'http://127.0.0.1:1427';

let seq = 1;
const sseClients = new Set();

const session = {
  id: 'sess-cmp',
  harness_id: 'h-agy',
  harness_name: 'Antigravity',
  title: 'Compact Status Test',
  cwd: '/tmp/work',
  additional_dirs: [],
  permission_mode: 'ask',
  attach_mcp: false,
  mcp_access: 'read_only',
  mcp_attached: false,
  status: 'idle',
  live: true,
  pending_permissions_count: 0,
  created_at: 1760000000,
  updated_at: 1760000000,
  config_options: [],
  available_commands: [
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
  ],
  plan: [],
  pending_permissions: [],
  queued_prompts: [],
  stderr: [],
  events: [],
};

const snapshot = {
  last_seq: 0,
  agents: [],
  contexts: {},
  display_settings: { collapse_thinking: false, collapse_tool_calls: false, collapse_tool_results: false },
};

function sendAcpFrame(data) {
  const payload = `id: ${seq++}\nevent: acp\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(payload);
}

let eventSeq = 1;
function emitSessionEvent(kind, turnId, payload) {
  const ev = {
    seq: eventSeq++,
    session_id: session.id,
    turn_id: turnId,
    kind,
    payload,
    created_at: Date.now(),
  };
  session.events.push(ev);
  sendAcpFrame({ kind: 'session_event', session_id: session.id, event: ev });
  return ev;
}

function setSessionStatus(nextStatus) {
  session.status = nextStatus;
  session.updated_at = Date.now();
  const { events: _e, config_options: _c, available_commands: _a, plan: _p, pending_permissions: _pp, queued_prompts: _q, stderr: _s, ...summary } = session;
  sendAcpFrame({ kind: 'session_updated', session: summary });
}

let turnCounter = 0;
let mutedSkill = false;
const lockExports = [];
const mock = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${MOCK_PORT}`);
  const path = url.pathname;
  const json = (data, code = 200) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  if (path === '/api/v1/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`id: 0\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }
  if (path === '/api/v1/acp/skills/locks/export' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      lockExports.push(JSON.parse(body));
      json({ format: 'autonomics.skills/v1', skills: [{ name: 'scanpy', digest: '1234567890abcdef' }] });
    });
    return;
  }
  if (['/api/v1/acp/skills/providers', '/api/v1/acp/skills/inventory', '/api/v1/acp/skills/system'].includes(path)) {
    return json([]);
  }
  if (path === '/api/v1/acp/skills') {
    return json({
      skills: [{ id: 'scanpy-source', name: 'scanpy', directory_path: '/tmp/work/.agents/skills/scanpy', scope: 'workspace' }],
      sources: [], scanned_at: Date.now(),
    });
  }
  if (path === '/api/v1/acp/skills/discovered/manifest') {
    assert.equal(url.searchParams.get('id'), 'scanpy-source');
    assert.equal(url.searchParams.get('cwd'), session.cwd);
    return json({ content: '# Scanpy workspace skill' });
  }
  if (path === '/api/v1/acp/skills/history') {
    assert.equal(url.searchParams.get('session_id'), session.id);
    return json([{
      name: 'scanpy', kind: 'read', session_id: session.id, turn_id: 'quality', created_at: Date.now(),
      read: true, recommended: true, reason: 'task', scanned: true, reported: false, muted: mutedSkill,
      harness_id: session.harness_id, cwd: session.cwd, preset: 'antigravity', digest: '1234567890abcdef', version: '1.2.3',
    }]);
  }
  if (path === `/api/v1/acp/sessions/${session.id}/skills/scanpy` && req.method === 'PUT') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      mutedSkill = JSON.parse(body).muted;
      json({ muted: mutedSkill });
    });
    return;
  }
  if (path === '/api/v1/acp/workspaces') return json([]);
  if (path === '/api/v1/acp/presets') return json([]);
  if (path === '/api/v1/acp/harnesses') {
    return json([
      {
        id: 'h-agy',
        name: 'Antigravity',
        preset: 'antigravity',
        command: 'agy',
        args: ['acp'],
        env: {},
        env_remove: [],
        permission_mode: 'ask',
        tags: [],
        attach_mcp: false,
        mcp_access: 'read_only',
        enabled: true,
        created_at: 1,
        updated_at: 1,
      },
    ]);
  }
  if (path === '/api/v1/acp/sessions') {
    const { events: _e, config_options: _c, available_commands: _a, plan: _p, pending_permissions: _pp, queued_prompts: _q, stderr: _s, ...summary } = session;
    return json([summary]);
  }
  if (path === `/api/v1/acp/sessions/${session.id}/mcp`) {
    return json({ servers: [], running: true, restart_recommended: false });
  }
  if (path === `/api/v1/acp/sessions/${session.id}` && req.method === 'GET') {
    return json(session);
  }
  if (path === `/api/v1/acp/sessions/${session.id}/prompt` && req.method === 'POST') {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const text = String(body.text ?? '');
      const turnId = `turn-${++turnCounter}`;
      setSessionStatus('running');
      emitSessionEvent('user_prompt', turnId, { text });
      if (/^\/compact(\s|$)/i.test(text.trim())) {
        emitSessionEvent('compaction', turnId, {
          compaction_id: `compaction:${turnId}`,
          status: 'running',
          manual: true,
        });
      }
      json({ turn_id: turnId, queued: false }, 202);
    });
    return;
  }
  if (path === '/api/v1/acp/usage') {
    return json({
      preferences: { status_bar_mode: 'compact', pinned_providers: [], enabled_providers: {} },
      providers: {},
    });
  }
  if (path === '/api/v1/wiki/entries') return json([]);
  if (path === '/api/v1/wiki/entries/2') {
    return json({ id: '2', title: 'Cell metrics', content: 'Recommended entry content.', alias: [], tags: [], ctime: 1, mtime: 2 });
  }
  if (path === '/api/v1/wiki/tags') return json([]);
  if (path === '/api/v1/bibliography/articles') return json([]);
  if (path === '/api/v1/bibliography/collections') return json([]);
  if (path === '/api/v1/providers') return json([]);
  if (path === '/api/v1/models') return json([]);
  if (path === '/api/v1/agents/stored') return json([]);
  if (path === '/api/v1/agents/history') return json([]);
  json({});
});

await new Promise((resolve) => mock.listen(MOCK_PORT, '127.0.0.1', resolve));

const server = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '1427', '--strictPort', '--bypass-lock'],
  {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AUTONOMICS_HTTP_API_ADDR: `127.0.0.1:${MOCK_PORT}` },
  },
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
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => { errors.push(e.message); console.error('PAGE ERROR', e.stack); });

  await page.goto(origin);
  await page.evaluate(async () => {
    const { openAcpSessionTab } = await import('/src/features/acp/acp-store.ts');
    openAcpSessionTab('sess-cmp', 'Compact Status Test');
  });

  const acpPane = page.locator(`[data-acp-session="${session.id}"]`);
  const input = acpPane.locator('[data-composer-input]');
  await input.waitFor();

  // 1. Send `/compact` via composer -> immediate running compaction row, no duplicate tail activity row.
  await input.click();
  await page.keyboard.type('/compact');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Enter');

  const compactRow = acpPane.locator('[data-compaction-state="running"]');
  await compactRow.waitFor({ state: 'visible' });
  await compactRow.getByText('正在压缩上下文').waitFor({ state: 'visible' });
  assert.equal(
    await acpPane.locator('[data-transcript-activity="true"]').count(),
    0,
    'running compaction row owns tail activity without a duplicate spinner',
  );

  await acpPane.getByTestId('composer-context-ring').getByRole('button').press('Enter');
  const compacting = page.getByRole('button', { name: '正在压缩', exact: true });
  await compacting.waitFor();
  assert.ok(await compacting.isDisabled());

  // 2. Settle compaction with token counts + summary -> updates in place (still 1 row).
  emitSessionEvent('compaction', 'turn-1', {
    compaction_id: 'compaction:turn-1',
    status: 'completed',
    manual: true,
    tokens_before: 32639,
    tokens_after: 17109,
    duration_ms: 2400,
    summary: '保留了关键实验结论与待办清单',
  });
  emitSessionEvent('turn_end', 'turn-1', { stop_reason: 'end_turn' });
  sendAcpFrame({ kind: 'turn_finished', session_id: session.id, turn_id: 'turn-1', stop_reason: 'end_turn', error: null });
  setSessionStatus('idle');

  const completedRow = acpPane.locator('[data-compaction-state="completed"]');
  await completedRow.waitFor({ state: 'visible' });
  assert.equal(await acpPane.getByRole('region', { name: '上下文压缩' }).count(), 1, 'running row updates in place');
  await completedRow.getByText('上下文已压缩', { exact: false }).waitFor({ state: 'visible' });
  await completedRow.getByText('32.6k → 17.1k tokens', { exact: false }).waitFor({ state: 'visible' });
  const compact = page.getByRole('button', { name: '压缩对话', exact: true });
  await compact.waitFor();
  assert.ok(await compact.isEnabled());
  await completedRow.getByRole('button').click();
  await completedRow.getByText('保留了关键实验结论与待办清单').waitFor({ state: 'visible' });

  // 3. Send a normal prompt -> before chunks arrive, tail shows `等待 Antigravity 响应…`, then yields to stream.
  await input.click();
  await page.keyboard.type('hello world');
  await page.keyboard.press('Control+Enter');

  const activityLine = acpPane.locator('[data-transcript-activity="true"]');
  await activityLine.waitFor({ state: 'visible' });
  await activityLine.getByText('等待 Antigravity 响应…').waitFor({ state: 'visible' });

  sendAcpFrame({ kind: 'message_chunk', session_id: session.id, turn_id: 'turn-2', text: 'Hi there!' });
  await acpPane.getByText('Hi there!').waitFor({ state: 'visible' });
  assert.equal(await activityLine.count(), 0, 'tail activity yields once streaming starts');

  emitSessionEvent('assistant_message', 'turn-2', { text: 'Hi there!' });
  emitSessionEvent('turn_end', 'turn-2', { stop_reason: 'end_turn' });
  sendAcpFrame({ kind: 'turn_finished', session_id: session.id, turn_id: 'turn-2', stop_reason: 'end_turn', error: null });
  setSessionStatus('idle');

  // 4. Skipped & failed compaction states render cleanly.
  emitSessionEvent('compaction', 'turn-3', {
    compaction_id: 'compaction:turn-3',
    status: 'skipped',
    detail: 'Nothing to compact',
  });
  emitSessionEvent('compaction', 'turn-4', {
    compaction_id: 'compaction:turn-4',
    status: 'failed',
    error: 'context limit exceeded',
  });
  await acpPane.locator('[data-compaction-state="skipped"]').getByText('Nothing to compact').waitFor({ state: 'visible' });
  await acpPane.locator('[data-compaction-state="failed"]').getByText('压缩失败：context limit exceeded').waitFor({ state: 'visible' });

  emitSessionEvent('user_prompt', 'turn-schedule', { text: 'Start a timer' });
  setSessionStatus('running');
  const schedule = {
    toolCallId: 'timer-1',
    title: 'Run schedule',
    kind: 'other',
    background_task: 'scheduled',
  };
  emitSessionEvent('tool_call', 'turn-schedule', { ...schedule, status: 'in_progress' });
  sendAcpFrame({ kind: 'message_chunk', session_id: session.id, turn_id: 'turn-schedule', text: 'Timer set.' });
  const scheduledWait = activityLine.getByText('等待定时任务触发…');
  await scheduledWait.waitFor({ state: 'visible' });
  await acpPane.getByText('Timer set.').waitFor({ state: 'visible' });
  assert.equal(await acpPane.getByText('生成中…', { exact: true }).count(), 0);

  const foreground = { toolCallId: 'foreground-1', title: 'Read notes', kind: 'read' };
  emitSessionEvent('tool_call', 'turn-schedule', { ...foreground, status: 'in_progress' });
  await scheduledWait.waitFor({ state: 'hidden' });
  emitSessionEvent('tool_call', 'turn-schedule', { ...foreground, status: 'completed' });
  await scheduledWait.waitFor({ state: 'visible' });
  emitSessionEvent('tool_call', 'turn-schedule', { ...schedule, status: 'completed' });
  sendAcpFrame({ kind: 'message_chunk', session_id: session.id, turn_id: 'turn-schedule', text: ' Timer fired.' });
  await scheduledWait.waitFor({ state: 'hidden' });
  await acpPane.getByText('生成中…', { exact: true }).waitFor({ state: 'visible' });
  await acpPane.getByText('Timer set. Timer fired.').waitFor({ state: 'visible' });

  emitSessionEvent('tool_call', 'turn-schedule', { ...schedule, toolCallId: 'timer-2', status: 'in_progress' });
  await scheduledWait.waitFor({ state: 'visible' });
  emitSessionEvent('turn_end', 'turn-schedule', { stop_reason: 'cancelled' });
  await scheduledWait.waitFor({ state: 'hidden' });
  setSessionStatus('idle');

  // 5. Update suggestions in place, keeping each turn independent even after a reload.
  setSessionStatus('running');
  emitSessionEvent('user_prompt', 'quality', { text: 'Run single-cell quality control' });
  const recommendations = acpPane.locator('[data-skill-recommendations="quality"]');
  const emitSkills = (turnId, read) => emitSessionEvent('skill_recommendations', turnId, {
    skills: [{ name: 'scanpy', read }, { name: 'anndata', read: false }],
  });
  const wiki = acpPane.locator('[data-wiki-recommendations="quality"]');
  const emitWiki = (read) => emitSessionEvent('wiki_recommendations', 'quality', {
    entries: [
      { id: '1', title: 'Quality control guide', read },
      { id: '2', title: 'Cell metrics', read: false },
    ],
  });
  emitWiki(false);
  emitSkills('quality', false);
  await wiki.getByText('已匹配 2 个 Wiki 词条').waitFor();
  await wiki.locator('[data-wiki-status="recommended"]').getByText('Quality control guide').waitFor();
  emitWiki(true);
  await wiki.locator('[data-wiki-status="read"]').getByText('Quality control guide').waitFor();
  assert.equal(await wiki.count(), 1);
  await recommendations.getByText('已匹配 2 个技能').waitFor();
  assert.equal(await recommendations.getByText('已推荐').count(), 2);
  await activityLine.waitFor({ state: 'visible' });
  emitSkills('quality', true);
  await recommendations.locator('[data-skill-status="read"]').getByText('scanpy').waitFor();
  assert.equal(await recommendations.count(), 1, 'skill updates replace the same row');
  assert.equal(await recommendations.getByText('已推荐').count(), 1);

  emitSessionEvent('turn_end', 'quality', { stop_reason: 'end_turn' });
  await recommendations.locator('[data-skill-status="unconfirmed"]').getByText('anndata').waitFor();
  await wiki.locator('[data-wiki-status="unconfirmed"]').getByText('Cell metrics').waitFor();
  emitSessionEvent('user_prompt', 'plot', { text: 'Plot the cell clusters' });
  emitSkills('plot', false);
  const laterSkills = acpPane.locator('[data-skill-recommendations="plot"]');
  await laterSkills.locator('[data-skill-status="recommended"]').getByText('scanpy').waitFor();
  assert.equal(await recommendations.getByText('已读取').count(), 1, 'prior turn read stays confirmed');
  emitSessionEvent('turn_end', 'plot', { stop_reason: 'cancelled' });
  await laterSkills.locator('[data-skill-status="unconfirmed"]').getByText('scanpy').waitFor();
  setSessionStatus('idle');

  await page.evaluate(() => localStorage.setItem('autonomics.lang', 'en'));
  await page.reload();
  await page.evaluate(async () => {
    const { openAcpSessionTab } = await import('/src/features/acp/acp-store.ts');
    openAcpSessionTab('sess-cmp', 'Compact Status Test');
  });
  await recommendations.getByText('2 skills matched').waitFor();
  await wiki.getByText('2 Wiki entries matched').waitFor();
  await wiki.getByText('Read', { exact: true }).waitFor();
  await recommendations.getByText('Read', { exact: true }).waitFor();
  assert.equal(await acpPane.locator('[data-skill-recommendations]').count(), 2);
  assert.equal(await laterSkills.getByText('Read unconfirmed').count(), 2);

  const sessionTab = page.getByRole('tab', { name: session.title });
  const skillTab = page.getByRole('tab', { name: 'scanpy', exact: true });
  const skillPreview = page.getByTestId('acp-skill-editor');
  await recommendations.getByRole('button', { name: 'scanpy' }).click();
  await skillTab.waitFor();
  await skillPreview.locator('.view-lines').getByText('Scanpy workspace skill', { exact: false }).waitFor();
  await sessionTab.click();
  // The session skill history is a tab of the right-hand settings sidebar.
  await page.getByRole('button', { name: 'Toggle session settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Session skills', exact: true }).click();
  const activity = page.getByTestId('acp-session-skills');
  await activity.getByText('Found on disk').waitFor();
  await activity.getByText('1.2.3 · 1234567890ab').waitFor();
  await activity.getByRole('button', { name: 'Stop suggesting in this conversation' }).click();
  await activity.getByRole('button', { name: 'Resume suggestions in this conversation' }).waitFor();
  assert.equal(mutedSkill, true);
  for (const name of ['Export this turn', 'Export conversation skill lock']) {
    const download = page.waitForEvent('download');
    await activity.getByRole('button', { name }).click();
    assert.equal((await download).suggestedFilename(), 'autonomics-skills.lock.json');
  }
  assert.deepEqual(lockExports, [
    { session_id: session.id, turn_id: 'quality' },
    { session_id: session.id },
  ]);
  await activity.getByRole('button', { name: 'scanpy', exact: true }).click();
  await activity.waitFor({ state: 'hidden' });
  await skillPreview.locator('.view-lines').getByText('Scanpy workspace skill', { exact: false }).waitFor();
  await page.locator('nav').first().getByRole('button', { name: 'Settings', exact: true }).click();
  await page.locator('[data-settings-shell]').getByRole('tab', { name: 'Skill Browser', exact: true }).click();
  await page.getByRole('tab', { name: 'Skill Browser', selected: true }).waitFor();
  await page.getByRole('table', { name: 'Global skills' }).waitFor();
  await sessionTab.click();
  const entryResponse = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/wiki/entries/2' && response.ok());
  await wiki.getByRole('button', { name: 'Cell metrics', exact: true }).click();
  await entryResponse;
  await page.getByRole('tab', { name: 'Cell metrics', selected: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('acp-compaction: all assertions passed');
} finally {
  await browser?.close();
  server.kill();
  mock.close();
}

// Run with: npm run test:agent-turn-diff
// Covers Orca-style inline changed-files tracking (`TurnDiffCard`) across both
// internal agent sessions (`fs` edit/write/patch/rm) and ACP harness sessions
// (structured `diff` blocks, path relativization, live in-progress turns,
// multi-edit aggregation, inline diff expansion, and click-to-open).
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';

const MOCK_PORT = 14412;
const VITE_PORT = 1456;
const origin = `http://127.0.0.1:${VITE_PORT}`;

const WORKSPACE_ROOT = '/mnt/projects/demo-repo';

const stateSnapshot = {
  last_seq: 0,
  agents: [{ path: '/root/alpha', agent_id: 'a1', status: 'Idle' }],
  contexts: { '/root/alpha': { id: 's1', title: 'Alpha main', created_at: 1, last_active: 2 } },
  display_settings: { collapse_thinking: false, collapse_tool_calls: false, collapse_tool_results: false },
};

const internalHistory = {
  messages: [
    { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Update files with fs tool' }] },
    {
      id: 'a1',
      role: 'assistant',
      content: [
        { type: 'tool_use', name: 'fs', input: { op: 'read', path: 'README.md' } },
        {
          type: 'tool_use',
          name: 'fs',
          input: {
            op: 'edit',
            path: 'src/lib.rs',
            old_string: 'fn alpha() {\n    1\n}',
            new_string: 'fn alpha() {\n    2\n    3\n}',
          },
        },
        {
          type: 'tool_use',
          name: 'fs',
          input: {
            op: 'write',
            path: 'notes/summary.md',
            content: '# Summary\nLine two\nLine three\n',
          },
        },
        {
          type: 'tool_use',
          name: 'fs',
          input: {
            op: 'edit',
            path: 'src/broken.rs',
            old_string: 'missing',
            new_string: 'never',
          },
        },
        {
          type: 'tool_use',
          name: 'fs',
          input: {
            op: 'rm',
            path: 'tmp/obsolete.txt',
          },
        },
      ],
    },
    {
      id: 'tr1',
      role: 'user',
      content: [
        { type: 'tool_result', content: 'readme content' },
        { type: 'tool_result', content: { path: 'src/lib.rs', replacements: 1 } },
        { type: 'tool_result', content: { path: 'notes/summary.md', size: 28 } },
        { type: 'tool_result', is_error: true, content: 'old_string not found' },
        { type: 'tool_result', content: { path: 'tmp/obsolete.txt', removed: true } },
      ],
    },
    {
      id: 'a2',
      role: 'assistant',
      content: [{ type: 'text', text: 'All internal edits finished.' }],
    },
  ],
};

const acpSessionSummary = {
  id: 'sess-diff',
  harness_id: 'h-codex',
  harness_name: 'Codex',
  workspace_id: 'ws-1',
  title: 'Diff Tracking Check',
  cwd: WORKSPACE_ROOT,
  additional_dirs: [],
  external_session_id: 'cx-1',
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
    // Turn 1 (settled): two edits to types.rs + one edit to manager.rs via structured diff blocks
    {
      seq: 1,
      session_id: 'sess-diff',
      turn_id: 't1',
      kind: 'user_prompt',
      payload: { text: 'Refactor ACP types and manager' },
      created_at: 1700000001,
    },
    {
      seq: 2,
      session_id: 'sess-diff',
      turn_id: 't1',
      kind: 'tool_call',
      payload: {
        toolCallId: 'tc-1',
        kind: 'edit',
        title: 'Edit types.rs',
        status: 'completed',
        content: [
          {
            type: 'diff',
            path: `${WORKSPACE_ROOT}/crates/acp/src/types.rs`,
            oldText: 'pub struct Foo {\n    pub a: u32,\n}\n',
            newText: 'pub struct Foo {\n    pub a: u32,\n    pub b: String,\n    pub c: bool,\n}\n',
          },
        ],
      },
      created_at: 1700000002,
    },
    {
      seq: 3,
      session_id: 'sess-diff',
      turn_id: 't1',
      kind: 'tool_call',
      payload: {
        toolCallId: 'tc-2',
        kind: 'edit',
        title: 'Edit types.rs again',
        status: 'completed',
        rawInput: {
          file_path: 'crates/acp/src/types.rs',
          old_string: 'pub a: u32,',
          new_string: 'pub a: u64,',
        },
      },
      created_at: 1700000003,
    },
    {
      seq: 4,
      session_id: 'sess-diff',
      turn_id: 't1',
      kind: 'tool_call',
      payload: {
        toolCallId: 'tc-3',
        kind: 'edit',
        title: 'Edit manager.rs',
        status: 'completed',
        content: [
          {
            type: 'diff',
            path: `${WORKSPACE_ROOT}/crates/acp/src/manager.rs`,
            oldText: 'fn start() {}\n',
            newText: 'fn start() {\n    init();\n    run();\n    finish();\n}\n',
          },
        ],
      },
      created_at: 1700000004,
    },
    {
      seq: 5,
      session_id: 'sess-diff',
      turn_id: 't1',
      kind: 'assistant_message',
      payload: { text: 'Completed the first refactor.' },
      created_at: 1700000005,
    },
    {
      seq: 6,
      session_id: 'sess-diff',
      turn_id: 't1',
      kind: 'turn_end',
      payload: { stop_reason: 'end_turn' },
      created_at: 1700000006,
    },
    // Turn 2 (live/in-progress): one completed edit + one still in_progress edit
    {
      seq: 7,
      session_id: 'sess-diff',
      turn_id: 't2',
      kind: 'user_prompt',
      payload: { text: 'Add live test file' },
      created_at: 1700000010,
    },
    {
      seq: 8,
      session_id: 'sess-diff',
      turn_id: 't2',
      kind: 'tool_call',
      payload: {
        toolCallId: 'tc-4',
        kind: 'edit',
        title: 'Write live.ts',
        status: 'completed',
        rawInput: {
          file_path: `${WORKSPACE_ROOT}/apps/gui/src/live.ts`,
          content: 'export const live = true;\nexport const count = 2;\n',
        },
      },
      created_at: 1700000011,
    },
    {
      seq: 9,
      session_id: 'sess-diff',
      turn_id: 't2',
      kind: 'tool_call',
      payload: {
        toolCallId: 'tc-5',
        kind: 'edit',
        title: 'Editing pending.ts',
        status: 'in_progress',
        rawInput: {
          file_path: `${WORKSPACE_ROOT}/apps/gui/src/pending.ts`,
          content: 'should not be counted yet\n',
        },
      },
      created_at: 1700000012,
    },
  ],
};

let openedWorkspaceDirRequests = [];
const savedSettings = [];
let dynamicDisplaySettings = { ...stateSnapshot.display_settings };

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
  if (path === '/api/v1/model-config') return json({ providers: [], models: [], active_model: null, groups: [] });
  if (path === '/api/v1/embedding-config') return json({ enabled: false, base_url: '', model: '', batch_size: 16, timeout_secs: 30 });
  if (path.endsWith('/config') && path.startsWith('/api/v1/agents/')) return json({ runtime: {}, effective: {} });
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
  if (path === '/api/v1/agents/a1/sessions/s1/history') return json(internalHistory);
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
  if (path === '/api/v1/acp/workspaces/ws-1/files') {
    const dir = url.searchParams.get('path') ?? '';
    openedWorkspaceDirRequests.push(dir);
    return json([
      {
        path: 'crates/acp/src/types.rs',
        is_dir: false,
        len: 120,
        modified_at: 1700000000,
        writable: true,
      },
    ]);
  }
  if (path === '/api/v1/acp/workspaces/ws-1/file') {
    return json({
      path: url.searchParams.get('path') ?? '',
      content: 'pub struct Foo {\n    pub a: u64,\n}\n',
      size: 36,
      writable: true,
      binary: false,
    });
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
  if (path === '/api/v1/acp/sessions/sess-diff') return json(acpSessionDetail);
  if (path === '/api/v1/acp/sessions/sess-diff/mcp') {
    return json({ servers: [], running: true, restart_recommended: false });
  }
  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => mock.listen(MOCK_PORT, '127.0.0.1', resolve));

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
  for (let attempt = 0; ; attempt += 1) {
    if (server.exitCode !== null || attempt > 100) throw new Error(`Vite failed: ${output}`);
    if (output.includes(origin)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const executablePath = process.env.PDF_TEST_CHROMIUM || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });

  // 1. Internal agent workspace: `fs` tool calls (edit, write, rm; ignores read & failed edit)
  {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    const errors = [];
    page.on('pageerror', (error) => {
      errors.push(error.message);
      console.error('ACP PAGE ERROR:', error.stack);
    });
    await page.addInitScript(() => {
      localStorage.setItem('autonomics.lang', 'en');
      localStorage.setItem('autonomics.openTabs', JSON.stringify(['/root/alpha']));
    });

    await page.goto(origin);
    await page.getByText('All internal edits finished.').waitFor({ state: 'visible' });

    const card = page.locator('[data-turn-diff]');
    assert.equal(await card.count(), 1, 'internal agent turn renders one TurnDiffCard');
    const cardHeader = card.locator('[data-slot="turn-diff-header"]');
    await cardHeader.getByText('3 changed files').waitFor({ state: 'visible' });
    // edit src/lib.rs (+2 -1) + write notes/summary.md (+3) + rm tmp/obsolete.txt (0/0) => +5 -1
    await cardHeader.getByText('+5', { exact: true }).waitFor({ state: 'visible' });
    await cardHeader.getByText('-1', { exact: true }).waitFor({ state: 'visible' });

    // Failed edit and read_file must NOT appear.
    assert.equal(await card.locator('[data-turn-diff-file="src/broken.rs"]').count(), 0, 'failed edit excluded');
    assert.equal(await card.locator('[data-turn-diff-file="README.md"]').count(), 0, 'read op excluded');

    // Verify per-file rows and badges.
    const libRow = card.locator('[data-turn-diff-file="src/lib.rs"]');
    await libRow.getByText('lib.rs', { exact: true }).waitFor({ state: 'visible' });
    await libRow.getByText('src/', { exact: true }).waitFor({ state: 'visible' });
    await libRow.getByText('· RS', { exact: true }).waitFor({ state: 'visible' });

    const deletedRow = card.locator('[data-turn-diff-file="tmp/obsolete.txt"]');
    await deletedRow.getByText('· Deleted', { exact: true }).waitFor({ state: 'visible' });

    // Expand src/lib.rs inline diff and verify added/removed lines.
    const toggle = libRow.locator('[data-slot="turn-diff-toggle"]');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    const code = libRow.locator('[data-slot="turn-diff-code"]');
    await code.waitFor({ state: 'visible' });
    const diffText = await code.innerText();
    assert.ok(diffText.includes('2') && diffText.includes('3'), 'expanded diff shows new lines');

    // Collapse and re-expand the whole TurnDiffCard via its header trigger.
    assert.equal(await cardHeader.getAttribute('aria-expanded'), 'true', 'card starts expanded by default');
    await cardHeader.click();
    await page.waitForTimeout(240);
    assert.equal(await cardHeader.getAttribute('aria-expanded'), 'false', 'clicking header collapses card');
    assert.equal(await card.locator('[data-turn-diff-file="src/lib.rs"]').count(), 0, 'collapsed card hides file rows');
    await cardHeader.click();
    await page.waitForTimeout(240);
    assert.equal(await cardHeader.getAttribute('aria-expanded'), 'true', 'clicking header again expands card');
    await card.locator('[data-turn-diff-file="src/lib.rs"]').waitFor({ state: 'visible' });

    assert.deepEqual(errors, [], 'no page errors in internal agent test');
    await page.close();
  }

  // 1b. Settings UI: toggle show/hide and default collapse for TurnDiffCard
  {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => {
      localStorage.setItem('autonomics.lang', 'en');
      localStorage.setItem('autonomics.openTabs', JSON.stringify(['/root/alpha']));
    });

    await page.goto(origin);
    await page.getByText('All internal edits finished.').waitFor({ state: 'visible' });

    // Open Settings -> Appearance -> Conversation display.
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.locator('[data-settings-shell]');
    await settings.getByRole('tab', { name: 'Appearance', exact: true }).click();
    const showSwitch = settings.getByRole('switch', { name: 'Show changed files' });
    const collapseSwitch = settings.getByRole('switch', { name: 'Collapse changed files' });
    await showSwitch.waitFor({ state: 'visible' });
    await collapseSwitch.waitFor({ state: 'visible' });
    assert.equal(await showSwitch.getAttribute('aria-checked'), 'true', 'showTurnDiffs defaults to on');
    assert.equal(await collapseSwitch.getAttribute('aria-checked'), 'false', 'collapseTurnDiffs defaults to off');

    // Enable default collapse and verify PUT /settings + collapsed card on transcript tab.
    await collapseSwitch.click();
    await page.waitForTimeout(150);
    assert.ok(
      savedSettings.some((s) => s.key === 'collapse_turn_diffs' && s.value === '1'),
      `expected collapse_turn_diffs=1 to be saved, got ${JSON.stringify(savedSettings)}`,
    );

    // Switch back to agent tab — untouched card should now be collapsed by default.
    await page.getByRole('tab', { name: /alpha/i }).click();
    const card = page.locator('[data-turn-diff]');
    await card.waitFor({ state: 'visible' });
    const header = card.locator('[data-slot="turn-diff-header"]');
    assert.equal(await header.getAttribute('aria-expanded'), 'false', 'card starts collapsed when collapse_turn_diffs is on');
    await page.waitForTimeout(260);
    assert.equal(await card.locator('[data-turn-diff-file]').count(), 0, 'collapsed card hides file rows');

    // Clicking the collapsed header still expands that card on demand.
    await header.click();
    await page.waitForTimeout(240);
    assert.equal(await header.getAttribute('aria-expanded'), 'true', 'collapsed card expands when clicked');
    await card.locator('[data-turn-diff-file="src/lib.rs"]').waitFor({ state: 'visible' });

    // Turn off Show changed files -> TurnDiffCard disappears completely.
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    await settings.getByRole('switch', { name: 'Show changed files' }).click();
    await page.waitForTimeout(150);
    assert.ok(
      savedSettings.some((s) => s.key === 'hide_turn_diffs' && s.value === '1'),
      `expected hide_turn_diffs=1 to be saved, got ${JSON.stringify(savedSettings)}`,
    );
    await page.getByRole('tab', { name: /alpha/i }).click();
    assert.equal(await page.locator('[data-turn-diff]').count(), 0, 'TurnDiffCard hidden when hide_turn_diffs is on');

    // Reset display settings before ACP test.
    dynamicDisplaySettings = { ...stateSnapshot.display_settings };
    assert.deepEqual(errors, [], 'no page errors in settings test');
    await page.close();
  }

  // 2. ACP session: settled turn (multi-edit merge + relative path + click-to-open) + live running turn
  {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    const errors = [];
    page.on('pageerror', (error) => {
      errors.push(error.message);
      console.error('ACP PAGE ERROR:', error.stack);
    });
    await page.addInitScript(() => {
      localStorage.setItem('autonomics.lang', 'en');
    });

    await page.goto(origin);
    await page.getByRole('button', { name: 'External ACP', exact: true }).click();
    await page.locator('[data-acp-sidebar-tab="list"]').click();
    await page.getByText('Diff Tracking Check').first().click();

    const sessionView = page.locator('[data-acp-session="sess-diff"]');
    await sessionView.getByText('Completed the first refactor.').waitFor({ state: 'visible' });

    const cards = sessionView.locator('[data-turn-diff]');
    assert.equal(await cards.count(), 2, 'ACP session renders TurnDiffCard for both settled and live turns');

    // Turn 1: types.rs (+2 from tc-1, +1/-1 from tc-2 => +3 -1) + manager.rs (+5 -1) => 2 changed files +8 -2
    const turn1 = sessionView.locator('[data-turn-diff="t:t1"]');
    const turn1Header = turn1.locator('[data-slot="turn-diff-header"]');
    await turn1Header.getByText('2 changed files').waitFor({ state: 'visible' });
    await turn1Header.getByText('+8', { exact: true }).waitFor({ state: 'visible' });
    await turn1Header.getByText('-2', { exact: true }).waitFor({ state: 'visible' });

    const typesRow = turn1.locator('[data-turn-diff-file="crates/acp/src/types.rs"]');
    await typesRow.getByText('types.rs', { exact: true }).waitFor({ state: 'visible' });
    await typesRow.getByText('crates/acp/src/', { exact: true }).waitFor({ state: 'visible' });
    await typesRow.getByText('+3', { exact: true }).waitFor({ state: 'visible' });
    await typesRow.getByText('-1', { exact: true }).waitFor({ state: 'visible' });
    await typesRow.getByText('· RS', { exact: true }).waitFor({ state: 'visible' });

    // Expanding types.rs shows BOTH merged edits from the turn.
    await typesRow.locator('[data-slot="turn-diff-toggle"]').click();
    assert.equal(await typesRow.locator('[data-slot="turn-diff-edit"]').count(), 2, 'merged file shows both edit blocks');

    // Turn 2 (live): live.ts (+2) is shown right under the active WorkContainer; pending.ts (in_progress) is excluded.
    const turn2 = sessionView.locator('[data-turn-diff="t:t2"]');
    const turn2Header = turn2.locator('[data-slot="turn-diff-header"]');
    await turn2Header.getByText('1 changed file').waitFor({ state: 'visible' });
    await turn2Header.getByText('+2', { exact: true }).waitFor({ state: 'visible' });
    await turn2.locator('[data-turn-diff-file="apps/gui/src/live.ts"]').waitFor({ state: 'visible' });
    assert.equal(await turn2.locator('[data-turn-diff-file="apps/gui/src/pending.ts"]').count(), 0, 'in_progress edit excluded');

    // Clicking the file row in ACP workspace opens the workspace file.
    await typesRow.getByRole('button', { name: /types\.rs/ }).first().click();
    await page.waitForTimeout(250);
    assert.ok(
      openedWorkspaceDirRequests.includes('crates/acp/src'),
      `clicking changed file row should resolve and open workspace file (saw ${JSON.stringify(openedWorkspaceDirRequests)})`,
    );

    assert.deepEqual(errors, [], 'no page errors in ACP test');
    await page.close();
  }

  console.log('agent-turn-diff: PASS');
} finally {
  await browser?.close();
  server.kill();
  mock.close();
}

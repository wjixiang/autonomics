// End-to-end Playwright test for ACP default launch permission settings and
// 4-tier inheritance (session override > workspace override > harness override > global default).
// Run with: node tests/acp-default-permissions.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const origin = 'http://127.0.0.1:1468';
const server = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '1468', '--strictPort', '--bypass-lock'],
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
  page.setDefaultNavigationTimeout(60000);
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error('PAGE ERROR', e.stack);
  });

  await page.addInitScript(() => {
    localStorage.setItem('autonomics.lang', 'en');
  });

  const now = Date.now();
  let defaultHarnessId = '';
  let defaultPermissionMode = 'ask';
  let harnesses = [
    {
      id: 'h-inherit',
      name: 'Claude Inherit',
      preset: 'claude-code',
      command: 'claude-agent-acp',
      args: [],
      env: {},
      env_remove: [],
      default_cwd: null,
      auth_method: null,
      permission_mode: null,
      attach_mcp: true,
      mcp_access: 'curate',
      enabled: true,
      created_at: now,
      updated_at: now,
    },
    {
      id: 'h-override',
      name: 'Codex Override',
      preset: 'codex',
      command: 'codex-acp',
      args: [],
      env: {},
      env_remove: [],
      default_cwd: null,
      auth_method: null,
      permission_mode: 'auto_allow_workspace',
      attach_mcp: true,
      mcp_access: 'curate',
      enabled: true,
      created_at: now,
      updated_at: now,
    },
  ];
  // Exercise the same searchable menu as the new-session picker.
  for (let i = 0; i < 8; i++) {
    harnesses.push({ ...harnesses[0], id: 'extra-' + i, name: 'Extra ' + i,
      preset: null, command: 'extra-' + i, enabled: i !== 7 });
  }
  let workspaces = [
    {
      id: 'ws-inherit',
      name: 'Inherit Workspace',
      slug: 'inherit-workspace',
      kind: 'managed',
      root_path: '/data/workspaces/inherit-workspace',
      parent_workspace_id: null,
      git_branch: null,
      base_branch: null,
      mounts: [],
      default_harness_id: null,
      permission_mode: null,
      standing_instructions: null,
      wiki_entry_id: null,
      tags: [],
      pinned: false,
      archived: false,
      created_by_agent: null,
      created_at: now,
      updated_at: now,
      session_count: 0,
    },
    {
      id: 'ws-override',
      name: 'Locked Workspace',
      slug: 'locked-workspace',
      kind: 'local',
      root_path: '/data/workspaces/locked-workspace',
      parent_workspace_id: null,
      git_branch: null,
      base_branch: null,
      mounts: [],
      default_harness_id: null,
      permission_mode: 'ask',
      standing_instructions: null,
      wiki_entry_id: null,
      tags: [],
      pinned: false,
      archived: false,
      created_by_agent: null,
      created_at: now,
      updated_at: now,
      session_count: 0,
    },
  ];
  const sessions = [];
  const calls = [];

  await page.route(`${origin}/api/session`, (r) => r.fulfill({ json: {} }));
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace('/api/v1', '');
    const method = req.method();
    if (path === '/events') return;
    if (path === '/state') {
      return route.fulfill({
        json: {
          last_seq: 0,
          agents: [],
          contexts: {},
          display_settings: { collapse_thinking: false, collapse_tool_calls: false, collapse_tool_results: false },
        },
      });
    }
    if (path === '/embedding-config') {
      return route.fulfill({ json: { enabled: false, base_url: 'http://127.0.0.1:11434', model: 'qwen3-embedding:0.6b', batch_size: 32, timeout_secs: 30 } });
    }
    if (path === '/storage/agents') return route.fulfill({ json: [] });
    if (path === '/settings') return route.fulfill({ json: {} });
    if (path === '/gateway/status') return route.fulfill({ json: { running: true } });
    if (path.startsWith('/bib/')) return route.fulfill({ json: { collections: [], articles: [], sources: [], rules: [], items: [], total: 0 } });
    if (path === '/config/runtime.acp' && method === 'GET') {
      return route.fulfill({
        json: {
          namespace: 'runtime.acp',
          restart_required: false,
          values: { default_harness_id: defaultHarnessId, default_permission_mode: defaultPermissionMode },
          sources: { default_permission_mode: { source: 'db' } },
        },
      });
    }
    if (path === '/config/runtime.acp' && method === 'PUT') {
      const body = req.postDataJSON();
      if ('default_harness_id' in body) defaultHarnessId = body.default_harness_id;
      if (body.default_permission_mode) defaultPermissionMode = body.default_permission_mode;
      calls.push({ method, path, body });
      return route.fulfill({
        json: {
          namespace: 'runtime.acp',
          restart_required: false,
          applied: { default_permission_mode: defaultPermissionMode },
          overridden: {},
        },
      });
    }
    if (path === '/acp/presets') return route.fulfill({ json: [] });
    if (path === '/acp/registry') return route.fulfill({ json: [] });
    if (path === '/acp/runners') return route.fulfill({ json: [] });
    if (path === '/acp/harnesses' && method === 'GET') return route.fulfill({ json: harnesses });
    if (/^\/acp\/harnesses\/[^/]+$/.test(path) && method === 'PUT') {
      const id = path.split('/').pop();
      const body = req.postDataJSON();
      calls.push({ method, path, body });
      harnesses = harnesses.map((h) => (h.id === id ? { ...h, ...body } : h));
      return route.fulfill({ json: harnesses.find((h) => h.id === id) });
    }
    if (path === '/acp/workspaces' && method === 'GET') return route.fulfill({ json: workspaces });
    if (path === '/acp/workspaces' && method === 'POST') {
      const body = req.postDataJSON();
      calls.push({ method, path, body });
      const created = {
        id: 'ws-created',
        name: body.name,
        slug: 'created',
        kind: body.kind ?? 'managed',
        root_path: body.root_path ?? '/data/workspaces/created',
        parent_workspace_id: null,
        git_branch: null,
        base_branch: null,
        mounts: [],
        default_harness_id: null,
        permission_mode: body.permission_mode ?? null,
        standing_instructions: null,
        wiki_entry_id: null,
        tags: [],
        pinned: false,
        archived: false,
        created_by_agent: null,
        created_at: Date.now(),
        updated_at: Date.now(),
        session_count: 0,
      };
      workspaces = [...workspaces, created];
      return route.fulfill({ status: 201, json: created });
    }
    if (/^\/acp\/workspaces\/[^/]+$/.test(path) && method === 'PATCH') {
      const id = path.split('/').pop();
      const body = req.postDataJSON();
      calls.push({ method, path, body });
      workspaces = workspaces.map((ws) => (ws.id === id ? { ...ws, ...body } : ws));
      return route.fulfill({ json: workspaces.find((ws) => ws.id === id) });
    }
    if (/^\/acp\/workspaces\/[^/]+\/(outputs|git)$/.test(path)) return route.fulfill({ json: null });
    if (/^\/acp\/workspaces\/[^/]+\/files$/.test(path)) return route.fulfill({ json: [] });
    if (path === '/datalake/locations') return route.fulfill({ json: [] });
    if (path.startsWith('/datalake/assets')) return route.fulfill({ json: [] });
    if (path === '/acp/usage') {
      return route.fulfill({
        json: {
          providers: {},
          credentials: {},
          refreshing: false,
          preferences: { enabled_providers: {}, pinned_providers: [], percentage_display: 'used', status_bar_mode: 'off', status_bar_windows: {}, poll_interval_secs: 60 },
        },
      });
    }
    if (path === '/acp/sessions' && method === 'GET') return route.fulfill({ json: sessions });
    if (path === '/acp/sessions' && method === 'POST') {
      const body = req.postDataJSON();
      calls.push({ method, path, body });
      const ws = workspaces.find((item) => item.id === body.workspace_id);
      const h = harnesses.find((item) => item.id === body.harness_id);
      const effectiveMode = body.permission_mode ?? ws?.permission_mode ?? h?.permission_mode ?? defaultPermissionMode;
      const created = {
        id: `sess-${sessions.length + 1}`,
        harness_id: body.harness_id,
        harness_name: h?.name ?? 'Harness',
        title: body.title || 'New session',
        cwd: ws?.root_path ?? body.cwd ?? '/tmp',
        workspace_id: ws?.id ?? null,
        additional_dirs: [],
        permission_mode: effectiveMode,
        attach_mcp: true,
        mcp_access: 'curate',
        mcp_attached: true,
        status: 'stopped',
        live: false,
        pending_permissions_count: 0,
        pending_permissions: [],
        queued_prompts: [],
        config_options: [],
        available_commands: [],
        plan: [],
        stderr: [],
        events: [],
        created_at: Date.now(),
        updated_at: Date.now(),
      };
      sessions.push(created);
      return route.fulfill({ status: 201, json: created });
    }
    if (/^\/acp\/sessions\/sess-\d+$/.test(path) && method === 'GET') {
      const id = path.split('/').pop();
      const found = sessions.find((s) => s.id === id);
      if (found) return route.fulfill({ json: found });
    }
    return route.fulfill({ status: 404, json: { error: `Not mocked: ${method} ${path}` } });
  });
  await page.route('**/api/v1/events', () => new Promise(() => {}));

  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('main[data-workbench]').waitFor();

  // 1. Open Settings -> ACP Harnesses and configure Global Default Launch Permission.
  const rail = page.locator('nav').first();
  await rail.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('tab', { name: 'ACP Harnesses', exact: true }).click();
  const acpBlock = page.locator('[data-settings-block="acp"]');
  await acpBlock.waitFor();

  await acpBlock.getByRole('button', { name: /Claude Inherit.*Default permissions · Global \(Ask every time\)/ }).waitFor();
  await acpBlock.getByRole('button', { name: /Codex Override.*Default permissions · Auto-allow workspace/ }).waitFor();

  const globalPermCard = acpBlock.getByTestId('acp-default-permission');
  await globalPermCard.getByRole('combobox', { name: 'Default launch permission' }).click();
  await page.getByRole('option', { name: 'Auto-allow all', exact: true }).click();
  await acpBlock.getByRole('button', { name: /Claude Inherit.*Default permissions · Global \(Auto-allow all\)/ }).waitFor();
  assert.equal(
    calls.find((c) => c.method === 'PUT' && c.path === '/config/runtime.acp')?.body?.default_permission_mode,
    'auto_allow_all',
  );

  const defaultHarness = acpBlock.getByRole('button', { name: 'Default ACP harness' });
  await defaultHarness.click();
  const picker = page.locator('[data-acp-harness-picker]:visible');
  await picker.locator('input').waitFor();
  assert.equal(await picker.locator('[data-acp-pick-harness]').count(), 9);
  await picker.locator('input').fill('codex-acp');
  assert.equal(await picker.locator('[data-acp-pick-harness]').count(), 1);
  await picker.locator('[data-acp-pick-harness="h-override"]').click();
  await defaultHarness.filter({ hasText: 'Codex Override' }).waitFor();
  assert.equal(defaultHarnessId, 'h-override');
  await defaultHarness.click();
  await picker.locator('[data-acp-pick-harness="h-override"][data-selected=true]').waitFor();
  await picker.getByRole('menuitem', { name: 'Automatic' }).click();
  assert.ok(!calls.some(c => c.path === '/acp/sessions' && c.method === 'POST'));
  await defaultHarness.filter({ hasText: 'Automatic' }).waitFor();
  assert.equal(defaultHarnessId, '');
  assert.equal(defaultPermissionMode, 'auto_allow_all');

  // 2. Switch Codex Override harness to Follow global default -> saves permission_mode: null.
  await acpBlock.getByRole('button', { name: /Codex Override.*Default permissions · Auto-allow workspace/ }).click();
  await acpBlock.getByRole('combobox', { name: 'Default permission mode' }).click();
  await page.getByRole('option', { name: 'Follow global default (Auto-allow all)', exact: true }).click();
  await acpBlock.getByRole('button', { name: 'Save', exact: true }).click();
  await acpBlock.getByRole('button', { name: /Codex Override.*Default permissions · Global \(Auto-allow all\)/ }).waitFor();
  assert.equal(
    calls.find((c) => c.method === 'PUT' && c.path === '/acp/harnesses/h-override')?.body?.permission_mode,
    null,
  );

  // Put Codex Override back to explicit auto_allow_workspace for launch precedence check.
  await acpBlock.getByRole('button', { name: /Codex Override.*Default permissions/ }).click();
  await acpBlock.getByRole('combobox', { name: 'Default permission mode' }).click();
  await page.getByRole('option', { name: 'Auto-allow workspace', exact: true }).click();
  await acpBlock.getByRole('button', { name: 'Save', exact: true }).click();
  await acpBlock.getByRole('button', { name: /Codex Override.*Default permissions · Auto-allow workspace/ }).waitFor();

  // 3. Switch to External ACP, configure Workspace permission override, and test quick launch + launch dialog.
  await rail.getByRole('button', { name: 'External ACP', exact: true }).click();
  const tree = page.locator('[data-testid="acp-workspace-tree"]:visible');
  await tree.locator('[data-acp-workspace-row="ws-inherit"]').click();
  const wsPerm = page.getByTestId('acp-workspace-permission').first();
  await wsPerm.getByRole('combobox', { name: 'Default launch permission' }).click();
  await page.getByRole('option', { name: 'Auto-allow workspace', exact: true }).click();
  for (let n = 0; n < 50 && !calls.some((c) => c.method === 'PATCH' && c.path === '/acp/workspaces/ws-inherit' && c.body?.permission_mode === 'auto_allow_workspace'); n++) {
    await page.waitForTimeout(50);
  }
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.path === '/acp/workspaces/ws-inherit' && c.body?.permission_mode === 'auto_allow_workspace'));

  // Clear ws-inherit back to follow default (null).
  await wsPerm.getByRole('combobox', { name: 'Default launch permission' }).click();
  await page.getByRole('option', { name: 'Follow default (global: Auto-allow all)', exact: true }).click();
  for (let n = 0; n < 50 && !calls.some((c) => c.method === 'PATCH' && c.path === '/acp/workspaces/ws-inherit' && c.body?.permission_mode === null); n++) {
    await page.waitForTimeout(50);
  }
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.path === '/acp/workspaces/ws-inherit' && c.body?.permission_mode === null));

  // 4. New workspace dialog supports picking an explicit default permission mode.
  await page.getByTestId('acp-open-workspace').click();
  const newWsDialog = page.getByTestId('acp-new-workspace-dialog');
  await newWsDialog.waitFor();
  await newWsDialog.getByRole('combobox', { name: 'Folder path' }).fill('/tmp/sandboxed-study');
  await page.keyboard.press('Enter');
  await newWsDialog.getByRole('textbox', { name: 'Name' }).fill('Sandboxed Study');
  await newWsDialog.getByRole('combobox', { name: 'Default launch permission' }).click();
  await page.getByRole('option', { name: 'Auto-allow workspace', exact: true }).click();
  await newWsDialog.getByRole('button', { name: 'OK', exact: true }).click();
  await newWsDialog.waitFor({ state: 'detached' });
  assert.equal(
    calls.find((c) => c.method === 'POST' && c.path === '/acp/workspaces')?.body?.permission_mode,
    'auto_allow_workspace',
  );

  // 5. Launch dialog dynamically shows workspace > harness > global default without overriding.
  await page.getByRole('button', { name: 'New ACP session', exact: true }).click();
  await page.getByText('Custom new session…').click();
  const launchDialog = page.locator('[data-acp-launch-dialog]');
  await launchDialog.waitFor();
  // Initially Claude Inherit + no workspace -> Global default ("Auto-allow all").
  await launchDialog.getByRole('button', { name: 'Permissions', exact: true }).filter({ hasText: 'Auto-allow all' }).waitFor();
  // Switching harness to Codex Override -> Harness override ("Auto-allow workspace").
  await launchDialog.locator('[data-acp-launch-harness="h-override"]').click();
  await launchDialog.getByRole('button', { name: 'Permissions', exact: true }).filter({ hasText: 'Auto-allow workspace' }).waitFor();
  // Picking Locked Workspace (override: "ask") -> Workspace override ("Ask every time") beats harness override.
  await launchDialog.getByRole('button', { name: 'Working directory (cwd)', exact: true }).click();
  await launchDialog.locator('[data-acp-launch-workspace-pick="ws-override"]').click();
  await launchDialog.getByRole('button', { name: 'Permissions', exact: true }).filter({ hasText: 'Ask every time' }).waitFor();
  // Creating without manual permission click omits permission_mode so backend resolves authoritatively.
  await launchDialog.getByRole('button', { name: 'Create & open', exact: true }).click();
  await launchDialog.waitFor({ state: 'detached' });
  const inheritedCreate = calls.find((c) => c.method === 'POST' && c.path === '/acp/sessions');
  assert.equal(inheritedCreate.body.workspace_id, 'ws-override');
  assert.equal(inheritedCreate.body.permission_mode, undefined);

  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('\n')}`);
  console.log('acp-default-permissions passed');
} finally {
  await browser?.close().catch(() => {});
  server.kill('SIGTERM');
}

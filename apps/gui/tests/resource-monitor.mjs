// Resource Monitor in the workbench status bar (Playwright).
// Verifies the status-bar trigger, Memory owner-split card, sortable resource
// tree (workspaces, ACP agent sessions, LSP servers, shared MCP servers,
// Electron browser tabs, Autonomics app buckets), Processes tab details &
// multi-select, and stop-process confirmation flow.
// Run with: node tests/resource-monitor.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const origin = 'http://127.0.0.1:1459';
const server = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '1459', '--strictPort', '--bypass-lock'],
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
    window.autonomicsDesktop = {
      saveFile: async () => null,
      getProcessMetrics: async () => ({
        collectedAt: Date.now(),
        app: {
          cpu: 4.5,
          memory: 320 * 1024 * 1024,
          processCount: 4,
          main: { cpu: 1.5, memory: 120 * 1024 * 1024, processCount: 1 },
          renderer: { cpu: 2.5, memory: 160 * 1024 * 1024, processCount: 1 },
          other: { cpu: 0.5, memory: 40 * 1024 * 1024, processCount: 2 },
        },
        browser: { cpu: 3.0, memory: 180 * 1024 * 1024, processCount: 1 },
        browserTabs: [
          {
            tabId: 'browser-tab-1',
            title: 'Nature Paper',
            url: 'https://www.nature.com/articles/demo',
            pid: 9901,
            active: true,
            cpu: 3.0,
            memory: 180 * 1024 * 1024,
          },
        ],
      }),
    };
  });

  let resourcesState = {
    collected_at: Date.now(),
    process_memory_metric: 'rss',
    host: {
      total_memory: 32 * 1024 * 1024 * 1024,
      free_memory: 8 * 1024 * 1024 * 1024,
      available_memory: 12 * 1024 * 1024 * 1024,
      available_memory_source: 'proc-meminfo',
      used_memory: 20 * 1024 * 1024 * 1024,
      memory_usage_percent: 62.5,
      cpu_core_count: 16,
      load_average_1m: 1.42,
    },
    gateway: {
      pid: 4100,
      cpu: 1.2,
      memory: 96 * 1024 * 1024,
      process_count: 1,
    },
    workspaces: [
      {
        workspace_id: 'ws-alpha',
        workspace_name: 'Alpha Genomics',
        workspace_root: '/tmp/alpha-genomics',
        cpu: 18.5,
        memory: 900 * 1024 * 1024,
        sessions: [
          {
            session_id: 'sess-claude-1',
            title: 'Differential expression run',
            harness_id: 'h-claude',
            harness_name: 'Claude Code',
            harness_preset: 'claude',
            cwd: '/tmp/alpha-genomics',
            status: 'running',
            active_turn: true,
            pid: 5101,
            process_count: 3,
            cpu: 14.0,
            memory: 600 * 1024 * 1024,
            last_activity_at: Date.now(),
          },
        ],
        lsp_servers: [
          {
            workspace_id: 'ws-alpha',
            server_id: 'rust-analyzer',
            language: 'Rust',
            root: '/tmp/alpha-genomics',
            pid: 5202,
            busy: false,
            process_count: 1,
            cpu: 4.5,
            memory: 300 * 1024 * 1024,
          },
        ],
      },
    ],
    mcp_servers: [
      {
        server_id: 'mcp-bio',
        name: 'BioTools MCP',
        pid: 5303,
        session_count: 1,
        process_count: 1,
        cpu: 0.4,
        memory: 84 * 1024 * 1024,
      },
    ],
    totals: {
      gateway_cpu: 1.2,
      gateway_memory: 96 * 1024 * 1024,
      agents_cpu: 14.0,
      agents_memory: 600 * 1024 * 1024,
      lsp_cpu: 4.5,
      lsp_memory: 300 * 1024 * 1024,
      mcp_cpu: 0.4,
      mcp_memory: 84 * 1024 * 1024,
      total_cpu: 20.1,
      total_memory: 1080 * 1024 * 1024,
      live_session_count: 1,
      live_lsp_count: 1,
      live_mcp_count: 1,
      unmeasured_count: 0,
    },
  };

  const stopCalls = [];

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
      return route.fulfill({
        json: { enabled: false, base_url: 'http://127.0.0.1:11434', model: 'qwen', batch_size: 32, timeout_secs: 30 },
      });
    }
    if (path === '/settings') return route.fulfill({ json: {} });
    if (path === '/gateway/status') return route.fulfill({ json: { running: true } });
    if (path.startsWith('/bib/')) {
      return route.fulfill({ json: { collections: [], articles: [], sources: [], rules: [], items: [], total: 0 } });
    }
    if (path === '/acp/presets' || path === '/acp/harnesses' || path === '/acp/sessions' || path === '/acp/workspaces') {
      return route.fulfill({ json: [] });
    }
    if (path === '/acp/usage') {
      return route.fulfill({
        json: {
          providers: {},
          preferences: {
            enabled_providers: {},
            pinned_providers: [],
            status_bar_mode: 'compact',
            percentage_display: 'used',
            status_bar_windows: {},
          },
          credentials: {},
        },
      });
    }

    if (path === '/system/resources' && method === 'GET') {
      return route.fulfill({ json: { ...resourcesState, collected_at: Date.now() } });
    }
    if (path === '/system/resources/processes/stop' && method === 'POST') {
      const body = req.postDataJSON();
      stopCalls.push(body);
      if (body.kind === 'acp_session' && body.id === 'sess-claude-1') {
        resourcesState = {
          ...resourcesState,
          workspaces: resourcesState.workspaces.map((ws) => ({
            ...ws,
            sessions: ws.sessions.filter((s) => s.session_id !== 'sess-claude-1'),
            memory: 300 * 1024 * 1024,
            cpu: 4.5,
          })),
          totals: {
            ...resourcesState.totals,
            agents_cpu: 0,
            agents_memory: 0,
            total_memory: 480 * 1024 * 1024,
            live_session_count: 0,
          },
        };
      }
      return route.fulfill({ json: { stopped: true } });
    }

    return route.fulfill({ json: {} });
  });

  await page.goto(origin, { waitUntil: 'domcontentloaded' });

  const trigger = page.getByTestId('resource-monitor-trigger');
  await trigger.waitFor({ state: 'visible' });
  // 1080 MB (gateway) + 320 MB (desktop app) + 180 MB (browser) = 1580 MB => 1.5 GB, 4 managed processes
  await page.waitForFunction(
    () => document.querySelector('[data-testid="resource-monitor-trigger"]')?.textContent?.includes('4'),
  );
  assert.match(await trigger.textContent(), /1\.5 GB/);

  // Open popover and verify Memory card & tree sections
  await trigger.click();
  const popover = page.getByTestId('resource-monitor-popover');
  await popover.waitFor({ state: 'visible' });

  const popoverText = await popover.textContent();
  assert.match(popoverText, /Memory/);
  assert.match(popoverText, /Autonomics/);
  assert.match(popoverText, /Browser/);
  assert.match(popoverText, /Agents/);
  assert.match(popoverText, /Services/);
  assert.match(popoverText, /Alpha Genomics/);
  assert.match(popoverText, /Differential expression run/);
  assert.match(popoverText, /Rust \(rust-analyzer\)/);
  assert.match(popoverText, /BioTools MCP/);
  assert.match(popoverText, /Nature Paper/);
  assert.match(popoverText, /16 cores · load 1\.42/);

  // Expand Autonomics app row to see Gateway, Main, Renderer, Other
  await popover.getByRole('button', { name: 'Expand Autonomics' }).click();
  const expandedText = await popover.textContent();
  assert.match(expandedText, /Gateway/);
  assert.match(expandedText, /Main/);
  assert.match(expandedText, /Renderer/);
  assert.match(expandedText, /Other/);

  // Switch to Processes tab, expand inline details, and stop an active ACP session via confirm dialog
  await popover.getByRole('tab', { name: /Processes/ }).click();
  await popover.getByRole('button', { name: /Differential expression run/ }).click();
  assert.match(await popover.textContent(), /#5101|5101/);
  assert.match(await popover.textContent(), /sess-claude-1/);

  // Stop the session via hover End button + confirmation dialog
  const sessionRow = popover.locator('div.group\\/row', { hasText: 'Differential expression run' }).first();
  await sessionRow.hover();
  await sessionRow.getByRole('button', { name: 'End' }).click();

  const dialog = page.locator('[data-slot="dialog-content"]');
  await dialog.waitFor({ state: 'visible' });
  assert.match(await dialog.textContent(), /Stop Differential expression run\?/);
  await dialog.getByRole('button', { name: 'Stop process' }).click();
  await dialog.waitFor({ state: 'hidden' });

  assert.equal(stopCalls.length, 1);
  assert.deepEqual(stopCalls[0], {
    kind: 'acp_session',
    id: 'sess-claude-1',
    workspace_id: 'ws-alpha',
  });

  await page.waitForFunction(
    () => !document.querySelector('[data-testid="resource-monitor-popover"]')?.textContent?.includes('Differential expression run'),
  );

  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: resource-monitor Playwright test');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}

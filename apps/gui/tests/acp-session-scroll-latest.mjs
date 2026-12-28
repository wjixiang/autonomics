// ACP transcript default scroll-to-latest test:
// Verifies that opening an ACP chat via load, restore (active & background
// restored tabs + session resume), fork, and hand-off lands at the latest
// message after async Markdown rendering and portal attachment, while
// respecting explicit user scroll-up.
// Run with: node tests/acp-session-scroll-latest.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const port = process.env.ACP_SCROLL_TEST_PORT ?? '1462';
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

function makeLongEvents(sessionId, turns, now) {
  const events = [];
  let seq = 1;
  for (let i = 1; i <= turns; i++) {
    const turnId = `t${i}`;
    events.push({
      seq: seq++,
      session_id: sessionId,
      turn_id: turnId,
      kind: 'user_prompt',
      payload: { text: `Question ${i}: summarize step ${i} of the experiment.` },
      created_at: now + seq * 10,
    });
    events.push({
      seq: seq++,
      session_id: sessionId,
      turn_id: turnId,
      kind: 'assistant_message',
      payload: {
        text: [
          `### Step ${i} Analysis`,
          '',
          `Detailed reply for turn ${i}. This paragraph intentionally contains enough Markdown content to make the transcript tall once Comark finishes rendering asynchronously.`,
          '',
          `- Checkpoint ${i}.1: verified input parameters and normalized ranges.`,
          `- Checkpoint ${i}.2: cross-checked cohort metadata and logged outputs.`,
          '',
          '```ts',
          `export const turn_${i} = { index: ${i}, status: "ok" };`,
          '```',
          '',
          `Marker: REPLY_${i}_END`,
        ].join('\n'),
      },
      created_at: now + seq * 10,
    });
    events.push({
      seq: seq++,
      session_id: sessionId,
      turn_id: turnId,
      kind: 'turn_end',
      payload: { stop_reason: 'end_turn' },
      created_at: now + seq * 10,
    });
  }
  return events;
}

async function waitForSettledBottom(pane, label) {
  const viewport = pane.locator('[data-slot="scroll-area-viewport"]').first();
  await viewport.waitFor({ state: 'visible' });
  await pane.page().waitForFunction(
    (el) => el.scrollHeight > el.clientHeight + 200 && el.scrollHeight - el.scrollTop - el.clientHeight <= 4,
    await viewport.elementHandle(),
    { timeout: 10000 },
  );
  // Let any trailing async Markdown frames settle and verify we stay pinned at the bottom.
  await pane.page().waitForTimeout(250);
  const metrics = await viewport.evaluate((el) => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
  }));
  assert.ok(
    metrics.scrollHeight > metrics.clientHeight + 200,
    `${label}: expected overflow transcript, got ${JSON.stringify(metrics)}`,
  );
  assert.ok(
    metrics.distanceFromBottom <= 4,
    `${label}: expected viewport at bottom, got ${JSON.stringify(metrics)}`,
  );
  assert.equal(
    await pane.getByRole('button', { name: 'Scroll to bottom', exact: true }).count(),
    0,
    `${label}: scroll-to-bottom button should be hidden when at latest message`,
  );
  return metrics;
}

async function assertElementInViewport(pane, locator, label) {
  await locator.waitFor({ state: 'visible' });
  const viewport = pane.locator('[data-slot="scroll-area-viewport"]').first();
  const [vBox, tBox] = await Promise.all([viewport.boundingBox(), locator.boundingBox()]);
  assert.ok(vBox && tBox, `${label}: missing bounding boxes`);
  assert.ok(
    tBox.y >= vBox.y - 2 && tBox.y + tBox.height <= vBox.y + vBox.height + 2,
    `${label}: expected target inside viewport (target=${JSON.stringify(tBox)}, viewport=${JSON.stringify(vBox)})`,
  );
}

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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error('PAGE ERROR', e.stack);
  });
  await page.addInitScript(() => localStorage.setItem('autonomics.lang', 'en'));

  const now = Date.now();
  const alpha = {
    id: 'harness-1',
    name: 'Alpha',
    preset: 'claude',
    command: 'mock-acp',
    args: [],
    env: {},
    env_remove: [],
    default_cwd: '/tmp/scroll-study',
    auth_method: null,
    permission_mode: 'ask',
    attach_mcp: false,
    mcp_access: 'read_only',
    enabled: true,
    created_at: now,
    updated_at: now,
  };
  const beta = {
    ...alpha,
    id: 'harness-2',
    name: 'Beta',
    preset: 'codex',
  };
  const workspace = {
    id: 'ws-1',
    name: 'Scroll Study',
    slug: 'scroll-study',
    kind: 'managed',
    root_path: '/tmp/scroll-study',
    parent_workspace_id: null,
    git_branch: null,
    base_branch: null,
    mounts: [],
    default_harness_id: null,
    permission_mode: 'ask',
    mcp_access: 'read_only',
    standing_instructions: null,
    wiki_entry_id: null,
    tags: [],
    pinned: false,
    archived: false,
    created_by_agent: null,
    created_at: now,
    updated_at: now,
    session_count: 1,
  };

  const baseEvents = makeLongEvents('s1', 40, now - 120000);
  const baseSummary = {
    id: 's1',
    harness_id: alpha.id,
    harness_name: alpha.name,
    title: 'Primary Thread',
    cwd: '/tmp/scroll-study',
    additional_dirs: [],
    workspace_id: 'ws-1',
    external_session_id: 'ext-1',
    permission_mode: 'ask',
    attach_mcp: false,
    mcp_access: 'read_only',
    mcp_attached: false,
    status: 'stopped',
    live: false,
    archived: false,
    pending_permissions_count: 0,
    last_error: null,
    created_at: now - 60000,
    updated_at: now - 1000,
  };
  const makeDetail = (summary, events) => ({
    ...summary,
    agent_info: { name: 'mock-acp', version: '1.0' },
    capabilities: {
      load_session: true,
      resume_session: true,
      close_session: true,
      fork_session: true,
      additional_directories: false,
      prompt_image: false,
      prompt_embedded_context: false,
      mcp_http: false,
      mcp_sse: false,
    },
    config_options: [],
    modes: null,
    models: null,
    available_commands: [],
    plan: [],
    usage: null,
    pending_permissions: [],
    queued_prompts: [],
    stderr: [],
    events,
  });

  const details = new Map([['s1', makeDetail(baseSummary, baseEvents)]]);
  const sessions = [baseSummary];

  await page.route(`${origin}/api/session`, (r) => r.fulfill({ json: {} }));
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\/v1/, '');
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
    if (path === '/embedding-config') return route.fulfill({ json: { enabled: false, base_url: '', model: '', batch_size: 32, timeout_secs: 30 } });
    if (path === '/storage/agents') return route.fulfill({ json: [] });
    if (path === '/settings') return route.fulfill({ json: {} });
    if (path === '/gateway/status') return route.fulfill({ json: { running: true } });
    if (path.startsWith('/bib/')) return route.fulfill({ json: { collections: [], articles: [], sources: [], rules: [], items: [], total: 0 } });
    if (path === '/acp/presets') return route.fulfill({ json: [] });
    if (path === '/acp/registry') return route.fulfill({ json: [] });
    if (path === '/acp/harnesses') return route.fulfill({ json: [alpha, beta] });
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
    if (path === '/acp/workspaces' && method === 'GET') {
      return route.fulfill({ json: [{ ...workspace, session_count: sessions.length }] });
    }
    if (path === '/acp/sessions' && method === 'GET') return route.fulfill({ json: sessions });

    const detailMatch = path.match(/^\/acp\/sessions\/([^/]+)$/);
    if (detailMatch && method === 'GET') {
      const found = details.get(detailMatch[1]);
      if (!found) return route.fulfill({ status: 404, json: { error: 'not found' } });
      return route.fulfill({ json: found });
    }

    if (path === '/acp/sessions/s1/fork' && method === 'POST') {
      const body = req.postDataJSON();
      const throughSeq = Number(body.through_seq);
      const copied = details.get('s1').events
        .filter((ev) => ev.seq <= throughSeq + 1)
        .map((ev) => ({ ...ev, session_id: 's-fork' }));
      const summary = {
        ...baseSummary,
        id: 's-fork',
        title: 'Forked Thread',
        updated_at: Date.now(),
        forked_from: {
          session_id: 's1',
          through_seq: throughSeq + 1,
          kind: 'portable',
          source_name: 'Primary Thread',
          source_forked: false,
          source_missing: false,
        },
      };
      const detail = makeDetail(summary, copied);
      details.set('s-fork', detail);
      sessions.push(summary);
      return route.fulfill({ json: detail });
    }

    if (path === '/acp/sessions/s1/handoff' && method === 'POST') {
      const body = req.postDataJSON();
      const throughSeq = Number(body.through_seq);
      const copied = details.get('s1').events
        .filter((ev) => ev.seq <= throughSeq + 1)
        .map((ev) => ({ ...ev, session_id: 's-handoff' }));
      const summary = {
        ...baseSummary,
        id: 's-handoff',
        harness_id: beta.id,
        harness_name: beta.name,
        title: 'Handed Off Thread',
        updated_at: Date.now() + 1,
        forked_from: {
          session_id: 's1',
          through_seq: throughSeq + 1,
          kind: 'portable',
          source_name: 'Primary Thread',
          source_forked: false,
          source_missing: false,
        },
        handoff: {
          from_harness_id: alpha.id,
          from_harness_name: alpha.name,
          switched_at: Date.now(),
          switch_seq: throughSeq + 2,
          context_pending: true,
        },
      };
      const detail = makeDetail(summary, copied);
      details.set('s-handoff', detail);
      sessions.push(summary);
      return route.fulfill({ json: detail });
    }

    if (path === '/acp/sessions/s1/start' && method === 'POST') {
      const current = details.get('s1');
      const nextSeq = current.events.length + 1;
      const resumedEvents = [
        ...current.events,
        {
          seq: nextSeq,
          session_id: 's1',
          turn_id: 't41',
          kind: 'assistant_message',
          payload: {
            text: '### Resumed Session Update\n\nReplayed latest message after resuming harness.\n\nMarker: RESUMED_LATEST',
          },
          created_at: Date.now(),
        },
        {
          seq: nextSeq + 1,
          session_id: 's1',
          turn_id: 't41',
          kind: 'turn_end',
          payload: { stop_reason: 'end_turn' },
          created_at: Date.now() + 1,
        },
      ];
      const updated = { ...current, live: true, status: 'idle', updated_at: Date.now(), events: resumedEvents };
      details.set('s1', updated);
      return route.fulfill({ json: updated });
    }

    if (path.endsWith('/distillations')) return route.fulfill({ json: [] });
    if (path.endsWith('/mcp')) return route.fulfill({ json: { servers: [], restart_recommended: false } });
    if (path.endsWith('/commands')) return route.fulfill({ json: [] });
    if (path.endsWith('/git')) return route.fulfill({ json: null });
    if (path.endsWith('/files')) return route.fulfill({ json: [] });
    return route.fulfill({ status: 404, json: { error: `Not mocked: ${method} ${path}` } });
  });
  await page.route('**/api/v1/events', () => new Promise(() => {}));

  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.locator('main[data-workbench]').waitFor();

  // 1. Load: open a long windowed (>60 blocks) session from the sidebar -> defaults to latest message
  //    without prematurely triggering loadEarlier.
  await page.locator('nav').first().getByRole('button', { name: 'External ACP', exact: true }).click();
  const tree = page.locator('[data-testid="acp-workspace-tree"]:visible');
  await tree.locator('[data-acp-session-row="s1"]').click();

  const parentPane = page.locator('[data-acp-session="s1"]');
  await parentPane.getByText('Marker: REPLY_40_END').waitFor({ state: 'visible' });
  await waitForSettledBottom(parentPane, 'load s1');
  await assertElementInViewport(parentPane, parentPane.getByText('Marker: REPLY_40_END'), 'load s1 latest');
  assert.equal(
    await parentPane.getByText('Marker: REPLY_1_END').count(),
    0,
    'initial load keeps sliding window at tail without prematurely loading earlier blocks',
  );

  // 2. Explicit user scroll-up unpins, is not yanked back down, and reaching the top loads earlier blocks.
  const parentViewport = parentPane.locator('[data-slot="scroll-area-viewport"]').first();
  await parentViewport.evaluate((el) => { el.scrollTop = 300; });
  await parentPane.getByRole('button', { name: 'Scroll to bottom', exact: true }).waitFor({ state: 'visible' });
  await page.waitForTimeout(200);
  const scrolledUpTop = await parentViewport.evaluate((el) => el.scrollTop);
  assert.ok(scrolledUpTop < 500, `user scroll-up preserved (${scrolledUpTop})`);

  await parentViewport.evaluate((el) => { el.scrollTop = 0; });
  await parentPane.getByText('Marker: REPLY_1_END').waitFor({ state: 'attached' });
  await page.waitForTimeout(150);
  const afterLoadEarlier = await parentViewport.evaluate((el) => ({
    scrollTop: el.scrollTop,
    distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
  }));
  assert.ok(
    afterLoadEarlier.distanceFromBottom > 500,
    `loadEarlier stays anchored away from bottom (${JSON.stringify(afterLoadEarlier)})`,
  );

  // Clicking "Scroll to bottom" returns cleanly to the bottom.
  await parentPane.getByRole('button', { name: 'Scroll to bottom', exact: true }).click();
  await waitForSettledBottom(parentPane, 'scroll-to-bottom button');

  // 3. Fork from an earlier long turn (turn 34) -> forked tab opens at its latest message + divider.
  const turn34Marker = parentPane.getByText('Marker: REPLY_34_END');
  await turn34Marker.scrollIntoViewIfNeeded();
  await turn34Marker.hover();
  const forkButton = turn34Marker
    .locator('xpath=ancestor::div[contains(@class,"group")][1]')
    .getByRole('button', { name: 'Fork from this response', exact: true });
  await forkButton.waitFor({ state: 'visible' });
  await forkButton.click();

  const forkPane = page.locator('[data-acp-session="s-fork"]');
  await forkPane.getByText('Marker: REPLY_34_END').waitFor({ state: 'visible' });
  await waitForSettledBottom(forkPane, 'fork s-fork');
  await assertElementInViewport(forkPane, forkPane.locator('[data-forked-from="s1"]'), 'fork divider in viewport');

  // 4. Hand off from turn 35 -> handed-off tab opens at its latest message + divider.
  await page.getByRole('tab', { name: /Primary Thread/ }).click();
  await parentPane.waitFor({ state: 'visible' });
  // Switching tabs back to s1 preserves the user's scrolled position near turn 34.
  const preservedTop = await parentViewport.evaluate((el) => el.scrollTop);
  assert.ok(preservedTop > 0, `tab switch preserved non-zero scrollTop (${preservedTop})`);

  const turn35Marker = parentPane.getByText('Marker: REPLY_35_END');
  await turn35Marker.scrollIntoViewIfNeeded();
  await turn35Marker.hover();
  const handOffButton = turn35Marker
    .locator('xpath=ancestor::div[contains(@class,"group")][1]')
    .getByRole('button', { name: 'Hand off from here', exact: true });
  await handOffButton.waitFor({ state: 'visible' });
  await handOffButton.click();

  const menu = page.locator('[data-acp-handoff-menu]');
  await menu.waitFor({ state: 'visible' });
  await menu.locator('[data-acp-handoff-to="harness-2"]').click();

  const handoffPane = page.locator('[data-acp-session="s-handoff"]');
  await handoffPane.getByText('Marker: REPLY_35_END').waitFor({ state: 'visible' });
  await waitForSettledBottom(handoffPane, 'handoff s-handoff');
  await assertElementInViewport(handoffPane, handoffPane.locator('[data-forked-from="s1"]'), 'handoff divider in viewport');

  // 5. Close and reopen a cached session tab -> still lands at its latest message.
  const forkTab = page.getByRole('tab', { name: /Forked Thread/ });
  await forkTab.hover();
  await forkTab.getByRole('button', { name: /Close/i }).click();
  await page.waitForTimeout(100);
  await page.locator('nav').first().getByRole('button', { name: 'External ACP', exact: true }).click();
  await page.locator('[data-testid="acp-workspace-tree"]:visible [data-acp-session-row="s-fork"]').click();
  const reopenedFork = page.locator('[data-acp-session="s-fork"]');
  await reopenedFork.getByText('Marker: REPLY_34_END').waitFor({ state: 'visible' });
  await waitForSettledBottom(reopenedFork, 'reopened cached tab s-fork');
  await assertElementInViewport(reopenedFork, reopenedFork.locator('[data-forked-from="s1"]'), 'reopened fork divider');

  // Make s-handoff active before reload so s-fork and s1 restore in the background.
  await page.getByRole('tab', { name: /Handed Off Thread/ }).click();
  await handoffPane.waitFor({ state: 'visible' });

  // 6. Restore after full page reload: active restored tab AND background restored tabs land at latest.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('main[data-workbench]').waitFor();

  const restoredHandoff = page.locator('[data-acp-session="s-handoff"]');
  await restoredHandoff.getByText('Marker: REPLY_35_END').waitFor({ state: 'visible' });
  await waitForSettledBottom(restoredHandoff, 'restored active tab s-handoff');
  await assertElementInViewport(restoredHandoff, restoredHandoff.locator('[data-forked-from="s1"]'), 'restored active divider');

  await page.getByRole('tab', { name: /Forked Thread/ }).click();
  const restoredFork = page.locator('[data-acp-session="s-fork"]');
  await restoredFork.getByText('Marker: REPLY_34_END').waitFor({ state: 'visible' });
  await waitForSettledBottom(restoredFork, 'restored background tab s-fork');
  await assertElementInViewport(restoredFork, restoredFork.locator('[data-forked-from="s1"]'), 'restored background fork divider');

  await page.getByRole('tab', { name: /Primary Thread/ }).click();
  const restoredPrimary = page.locator('[data-acp-session="s1"]');
  await restoredPrimary.getByText('Marker: REPLY_40_END').waitFor({ state: 'visible' });
  await waitForSettledBottom(restoredPrimary, 'restored background tab s1');
  await assertElementInViewport(restoredPrimary, restoredPrimary.getByText('Marker: REPLY_40_END'), 'restored background primary latest');

  // 7. Resume stopped harness on restored s1 -> new replayed message stays pinned at bottom.
  const startBtn = restoredPrimary.getByRole('button', { name: /Alpha/ }).first();
  await startBtn.click();
  await restoredPrimary.getByText('Marker: RESUMED_LATEST').waitFor({ state: 'visible' });
  await waitForSettledBottom(restoredPrimary, 'resumed s1');
  await assertElementInViewport(restoredPrimary, restoredPrimary.getByText('Marker: RESUMED_LATEST'), 'resumed latest');

  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
  console.log('acp-session-scroll-latest.mjs: ALL PASSED');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}

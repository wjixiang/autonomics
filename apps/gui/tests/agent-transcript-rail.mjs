import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

// Message rail beside the agent transcript, ported from Orca's NativeChatMessageRail.
const origin = 'http://127.0.0.1:1455';
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '1455', '--strictPort', '--bypass-lock'], { stdio: ['ignore', 'pipe', 'pipe'] });
let output = '', browser;
server.stdout.on('data', chunk => output += chunk);
server.stderr.on('data', chunk => output += chunk);

/** Waits until `read` returns the same value twice in a row: the rail reads the scroll position once it idles. */
async function settled(page, read) {
  let last;
  let stable = 0;
  for (let n = 0; n < 80; n++) {
    const value = await read();
    stable = value !== undefined && value === last ? stable + 1 : 0;
    if (stable >= 3) return value;
    last = value;
    await page.waitForTimeout(100);
  }
  return last;
}

try {
  for (let n = 0; !output.includes(origin); n++) {
    if (server.exitCode !== null || n > 600) throw new Error(output);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  browser = await chromium.launch({ executablePath: process.env.PDF_TEST_CHROMIUM || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined), args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('autonomics.lang', 'en'));
  await page.route('**/api/session', route => route.fulfill({ json: {} }));
  let pairs = 40;
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/events')) return new Promise(() => {});
    if (path.endsWith('/state')) return route.fulfill({ json: { last_seq: 0 } });
    if (path.endsWith('/gateway/status')) return route.fulfill({ json: { running: true } });
    if (path.endsWith('/context')) return route.fulfill({ json: { agent_id: 'a1', context: { id: 's1' } } });
    if (path.endsWith('/sessions/s1/history')) {
      const rows = [];
      for (let n = 0; n < pairs; n++) {
        rows.push({ id: `q${n}`, role: 'user', content: [{ type: 'text', text: `Question ${n}` }] });
        rows.push({ id: `a${n}`, role: 'assistant', content: [{ type: 'text', text: `Answer ${n}\n\n${'Reply body. '.repeat(30)}` }] });
      }
      return route.fulfill({ json: rows });
    }
    if (path.endsWith('/storage/agents')) return route.fulfill({ json: [] });
    if (path.endsWith('/acp/harnesses') || path.endsWith('/acp/presets') || path.endsWith('/acp/sessions') || path.endsWith('/acp/workspaces')) {
      return route.fulfill({ json: [] });
    }
    // The status bar reads account usage on boot; the page crashes without it.
    if (path.endsWith('/acp/usage')) return route.fulfill({ json: { preferences: { status_bar_mode: 'compact', pinned_providers: [], enabled_providers: {} }, providers: {} } });
    return route.fulfill({ status: 404, json: {} });
  });

  const open = async count => {
    pairs = count;
    await page.goto(origin);
    await page.locator("[data-workbench]").waitFor();
    await page.evaluate(async () => {
      const { openAgentEditor } = await import("/src/app/workbench/workbench-store.ts");
      openAgentEditor("/root/alpha");
    });
    const workspace = page.locator('[data-archive-path="/root/alpha"]');
    const rail = workspace.locator('[data-transcript-rail]');
    await rail.waitFor();
    const viewport = workspace.locator('[data-slot="scroll-area-viewport"]').first();
    const row = text => viewport.locator('[data-transcript-message]', { hasText: text }).filter({ hasNot: workspace.locator('[data-transcript-rail-panel]') }).first();
    await workspace.getByText(`Question ${count - 1}`, { exact: true }).waitFor();
    return { workspace, rail, viewport, row };
  };
  const tickLabel = (rail, n) => rail.getByRole('button').nth(n).getAttribute('aria-label');
  const currentLabel = rail => rail.locator('[aria-current="true"]').getAttribute('aria-label');
  /** A row's distance from the top edge of the transcript. */
  const rowTop = (viewport, row) => Promise.all([viewport.boundingBox(), row.boundingBox()]).then(([a, b]) => Math.round(b.y - a.y));

  // ── A long thread: more messages than ticks ────────────────────────────────
  let { workspace, rail, viewport, row } = await open(40);
  const panel = workspace.locator('[data-transcript-rail-panel]');
  const filter = panel.getByPlaceholder('Filter your messages');
  const preview = page.locator('[data-slot="hover-card-content"]');
  // Every prompt is known, loaded or not: the window mounts only the last 60 rows.
  assert.equal(await rail.getByRole('button').count(), 20, 'the rail shows at most 20 ticks');
  assert.match(await tickLabel(rail, 0), /^Message 1 of 40: Question 0$/, 'the first prompt has a tick although the window does not mount it');
  assert.match(await tickLabel(rail, 1), /^Message 3 of 40: Question 2$/, 'ticks are spread evenly');
  assert.match(await tickLabel(rail, 19), /^Message 40 of 40: Question 39$/);
  assert.equal(await row('Question 0').count(), 0, 'the transcript window leaves the oldest prompts unmounted');
  assert.equal(await rail.getByRole('button', { name: /Answer/ }).count(), 0, 'assistant messages have no ticks');
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await settled(page, () => currentLabel(rail));
  assert.equal(await currentLabel(rail), 'Message 40 of 40: Question 39', 'at the end, the latest message is the reading position');

  // Hovering a tick opens the filterable list panel, highlighting and scrolling to that tick's message.
  await rail.getByRole('button').nth(3).hover();
  await panel.waitFor();
  assert.equal(await preview.count(), 0, 'the rail always opens the list panel, not a hover card');
  assert.equal(await filter.inputValue(), '');
  assert.equal(await workspace.evaluate(() => document.activeElement?.tagName), 'BODY', 'a hover-opened list leaves focus where it was');
  assert.match(await panel.locator('[data-hovered]').innerText(), /Question 6/, 'hovering tick #3 highlights its message in the panel');

  // Sweeping across rail ticks updates the highlighted message and scrolls the list to match.
  await rail.getByRole('button').first().hover();
  await page.waitForTimeout(80);
  assert.match(await panel.locator('[data-hovered]').innerText(), /Question 0/, 'hovering the first tick highlights and scrolls to the first message');
  await rail.getByRole('button').last().hover();
  await page.waitForTimeout(80);
  assert.match(await panel.locator('[data-hovered]').innerText(), /Question 39/, 'hovering the last tick highlights and scrolls to the last message');

  // Moving into the panel and hovering a row clears the rail hover highlight so only one row is highlighted.
  await panel.getByText('Question 38', { exact: true }).hover();
  await page.waitForTimeout(50);
  assert.equal(await panel.locator('[data-hovered]').count(), 0, 'hovering a row inside the panel clears the rail tick hover highlight');

  // Typing in the filter takes focus; moving the pointer away closes a list nobody typed in.
  await page.mouse.move(700, 300);
  await panel.waitFor({ state: 'detached' });
  await rail.getByRole('button').nth(3).hover();
  await panel.waitFor();

  // The filter narrows the list and marks the match.
  await filter.fill('question 3');
  await page.waitForTimeout(100);
  assert.equal(await panel.locator('mark').count(), 11, 'matches Question 3 and 30-39, case-insensitively');
  assert.match(await panel.innerText(), /11 of 40/);
  // Escape clears a query before it closes the list.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  assert.equal(await filter.inputValue(), '', 'Escape clears the query first');
  assert.equal(await panel.count(), 1, 'the list stays open while it had a query');
  await filter.fill('nothing matches this');
  await page.waitForTimeout(100);
  assert.match(await panel.innerText(), /0 of 40/);
  assert.match(await panel.innerText(), /No messages match/);
  await filter.fill('');
  // Tab and Shift+Tab leave the list and close it.
  await page.keyboard.press('Shift+Tab');
  await panel.waitFor({ state: 'detached' });

  // Picking an unmounted prompt pages it in, then jumps to it.
  await rail.getByRole('button').first().click();
  await row('Question 0').waitFor();
  await settled(page, () => viewport.evaluate(el => Math.round(el.scrollTop)));
  const firstRow = row('Question 0');
  assert.ok(Math.abs(await rowTop(viewport, firstRow)) <= 2, 'the picked message sits at the top edge');
  assert.equal(await currentLabel(rail), 'Message 1 of 40: Question 0', 'the reading position follows the jump');
  assert.equal(await rail.locator('[aria-busy]').count(), 0, 'the tick stops pulsing once landed');

  // Keyboard: Alt+ArrowDown opens the list as a dialog with focus in its filter.
  await rail.getByRole('button').first().focus();
  await page.keyboard.press('Alt+ArrowDown');
  await workspace.locator('[data-transcript-rail-panel][role="dialog"]').waitFor();
  assert.equal(await filter.evaluate(el => document.activeElement === el), true, 'a keyboard open moves focus to the filter');
  await filter.fill('Question 5');
  await page.keyboard.press('Enter');
  await panel.waitFor({ state: 'detached' });
  const fifth = row('Question 5');
  await fifth.waitFor();
  await settled(page, () => viewport.evaluate(el => Math.round(el.scrollTop)));
  assert.ok(Math.abs(await rowTop(viewport, fifth)) <= 2, 'Enter picks the match and jumps to it');
  assert.equal(await rail.getByRole('button').first().evaluate(el => document.activeElement === el), true, 'focus returns to the tick that opened the list');
  assert.equal(await currentLabel(rail), 'Message 6 of 40: Question 5');

  // Arrow keys walk every message, not only the drawn ticks.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assert.equal(await rail.locator(':focus').getAttribute('aria-label'), 'Message 3 of 40: Question 2', 'arrow keys walk every message, one at a time');
  await page.keyboard.press('End');
  await row('Question 39').waitFor();
  await settled(page, () => viewport.evaluate(el => Math.round(el.scrollTop)));
  assert.equal(await rail.locator(':focus').getAttribute('aria-label'), 'Message 40 of 40: Question 39');
  await page.keyboard.press('Space');
  await settled(page, () => viewport.evaluate(el => Math.round(el.scrollTop)));
  assert.equal(await currentLabel(rail), 'Message 40 of 40: Question 39', 'Space jumps from the focused tick');

  // Scrolling up updates the active reading tick to the message at the top fold (not stuck at the bottom).
  await viewport.evaluate(el => { el.scrollTop = Math.round(el.scrollHeight * 0.4); });
  const midLabel = await settled(page, () => currentLabel(rail));
  assert.notEqual(midLabel, 'Message 40 of 40: Question 39', 'scrolling up moves the active tick off the bottom message');

  // The rail over the wheel hands the scroll to the transcript.
  const before = await viewport.evaluate(el => el.scrollTop);
  await page.mouse.move(1400, 450);
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(200);
  assert.ok(await viewport.evaluate(el => el.scrollTop) < before, 'wheel over the rail scrolls the transcript');

  // Narrow panes hide the rail: its list would cover the transcript.
  await page.setViewportSize({ width: 500, height: 900 });
  await rail.waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await rail.waitFor();

  // ── A short thread: same searchable list panel and tick-hover sync ─────────
  ({ workspace, rail, viewport, row } = await open(12));
  const shortPanel = workspace.locator('[data-transcript-rail-panel]');
  const shortFilter = shortPanel.getByPlaceholder('Filter your messages');
  assert.equal(await rail.getByRole('button').count(), 12, 'a short chat draws every message');
  // Hovering a tick opens the same filterable list panel and syncs the hovered row.
  await rail.getByRole('button').nth(3).hover();
  await shortPanel.waitFor();
  assert.equal(await preview.count(), 0, 'short chats use the unified list panel, not a hover card');
  assert.equal(await shortFilter.count(), 1, 'short chats also show the search box');
  assert.match(await shortPanel.locator('[data-hovered]').innerText(), /Question 3/, 'hovering tick #3 highlights Question 3');
  await rail.getByRole('button').nth(8).hover();
  await page.waitForTimeout(80);
  assert.match(await shortPanel.locator('[data-hovered]').innerText(), /Question 8/, 'moving to tick #8 updates the highlighted row');
  await rail.getByRole('button').nth(3).click();
  await row('Question 3').waitFor();
  await settled(page, () => viewport.evaluate(el => Math.round(el.scrollTop)));
  assert.ok(Math.abs(await rowTop(viewport, row('Question 3'))) <= 2, 'clicking a tick puts its message at the top edge');
  assert.equal(await currentLabel(rail), 'Message 4 of 12: Question 3', 'the reading position follows the jump');
  await page.mouse.move(700, 300);
  await shortPanel.waitFor({ state: 'detached' });
  await rail.getByRole('button').nth(3).focus();
  await page.keyboard.press('Alt+ArrowDown');
  await workspace.locator('[data-transcript-rail-panel][role="dialog"]').waitFor();
  assert.equal(await shortFilter.evaluate(el => document.activeElement === el), true, 'Alt+ArrowDown also opens the searchable list in short chats');

  // A single message still gets its tick and searchable list panel.
  ({ workspace, rail } = await open(1));
  assert.equal(await rail.getByRole('button').count(), 1);
  await rail.getByRole('button').first().hover();
  await workspace.locator('[data-transcript-rail-panel]').waitFor();
  assert.match(await workspace.locator('[data-transcript-rail-panel] [data-hovered]').innerText(), /Question 0/);

  // ── Busy/streaming ACP session: streaming deltas do not yank panel scroll ──
  const acpEvents = [];
  let evSeq = 1;
  for (let n = 0; n < 30; n++) {
    acpEvents.push({ seq: evSeq++, session_id: 'busy-1', turn_id: `t${n}`, kind: 'user_prompt', payload: { text: `Busy Prompt ${n}` }, created_at: 1760000000000 + n * 60000 });
    acpEvents.push({ seq: evSeq++, session_id: 'busy-1', turn_id: `t${n}`, kind: 'assistant_message', payload: { text: `Busy Reply ${n}\n\n${'Body '.repeat(40)}` }, created_at: 1760000005000 + n * 60000 });
    acpEvents.push({ seq: evSeq++, session_id: 'busy-1', turn_id: `t${n}`, kind: 'turn_end', payload: { stop_reason: 'end_turn' }, created_at: 1760000006000 + n * 60000 });
  }
  const busyDetail = {
    id: 'busy-1',
    harness_id: 'h1',
    harness_name: 'Fixture',
    title: 'Busy Streaming Session',
    cwd: '/tmp/work',
    additional_dirs: [],
    permission_mode: 'ask',
    attach_mcp: false,
    mcp_access: 'read_only',
    mcp_attached: false,
    status: 'running',
    live: true,
    pending_permissions_count: 0,
    created_at: 1760000000000,
    updated_at: 1760000000000,
    config_options: [],
    available_commands: [],
    plan: [],
    pending_permissions: [],
    queued_prompts: [{ id: 'q-live', text: 'Queued next prompt', created_at: 1760000099000 }],
    stderr: [],
    events: acpEvents,
  };
  await page.evaluate(async (detail) => {
    const store = await import('/src/features/acp/acp-store.ts');
    store.cacheAcpSessionDetail(detail);
    store.openAcpSessionTab(detail.id, detail.title);
  }, busyDetail);
  await page.getByText('Busy Prompt 29', { exact: true }).waitFor();
  const busyRail = page.locator('[data-transcript-rail]').last();
  const busyPanel = page.locator('[data-transcript-rail-panel]').last();
  await busyRail.getByRole('button').first().hover();
  await busyPanel.waitFor();
  assert.match(await busyPanel.locator('[data-hovered]').innerText(), /Busy Prompt 0/, 'hovering first tick in busy session highlights Busy Prompt 0');
  // Move pointer into panel, scroll to middle, then stream assistant chunks and verify scroll is preserved.
  await busyPanel.getByText('Busy Prompt 2', { exact: true }).hover();
  const listScroller = busyPanel.locator('.overflow-y-auto');
  await listScroller.evaluate(el => { el.scrollTop = 180; });
  const scrollBeforeStream = await listScroller.evaluate(el => Math.round(el.scrollTop));
  await page.evaluate(async () => {
    const store = await import('/src/features/acp/acp-store.ts');
    for (let i = 0; i < 5; i++) {
      store.applyAcpEvent({ kind: 'assistant_chunk', session_id: 'busy-1', text: `streaming delta ${i} ` });
    }
  });
  await page.waitForTimeout(150);
  const scrollAfterStream = await listScroller.evaluate(el => Math.round(el.scrollTop));
  assert.equal(scrollAfterStream, scrollBeforeStream, 'streaming assistant deltas must not yank the rail panel scroll position');

  assert.deepEqual(errors, []);
  console.log('agent-transcript-rail: all assertions passed');
} finally {
  await browser?.close();
  server.kill();
}

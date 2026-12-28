// End-to-end Playwright test verifying the redesigned AcpQuestionCard:
//   1. Pairs choice fields with companion "Other" fields (hiding noisy duplicate descriptions).
//   2. Parses (Recommended) prefixes into badges and removes the fake "Choose" radio row.
//   3. Provides stepped tabs + "View all" toggle for multi-question asks.
//   4. Preserves exact wire payload keys for single-select, custom "Other", and multi-select.
// Run with: node tests/acp-question-card.mjs
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const MOCK_PORT = 14399;
const VITE_PORT = 1450;
const origin = `http://127.0.0.1:${VITE_PORT}`;
const screenshotDir = process.env.CAPTURE_SCREENSHOT_DIR || '';

const snapshot = {
  last_seq: 0,
  agents: [],
  contexts: {},
  display_settings: { collapse_thinking: false, collapse_tool_calls: false, collapse_tool_results: false },
};

const sessionSummary = {
  id: 'sess-ask',
  harness_id: 'h-fh',
  harness_name: 'Freehand',
  title: 'Check Manuscript Progress',
  cwd: '/workspace',
  additional_dirs: [],
  external_session_id: 'fh-ask',
  permission_mode: 'ask',
  attach_mcp: true,
  mcp_attached: false,
  status: 'running',
  live: true,
  pending_permissions_count: 1,
  last_error: null,
  created_at: 1700000000,
  updated_at: 1700000000,
};

const multiQuestionPermission = {
  request_id: 'ask-multi',
  session_id: 'sess-ask',
  turn_id: 't1',
  title: 'The agent has 3 questions.',
  locations: [],
  options: [],
  kind: 'question',
  created_at: 1700000003,
  question: {
    fields: [
      {
        key: 'q1',
        label: '由于目前只有本地 2 个提交且未配置远程仓库，是否一并重写本地历史为 .git 瘦身?',
        kind: 'string',
        choices: [
          {
            value: 'rewrite',
            label: '(Recommended) 用 git-filter-repo 清理历史中的大运行产物与缓存（保留本地磁盘所有文件，.git 从 362 MB 降到几 MB）',
          },
          {
            value: 'keep',
            label: '保留现有 2 个历史提交不改写，仅新增 .gitignore 并从当前索引取消跟踪（.git 维持 362 MB）',
          },
        ],
        required: false,
      },
      {
        key: 'q1_other',
        label: 'Other',
        description: 'Optional free-form answer to: 由于目前只有本地 2 个提交且未配置远程仓库，是否一并重写本地历史为 .git 瘦身?',
        kind: 'string',
        choices: [],
        required: false,
      },
      {
        key: 'q2',
        label: '手稿图件（manuscript/figures/）和编译产物希望如何管理?',
        kind: 'string',
        choices: [
          {
            value: 'vector_only',
            label: '(Recommended) 跟踪绘图脚本与最终矢量图 (*.pdf)，忽略冗余 .png/.svg 与 manuscript/build/ 产物',
          },
          {
            value: 'scripts_only',
            label: '只跟踪源码与绘图脚本 (*.py)，忽略所有生成的图片与 PDF 产物',
          },
          {
            value: 'all_figures',
            label: '跟踪 manuscript/figures/ 下全部图件，仅忽略 manuscript/build/ 与 LaTeX 临时文件',
          },
        ],
        required: false,
      },
      {
        key: 'q2_other',
        label: 'Other',
        description: 'Optional free-form answer to: 手稿图件（manuscript/figures/）和编译产物希望如何管理?',
        kind: 'string',
        choices: [],
        required: false,
      },
      {
        key: 'q3',
        label: '清理完成后，希望额外执行哪些检查?',
        kind: 'array',
        choices: [
          { value: 'status', label: '(Recommended) 检查 git status 与仓库体积变化' },
          { value: 'build', label: '重新编译 LaTeX 手稿验证无缺失依赖' },
        ],
        required: false,
      },
      {
        key: 'q3_other',
        label: 'Other',
        description: 'Optional free-form answer to: 清理完成后，希望额外执行哪些检查?',
        kind: 'string',
        choices: [],
        required: false,
      },
    ],
  },
};

const sessionDetail = {
  ...sessionSummary,
  agent_info: { name: 'freehand', title: 'Freehand', version: '0.1.5' },
  capabilities: { load_session: true, mcp_http: true },
  config_options: [],
  modes: null,
  models: {
    current_model_id: 'gemini-neon',
    available_models: [{ model_id: 'gemini-neon', name: 'Gemini Neon' }],
  },
  available_commands: [],
  plan: [],
  usage: null,
  pending_permissions: [multiQuestionPermission],
  stderr: [],
  events: [
    { seq: 1, session_id: 'sess-ask', turn_id: 't1', kind: 'user_prompt', payload: { text: '整理仓库 .gitignore 和图件产物' }, created_at: 1700000001 },
  ],
};

let pushFrame = null;
let submitted = null;

const mock = http.createServer((req, res) => {
  const reqPath = decodeURIComponent(new URL(req.url, 'http://mock').pathname);
  const json = (body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (reqPath === '/api/session') return json({});
  if (reqPath === '/api/v1/state') return json(snapshot);
  if (reqPath === '/api/v1/bib/collections/changes') return json({ revision: 0 });
  if (reqPath === '/api/v1/acp/workspaces') return json([]);
  if (reqPath === '/api/v1/acp/presets') return json([]);
  if (reqPath === '/api/v1/acp/harnesses') {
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
  if (reqPath === '/api/v1/acp/sessions') return json([sessionSummary]);
  if (reqPath === '/api/v1/acp/sessions/sess-ask') return json(sessionDetail);
  if (reqPath === '/api/v1/acp/sessions/sess-ask/mcp') {
    return json({ servers: [], running: true, restart_recommended: false });
  }
  if (reqPath === '/api/v1/acp/sessions/sess-ask/permissions/ask-multi' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      submitted = JSON.parse(body);
      if (pushFrame) {
        pushFrame({ id: 2, event: 'acp', data: { kind: 'question_resolved', session_id: 'sess-ask', request_id: 'ask-multi' } });
      }
      res.writeHead(204);
      res.end();
    });
    return;
  }
  if (reqPath === '/api/v1/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    pushFrame = (frame) => res.write(`id: ${frame.id}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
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
  mock.listen(MOCK_PORT, '127.0.0.1');
  for (let attempt = 0; ; attempt++) {
    if (server.exitCode !== null || attempt > 200) throw new Error(`Vite failed: ${output}`);
    if (output.includes(origin)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const executablePath =
    process.env.PDF_TEST_CHROMIUM ||
    (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('autonomics.lang', 'zh');
    localStorage.setItem('autonomics.theme', 'dark');
  });

  await page.goto(origin);
  await page.getByRole('button', { name: '外部 ACP', exact: true }).click();
  await page.locator('[data-acp-sidebar-tab="list"]').click();
  await page.getByText('Check Manuscript Progress').first().click();

  const card = page.locator('[data-acp-session="sess-ask"]').getByRole('region', { name: 'Agent 提问' });
  await card.waitFor({ state: 'visible' });

  // Localized count title and clean stepper tabs (3 grouped questions, not 6 raw fields).
  await card.getByText('Agent 有 3 个问题', { exact: true }).waitFor();
  assert.equal(await card.getByRole('tab').count(), 3, '3 logical question tabs');
  assert.equal(await card.getByText('请选择', { exact: true }).count(), 0, 'no fake Choose radio');
  assert.equal(await card.getByText(/Optional free-form answer to:/i).count(), 0, 'no noisy Other description');
  await card.getByText('推荐', { exact: true }).waitFor();

  // Select Q1 recommended option, verify deselect toggle works on optional radio, then select again.
  const q1Rec = card.getByRole('radio', { name: /用 git-filter-repo/ });
  await q1Rec.click();
  assert.equal(await q1Rec.isChecked(), true);
  await card.getByText('已答 1 / 3', { exact: true }).waitFor();

  if (screenshotDir) {
    await card.screenshot({ path: path.join(screenshotDir, 'ask-card-stepped.png') });
  }

  await q1Rec.click();
  assert.equal(await q1Rec.isChecked(), false, 'clicking selected optional radio deselects it');
  await card.getByText('已答 0 / 3', { exact: true }).waitFor();
  await q1Rec.click();
  assert.equal(await q1Rec.isChecked(), true);

  // Advance to Q2 via Next button and test switching from predefined option to custom Other.
  await card.getByRole('button', { name: '下一题' }).click();
  await card.getByText(/手稿图件/).first().waitFor();
  const q2Opt = card.getByRole('radio', { name: /只跟踪源码/ });
  await q2Opt.click();
  assert.equal(await q2Opt.isChecked(), true);

  const q2Other = card.getByRole('textbox', { name: 'Other' });
  await q2Other.fill('仅跟踪 final/*.pdf 和源码');
  assert.equal(await q2Opt.isChecked(), false, 'typing Other clears single-select choice');
  await card.getByText('已答 2 / 3', { exact: true }).waitFor();

  // Toggle "View all" to verify all 3 questions render cleanly together, then capture screenshot.
  await card.getByRole('button', { name: '展开全部' }).click();
  assert.equal(await card.getByRole('tab').count(), 0, 'tabs hidden in view-all mode');
  await card.getByText(/清理完成后，希望额外执行哪些检查/).waitFor();
  if (screenshotDir) {
    await card.screenshot({ path: path.join(screenshotDir, 'ask-card-all.png') });
  }

  // Return to stepped mode, jump to Q3, check multi-select + custom Other note.
  await card.getByRole('button', { name: '逐题回答' }).click();
  await card.getByRole('tab').nth(2).click();
  await card.getByRole('checkbox', { name: /检查 git status/ }).check();
  await card.getByRole('textbox', { name: 'Other' }).fill('顺便检查大文件');
  await card.getByText('已答 3 / 3', { exact: true }).waitFor();

  await card.getByRole('button', { name: '提交回答' }).click();
  await card.waitFor({ state: 'detached' });

  assert.deepEqual(submitted, {
    outcome: 'answered',
    content: {
      q1: 'rewrite',
      q2_other: '仅跟踪 final/*.pdf 和源码',
      q3: ['status'],
      q3_other: '顺便检查大文件',
    },
  });

  // A supplemental note belongs to the choice question and survives selection changes.
  const title = '选择验证方式';
  sessionDetail.pending_permissions = [{
    ...multiQuestionPermission,
    title,
    question: {
      fields: [
        {
          key: 'method', label: title, kind: 'string', required: false,
          choices: [
            { value: 'local', label: '本地验证' },
            { value: 'none', label: 'None of the above', description: 'Provide a different answer in the note field.' },
          ],
        },
        { key: 'note', label: 'Additional answer or note', kind: 'string', choices: [], required: false },
      ],
    },
  }];
  await page.reload();
  await card.waitFor({ state: 'visible' });
  assert.equal(await card.locator('legend').count(), 1);
  const none = card.getByRole('radio', { name: /以上都不是/ });
  await card.getByText('请在下方备注框中填写其他回答。', { exact: true }).waitFor();
  await card.getByRole('radio', { name: '本地验证' }).check();
  await card.getByRole('textbox', { name: 'Additional answer or note' }).fill('仅检查格式');
  assert.equal(await card.getByRole('radio', { name: '本地验证' }).isChecked(), true);
  await none.check();
  if (screenshotDir) {
    await card.screenshot({ path: path.join(screenshotDir, 'ask-card-note.png') });
  }
  await card.getByRole('button', { name: '提交回答' }).click();
  await card.waitFor({ state: 'detached' });
  assert.deepEqual(submitted, { outcome: 'answered', content: { method: 'none', note: '仅检查格式' } });

  assert.equal(errors.length, 0, `unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: acp-question-card.mjs');
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  mock.close();
}

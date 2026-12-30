// Run with node tests/agent-table-math.mjs from apps/gui.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const server = await createServer({ server: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  await server.listen();
  const executablePath =
    process.env.PDF_TEST_CHROMIUM || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.goto(server.resolvedUrls.local[0]);
  // Exercise the actual transcript renderer, including HTML sanitization.
  const table = await page.evaluate(async () => {
    const { renderAgentMarkdown } = await import('/src/features/agent/agent-markdown.tsx');
    const root = document.createElement('div');
    root.innerHTML = await renderAgentMarkdown([
      '| 压力 $0.4$ | 结果 |',
      '| --- | --- |',
      '| $0.1, 0.4, 1.0$ Pa，$M_{\\text{prot}}$ | **误差 $9.91\\%$**，提高 $13.3\\times$ |',
      '| $5 and $10 | `$0.4$` |',
    ].join('\n'));
    return {
      formulas: [...root.querySelectorAll('table math annotation')].map(node => node.textContent),
      currency: root.querySelector('tbody tr:last-child td').textContent.trim(),
      code: root.querySelector('td code').textContent,
    };
  });
  assert.deepEqual(table, {
    formulas: ['0.4', '0.1, 0.4, 1.0', 'M_{\\text{prot}}', '9.91\\%', '13.3\\times'],
    currency: '$5 and $10',
    code: '$0.4$',
  });

  console.log('agent table math: ok');
} finally {
  await browser?.close();
  await server.close();
}

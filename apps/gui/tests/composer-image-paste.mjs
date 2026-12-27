// Clipboard images stay in the draft transaction and are displayed as compact tags.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
const origin='http://127.0.0.1:1462',server=spawn(process.execPath,['node_modules/vite/bin/vite.js','--host','127.0.0.1','--port','1462','--strictPort','--bypass-lock'],{stdio:['ignore','pipe','pipe']});
let output='',browser,failSend=false;server.stdout.on('data',b=>output+=b);server.stderr.on('data',b=>output+=b);
try {
 const deadline=Date.now()+60000;while(!output.includes(origin)){assert.equal(server.exitCode,null,output);assert.ok(Date.now()<deadline);await new Promise(r=>setTimeout(r,50));}
 browser=await chromium.launch({executablePath:process.env.PDF_TEST_CHROMIUM||(existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined),args:['--no-sandbox']});
 const mobile = process.argv.includes('--mobile');
 const page = await browser.newPage({
   locale: 'zh-CN', hasTouch: mobile, isMobile: mobile,
   viewport: mobile ? { width: 375, height: 790 } : { width: 1440, height: 1000 },
 });
 const errors = [], sends = [];page.on('pageerror',e=>errors.push(e.message));
 const session = {
   id: 'image-test', title: 'Image test', harness_id: 'fixture', harness_name: 'ACP fixture',
   cwd: '/tmp/research', additional_dirs: [], status: 'idle', live: true,
   permission_mode: 'ask', attach_mcp: false, mcp_access: 'read_only', mcp_attached: false,
   pending_permissions_count: 0, created_at: 1, updated_at: 1,
   config_options: [], available_commands: [], plan: [], pending_permissions: [],
   queued_prompts: [], stderr: [], events: [],
 };
 await page.route('**/api/session',r=>r.fulfill({json:{}}));
 await page.route('**/api/v1/**',async route=>{
  const p=new URL(route.request().url()).pathname.replace('/api/v1','');
  if(p==='/events')return new Promise(()=>{});
  if (p === '/state') return route.fulfill({ json: { last_seq: 0 } });
  if (p === '/acp/sessions') return route.fulfill({ json: [session] });
  if (p === '/acp/sessions/image-test') return route.fulfill({ json: session });
  if (p === '/acp/sessions/image-test/prompt' && route.request().method() === 'POST') {
    sends.push(route.request().postDataJSON());
    return route.fulfill(failSend
      ? { status: 503, json: { error: 'test failure' } }
      : { json: { turn_id: `image-turn-${sends.length}`, queued: false } });
  }
  if (['/acp/harnesses', '/acp/presets', '/acp/workspaces'].includes(p)) return route.fulfill({ json: [] });
  return route.fulfill({ status: 404, json: { error: `fixture: ${p}` } });
 });
 await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60000 });
 await page.locator('[data-workbench]').waitFor();
 await page.evaluate(async () => {
   const { openAcpSessionTab } = await import('/src/features/acp/acp-store.ts');
   openAcpSessionTab('image-test', 'Image test');
 });
 const input = page.locator('[data-acp-session="image-test"] [data-composer-input]');
 await input.waitFor().catch(async error => {
   throw new Error(`ACP composer unavailable: ${errors.join('; ')}\n${(await page.locator('main').innerText()).slice(0, 600)}`, { cause: error });
 });
 const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
 const paste=()=>input.evaluate((el,png)=>{
   const bytes=Uint8Array.from(atob(png),c=>c.charCodeAt(0));
   const data=new DataTransfer();data.items.add(new File([bytes],'截图.png',{type:'image/png'}));
   el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
 },png);
 if (mobile) {
   const nav = page.locator('[data-mobile-nav-bar]');
   await input.tap();
   await page.keyboard.insertText('对比两张图片');
   await page.getByRole('button', { name: '插入与工具' }).tap();
   const [chooser] = await Promise.all([
     page.waitForEvent('filechooser'),
     page.getByRole('button', { name: '选择图片' }).tap(),
   ]);
   await chooser.setFiles([1, 2].map(i => ({
     name: `plot${i}.png`, mimeType: 'image/png', buffer: Buffer.from(png, 'base64'),
   })));
   const images = input.locator('[data-composer-attachment="image"]');
   await images.nth(1).waitFor();
   assert.equal(await input.getAttribute('data-composer-value'), '对比两张图片[图片 #1][图片 #2]');
   await page.locator("[data-mobile-composer-tools]").waitFor({ state: "hidden" });
   await input.tap({ position: { x: 12, y: 14 } });
   await page.waitForFunction(() => document.activeElement?.isContentEditable);
   await page.setViewportSize({ width: 375, height: 399 });
   await nav.waitFor({ state: 'hidden' });
   for (let i = 2; i < 7; i++) {
     await paste();
     await images.nth(i).waitFor();
   }
   const strip = page.locator('.agent-composer-card section');
   assert.ok(await strip.evaluate(el => el.scrollWidth > el.clientWidth && el.clientHeight < 80));
   await page.setViewportSize({ width: 375, height: 790 });
   await nav.waitFor();
   await page.locator('[data-mobile-nav="more"]').tap();
   await page.getByRole('button', { name: 'ACP', exact: true }).tap();
   await page.getByTestId('acp-dashboard').waitFor();
   await page.locator('[data-mobile-tab-count]').tap();
   const previews = page.locator('[data-mobile-tab-preview][data-ready]');
   await previews.nth(1).waitFor();
   assert.equal(await previews.first().evaluate(el => el.shadowRoot.querySelectorAll('[data-composer-attachment]').length), 7);
   assert.ok(await previews.nth(1).evaluate(el => el.shadowRoot.querySelector('[data-testid="acp-dashboard"]') !== null));
   assert.ok(await previews.first().evaluate(el => el.inert));
   await page.keyboard.press('Escape');
   await page.locator('[data-mobile-tab]').first().waitFor({ state: 'hidden' });
   const cdp = await page.context().newCDPSession(page);
   for (const [type, x] of [['touchStart', 120], ['touchMove', 236], ['touchEnd', 0]]) {
     await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x ? [{ x, y: 760 }] : [] });
   }
   await input.waitFor();
   assert.equal(await images.count(), 7);
   await input.press('Control+End');
   await page.keyboard.insertText('更新预览');
   await page.locator('[data-mobile-tab-count]').tap();
   await previews.first().waitFor();
   assert.ok(await previews.first().evaluate(el => el.shadowRoot.textContent.includes('更新预览')));
   const cards = page.locator('[data-mobile-tab]');
   await cards.nth(1).tap();
   await cards.first().waitFor({ state: 'hidden' });
   await page.getByTestId('acp-dashboard').waitFor();
   await page.locator('[data-mobile-tab-count]').tap();
   await cards.nth(1).locator(':scope > button').last().tap();
   await cards.nth(1).waitFor({ state: 'detached' });
   await cards.first().tap();
   await cards.first().waitFor({ state: 'hidden' });
   await input.waitFor();
   assert.equal(await images.count(), 7);
   for (const width of [320, 390, 430]) {
     await page.setViewportSize({ width, height: 740 });
     assert.ok(await page.locator('.agent-composer-card').evaluate(el => el.scrollWidth <= el.clientWidth));
     assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
   }
   await input.press('Control+a');
   await input.press('Backspace');
   await images.first().waitFor({ state: 'detached' });
   console.log('mobile: photo picker, keyboard layout, swipe, tab cards and narrow widths passed');
 }
 await input.evaluate(el => {
   const data = new DataTransfer();
   data.items.add(new File([new Uint8Array(1300001)], 'large.png', { type: 'image/png' }));
   el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
 });
 const tooLarge = '图片过大，请缩小图片后重试';
 const errorToast = page.locator('[data-sonner-toast][data-type="error"]').filter({ hasText: tooLarge });
 await errorToast.waitFor();
 assert.equal(await page.locator('.agent-composer-card').getByText(tooLarge).count(), 0);
 await errorToast.waitFor({ state: 'detached', timeout: 10000 });
 await paste();
 const chip = page.getByRole('button', { name: '截图.png', exact: true });
 const send = () => page.getByRole('button', { name: '发送', exact: true }).click();
 const promptPosted = () => page.waitForResponse(response =>
   response.request().method() === 'POST' && response.url().endsWith('/acp/sessions/image-test/prompt'));
 await chip.click();
 await page.getByRole('img', { name: '截图.png' }).waitFor();
 await page.keyboard.press('Escape');
 await page.getByRole('button', { name: '移除本次附件：截图.png' }).click();
 await chip.waitFor({ state: 'detached' });
 await paste();
 await chip.waitFor();
 await Promise.all([promptPosted(), send()]);
 assert.equal(sends.length, 1);
 assert.ok(sends[0].text.startsWith('[图片 #1]\n\n---\n'));
 assert.ok(!sends[0].text.includes(png));
 assert.equal(sends[0].attachments[0].data, png);
 await chip.waitFor({ state: 'detached' });
 failSend = true;
 await paste();
 await chip.waitFor();
 await Promise.all([promptPosted(), send()]);
 await chip.waitFor();
 failSend = false;
 await input.press('Home');
 await page.keyboard.insertText('请描述这张图片');
 await Promise.all([promptPosted(), send()]);
 assert.ok(sends[2].text.startsWith('请描述这张图片[图片 #1]\n\n---\n'));
 assert.equal(sends[2].attachments[0].data, png);
 assert.equal(sends.length, 3);
 await chip.waitFor({ state: 'detached' });
 assert.deepEqual(errors, []);
 console.log('image paste: compact tag, preview, removal, image-only send and failed-send restoration passed');
} finally {
 if(browser)await browser.close();if(server.exitCode===null&&server.signalCode===null){server.kill();await new Promise(r=>server.once('exit',r));}
}

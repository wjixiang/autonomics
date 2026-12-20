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
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:1000}}),errors=[],sends=[];page.on('pageerror',e=>errors.push(e.message));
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
 assert.ok(sends[0].text.startsWith('\n\n---\n'));
 assert.ok(!sends[0].text.includes(png));
 assert.equal(sends[0].attachments[0].data, png);
 await chip.waitFor({ state: 'detached' });
 failSend = true;
 await paste();
 await chip.waitFor();
 await Promise.all([promptPosted(), send()]);
 await chip.waitFor();
 failSend = false;
 await input.fill('请描述这张图片');
 await Promise.all([promptPosted(), send()]);
 assert.ok(sends[2].text.startsWith('请描述这张图片\n\n---\n'));
 assert.equal(sends[2].attachments[0].data, png);
 assert.equal(sends.length, 3);
 await chip.waitFor({ state: 'detached' });
 assert.deepEqual(errors, []);
 console.log('image paste: compact tag, preview, removal, image-only send and failed-send restoration passed');
} finally {
 if(browser)await browser.close();if(server.exitCode===null&&server.signalCode===null){server.kill();await new Promise(r=>server.once('exit',r));}
}

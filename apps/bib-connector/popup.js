import { api, gatewayOrigin, uploadAttachment, captureRequest, inboxRequest, uploadSnapshot } from './client.js';
const el = id => document.getElementById(id);
let metadata = {}, busy = false;
const status = message => { el('status').textContent = message; };
await chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
const optionsView = new URLSearchParams(location.search).get('view') === 'options';
if (optionsView) el('captureSection').hidden = true;

const settings = await chrome.storage.local.get(['origin', 'outbox', 'detect', 'preferPdf','snapshot','target']);
el('origin').value = settings.origin || 'http://127.0.0.1:8765';
el('detect').checked = Boolean(settings.detect);
el('pdf').checked = settings.preferPdf !== false;
el('snapshot').checked=!!settings.snapshot;
el('snapshot').onchange=()=>chrome.storage.local.set({snapshot:el('snapshot').checked});
const session = await chrome.storage.session.get(['token', 'origin']);
el('token').value = session.origin === el('origin').value ? session.token || '' : '';
let outbox = settings.outbox || [];
let connectedOrigin = session.origin;

async function request(method, path, body) {
  if (gatewayOrigin(el('origin').value) !== connectedOrigin) throw new Error('Connect to this gateway before saving.');
  return api(el('origin').value, el('token').value, method, path, body);
}

async function connect() {
  const origin = gatewayOrigin(el('origin').value);
  const origins = [`${origin}/*`];
  if (el('detect').checked) origins.push('http://*/*', 'https://*/*');
  if (!await chrome.permissions.request({ origins })) throw new Error('Gateway access was not granted.');
  const result = await api(origin, el('token').value, 'GET', '/collections');
  await chrome.storage.local.set({ origin, detect: el('detect').checked, preferPdf: el('pdf').checked });
  await chrome.storage.session.set({ token: el('token').value, origin });
  connectedOrigin = origin;
  el('collection').replaceChildren(new Option('My library', ''));
  for (const collection of result.collections || []) if (!collection.deleted) el('collection').add(new Option(collection.name, collection.id));
  if(settings.target?.origin===origin) el('collection').value=settings.target.collection;
  status('Connected. Use the toolbar button or Ctrl+Shift+S to save pages.');
}

async function run(action) {
  if (busy) return;
  busy = true; for (const button of document.querySelectorAll('button')) button.disabled = true;
  try { await action(); } catch (error) { status(String(error.message || error)); }
  finally { busy = false; for (const button of document.querySelectorAll('button')) button.disabled = false; }
}

function draft() {
  return { ...metadata, ...Object.fromEntries(['title', 'doi', 'pmid', 'arxiv', 'journal'].map(id => [id, el(id).value])),
    year: el('year').value ? Number(el('year').value) : null,
    authors: el('authors').value.split('\n').map(value => value.trim()).filter(Boolean) };
}

async function save(item) {
  if (gatewayOrigin(el('origin').value) !== item.origin) throw new Error(`This capture belongs to ${item.origin}. Reconnect to that gateway before retrying.`);
  if (!item.articleId) {
    const result = await request('POST', '/inbox', inboxRequest(item.metadata,item.collection));
    item.articleId = result.article.id;
    await persist();
  }
  if(item.metadata.snapshot && !item.snapshotUploaded){
    await uploadSnapshot(item.origin,el('token').value,item.articleId,item.metadata.snapshot);
    item.snapshotUploaded=true;await persist();
  }
  item.metadata.pdf_url ||= item.pdf_url;
  if (item.metadata.pdf_url && !item.attachmentUploaded) {
    try { await uploadAttachment(el('origin').value, el('token').value, item.articleId, item.metadata.pdf_url, item.metadata.title); item.attachmentUploaded = true; await persist(); }
    catch (error) { throw new Error(`Saved, but the PDF attachment failed: ${error.message}`); }
  }
  outbox = outbox.filter(entry => entry.id !== item.id);
  await persist(); status('Saved to your library.');
}

async function persist() { await chrome.storage.local.set({ outbox }); renderOutbox(); }

function renderOutbox() {
  el('outbox').replaceChildren();
  for (const item of outbox) {
    const row = document.createElement('div'); row.className = 'pending';
    const title = document.createElement('div'); title.textContent = item.metadata.title;
    const retry = document.createElement('button'); retry.textContent = 'Retry'; retry.onclick = () => run(() => save(item));
    const remove = document.createElement('button'); remove.textContent = 'Remove'; remove.onclick = () => run(async () => { outbox = outbox.filter(value => value.id !== item.id); await persist(); });
    const target = document.createElement('small'); target.textContent = item.origin + " · " + (item.collection || "My library") + (item.metadata.pdf_url ? ' · PDF' : '');
    row.append(title, target, document.createElement('br'), retry, remove); el('outbox').append(row);
  }
}

async function enqueue() {
  const value = draft(); captureRequest(value);
  const item = { id: crypto.randomUUID(), metadata: { ...value, pdf_url: metadata.pdf_url || null }, collection: el('collection').value, origin: gatewayOrigin(el('origin').value) };
  if (outbox.length >= 100) throw new Error('Offline queue is full (100 captures). Retry or remove existing captures.');
  outbox.push(item); await persist(); return item;
}

el('settings').onsubmit = event => { event.preventDefault(); void run(connect); };
el('capture').onsubmit = event => { event.preventDefault(); void run(async () => { const item = await enqueue(); await save(item); }); };
el('queue').onclick = () => run(async () => { await enqueue(); status('Kept offline on this device.'); });
el('pdf').onchange = () => chrome.storage.local.set({ preferPdf: el('pdf').checked });
el('forget').onclick = () => run(async () => { await chrome.storage.session.remove('token'); el('token').value = ''; status('Token forgotten.'); });
renderOutbox();

if (!optionsView) try {
  const result = await chrome.runtime.sendMessage({ type: 'captureTab' });
  if (result?.error) throw new Error(result.error);
  if (result?.multiple) {
    status(`This page lists ${result.multiple.length} items. Use the toolbar button to pick items.`);
  } else if (result?.capture) {
    metadata = { ...result.capture, pdf_url: result.capture.pdf_url || null };
    el('translator').textContent = result.translator;
    for (const id of ['title', 'doi', 'pmid', 'arxiv', 'journal', 'year']) el(id).value = metadata[id] || '';
    el('authors').value = metadata.authors.join('\n'); el('source').textContent = metadata.source_url;
  } else status('Nothing recognizable on this page.');
} catch (error) { el('source').textContent = `Preview unavailable on this page: ${error.message}`; }

el('pair').onclick=()=>run(async()=>{
  const origin=gatewayOrigin(el('origin').value);
  if(origin!==connectedOrigin || !el('token').value) throw Error('Connect first.');
  const collection=el('collection').value;
  await chrome.storage.local.set({target:{origin,collection}});
  status('Paired · '+origin+' · '+el('collection').selectedOptions[0].textContent);
});
el('references').onchange=()=>run(async()=>{
  const file=el('references').files[0];
  if(!file)return;
  const contents=await file.text();
  const format=/\.ris$/i.test(file.name)?'ris':'bibtex';
  const {records}=await request('POST','/import/preview',{format,contents});
  const origin=connectedOrigin;
  const container=el('records');container.replaceChildren();
  for(const row of records){
    const label=document.createElement('label');
    const input=document.createElement('input');input.type='checkbox';input.value=row.index;
    input.checked=!row.duplicate_id && row.duplicate_in_file==null;
    label.append(input,document.createTextNode(row.article.title));container.append(label);
  }
  const button=document.createElement('button');button.textContent='Import selected';
  button.onclick=()=>run(async()=>{
    if(origin!==connectedOrigin)throw Error('Preview again for this gateway.');
    const selected_indices=[...container.querySelectorAll('input:checked')].map(i=>Number(i.value));
    if(!selected_indices.length)return;
    const result=await request('POST','/import/commit',{contents,format,selected_indices,collection_id:el('collection').value||null});
    container.replaceChildren();status('Imported '+result.imported_ids.length+' · Skipped '+result.skipped_ids.length);
  });
  container.append(button);
});

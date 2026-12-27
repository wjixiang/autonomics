// Real REST/storage integration for the same migration runner used by the GUI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
const host = spawn('../../target/debug/examples/bibliography_management_native', [], { stdio: ['ignore', 'pipe', 'pipe'] });
let output = ''; host.stdout.on('data', value => output += value); host.stderr.on('data', value => output += value);
try {
  for (let n = 0; !/BIB_MANAGEMENT_ADDR=([^\s]+)/.test(output); n++) {
    if (host.exitCode !== null || n > 1200) throw new Error(output || 'Integration host did not start');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const origin = 'http://' + output.match(/BIB_MANAGEMENT_ADDR=([^\s]+)/)[1];
  const request = async (method, path, body, options) => {
    const headers = body ? { 'Content-Type': 'application/json' } : {};
    if (options?.migration) headers['x-zotero-migration'] = options.migration;
    const response = await fetch(origin + '/api/v1' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const result = await response.json();
    if (!response.ok) throw new Error(`${response.status}: ${result.error}`);
    return result;
  };
  const bundled = async name => {
    const result = await build({ entryPoints: [`src/features/bibliography/${name}.ts`], bundle: true, platform: 'node', format: 'esm', write: false });
    return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
  };
  const { parseZoteroBundle } = await bundled('zotero-bundle-model');
  const { uploadMigrationChunks } = await bundled('zotero-chunk-upload');
  let failPartOnce=false, sentParts=[];
  const { migrateZoteroBundle } = await bundled('zotero-bundle-runner');
  const contents = JSON.stringify({ items: [{ key: 'BOOK', data: { itemType: 'book', title: 'Native migration book', publisher: 'Evidence Press', creators: [{ creatorType: 'author', lastName: 'Li', firstName: 'Mei' }], collections: ['CHILD'], notes: [{ key: 'NOTE', note: 'Original migration note' }], attachments: [{ key: 'FILE', title: 'Supporting text', path: 'files/BOOK/support.txt' }] } }], collections: { ROOT: { name: 'Imported root' }, CHILD: { name: 'Imported child', parentCollection: 'ROOT', items: ['BOOK'] } } });
  const plan = parseZoteroBundle(contents);
  const bytes = 'Native attachment evidence\n中文内容\n';
  const file = new File([bytes], 'support.txt', { type: 'text/plain' });
  Object.defineProperty(file, 'webkitRelativePath', { value: 'Export/files/BOOK/support.txt' });
  const upload = async (id, file, options) => {
    if (options.migrationKey && file.size >= 8*1024*1024) {
      return uploadMigrationChunks(`${origin}/api/v1/bib/articles/${id}/migration-uploads/${options.migrationKey}`,file,options,
        (url,init) => {
          if (init?.method==='PUT') {
            const part=Number(new URL(url).searchParams.get('index'));
            if (part===2 && failPartOnce) {failPartOnce=false;throw new Error('Simulated connection loss');}
            sentParts.push(part);
          }
          return fetch(url,init);
        });
    }
    const form = new FormData(); form.append('file', file, file.name); form.append('preferred', String(options.preferred)); if (options.title) form.append('title', options.title); if(options.migrationKey) form.append('migration_key',options.migrationKey);
    const response = await fetch(`${origin}/api/v1/bib/articles/${encodeURIComponent(id)}/attachments`, { method: 'POST', body: form,
      headers: options.migration ? { 'x-zotero-migration': options.migration } : {} });
    const result = await response.json(); if (!response.ok) throw new Error(`${response.status}: ${result.error}`); return result;
  };
  const migrate = () => migrateZoteroBundle({ contents, plan, files: [file], sourceLabel: 'native-fixture-library', persistProgress:true, request, upload, noteText: value => value, progress: () => {} });
  const first = await migrate();
  assert.deepEqual(first.errors, []); assert.equal(first.articles, 1); assert.equal(first.collections, 2); assert.equal(first.notes, 1); assert.equal(first.attachments, 1);
  const second = await migrate();
  assert.deepEqual(second.errors, []); assert.equal(second.articles, 0); assert.equal(second.collections, 0); assert.equal(second.notes, 0); assert.equal(second.attachments, 0);
  const library = await request('GET', '/bib/articles'); const article = library.articles[0];
  assert.equal(article.extra_fields.publisher, 'Evidence Press'); assert.deepEqual(article.pub_types, ['Book']);
  const detail = await request('GET', `/bib/articles/${article.id}`);
  assert.equal(detail.annotations.length, 1); assert.equal(detail.attachments.length, 1);
  assert.equal(detail.annotations[0].content, 'Original migration note');
  const notes = await request('GET', '/bib/import/zotero-notes?source_library=native-fixture-library');
  assert.equal(notes.notes[0].article_id, article.id);
  assert.equal((await request('GET','/bib/import/zotero-notes/'+notes.notes[0].key)).note, 'Original migration note');
  const raw = `/api/v1/bib/articles/${article.id}/attachments/${detail.attachments[0].key}/raw`;
  assert.equal(await (await fetch(origin + raw)).text(), bytes);
  await request('DELETE', `/bib/articles/${article.id}`);
  assert.equal((await fetch(origin + raw)).status, 404);
  assert.equal((await request('GET', '/bib/articles')).total, 0);
  await request('POST', `/bib/articles/${article.id}/restore`);
  assert.equal(await (await fetch(origin + raw)).text(), bytes);
  const restored = await request('GET', `/bib/articles/${article.id}`);
  await request('PUT', `/bib/articles/${article.id}`, { ...restored.article, title: 'Revised native book', expected_revision: restored.revision });
  await assert.rejects(request('PUT', `/bib/articles/${article.id}`, { ...restored.article, title: 'Stale update', expected_revision: restored.revision }), /409/);
  const standalone=JSON.stringify([{key:'standalone',data:{itemType:'note',note:'<b>中文</b> <a href="zotero://select/items/BOOK">source</a>'}}]);
  const importNote=()=>migrateZoteroBundle({contents:standalone,plan:parseZoteroBundle(standalone),files:[],
    sourceLabel:'native-fixture-library',request,upload,noteText:()=> '中文 source',progress:()=>{}});
  const importedNote=await importNote();
  assert.deepEqual(importedNote.errors,[]);
  assert.equal(importedNote.notes,1);
  const standaloneKey=importedNote.mappings[0].target;
  assert.deepEqual(await request('GET','/bib/import/zotero-notes/'+standaloneKey),JSON.parse(standalone)[0].data);
  assert.equal((await importNote()).notes,0);
  const inputs=JSON.stringify([{key:'B',title:'Other book'},{key:'C',title:'Final book'}]);
  const result=await request('POST','/bib/import/commit',{format:'zotero_json',contents:inputs,source_library:'native-fixture-library',selected_indices:[0,1]});
  const [b,c]=result.imported_ids;
  for (const [from,to] of [[article.id,b],[b,c]]) {
    const source=await request('GET','/bib/articles/'+from);
    const target=await request('GET','/bib/articles/'+to);
    await request('POST','/bib/duplicates/merge',{source_ids:[from],target_id:to,expected_revisions:{[from]:source.revision,[to]:target.revision}});
    const resolved=await request('POST','/bib/citekeys/resolve',{citekeys:[article.citekey]});
    assert.equal(resolved.results[0].article_id,to);
    assert.equal((await request('GET','/bib/articles/'+article.id)).article.id,to);
    assert.equal(await (await fetch(origin+raw)).text(),bytes);
  }
  const afterMerge=await migrate();
  assert.deepEqual(afterMerge.errors,[]);
  assert.equal(afterMerge.articles,0);
  assert.equal(afterMerge.attachments,0);
  assert.equal(afterMerge.notes,0);
  console.log('PASS real API: standalone rich note, A to B to C, old citekey, ID and original file links');
  const distinct = JSON.stringify([{key:'DISTINCT',title:'Two original attachment identities',attachments:[
    {key:'FILE1',title:'First copy',path:'first.bin'},
    {key:'FILE2',title:'Second copy',path:'second.bin'},
  ]}]);
  const migrateDistinct=(second='same')=>migrateZoteroBundle({
    contents:distinct,plan:parseZoteroBundle(distinct),sourceLabel:'distinct-test',persistProgress:true,
    files:[new File(['same'],'first.bin'),new File([second],'second.bin')],
    request,upload,noteText:value=>value,progress:()=>{},
  });
  const distinctFirst=await migrateDistinct();
  assert.deepEqual(distinctFirst.errors,[]);
  assert.equal(distinctFirst.attachments,2);
  const distinctArticle=distinctFirst.mappings.find(row=>row.type==='article').target;
  const originals=(await request('GET','/bib/articles/'+distinctArticle)).attachments;
  assert.equal(originals.length,2);
  assert.equal(originals[0].storage_hash,originals[1].storage_hash);
  assert.notEqual(originals[0].key,originals[1].key);
  assert.equal((await migrateDistinct()).counts.attachment.reused,2);
  const violation=await migrateDistinct('changed');
  assert.equal(violation.counts.attachment.failed,1);
  assert.equal((await request('GET','/bib/articles/'+distinctArticle)).attachments.length,2);
  console.log('PASS real API: identical bytes retain distinct attachment keys and changed bytes are rejected');
  if (process.env.BIB_TEST_LARGE === '1') {
    const items = Array.from({ length: 2001 }, (_, i) => ({ key: 'S'+i, title: '合成记录 '+i, itemType: 'book' }));
    items[0].creators = [{creatorType:'translator', name:'译者'}];
    items[0].date = '2022-04-28';
    items[0].attachments = [{key:'large',path:'large.bin',title:'Supplement'}];
    const contents = JSON.stringify({ items });
    const bytes = new Uint8Array(51 * 1024 * 1024);
    bytes[bytes.length - 1] = 1;
    const original = createHash('sha256').update(bytes).digest('hex');
    const execute = () => migrateZoteroBundle({
      contents, plan:parseZoteroBundle(contents), sourceLabel:'large-test', persistProgress:true, files:[new File([bytes],'large.bin')],
      request, upload, noteText: value=>value, progress:()=>{},
    });
    failPartOnce=true;
    const interrupted=await execute();
    assert.match(interrupted.errors[0],/Simulated connection loss/);
    assert.equal(interrupted.articles,2001);
    assert.deepEqual(sentParts,[0,1]);
    sentParts=[];
    const report=await execute();
    assert.deepEqual(report.errors,[]);
    assert.equal(report.articles,0);
    assert.deepEqual(sentParts,[2,3,4,5,6]);
    assert.equal(report.attachments,1);
    const record=await request('GET','/bib/articles/'+report.mappings[0].target);
    assert.equal(record.article.extra_fields['zotero.date'],'2022-04-28');
    assert.equal(JSON.parse(record.article.extra_fields['zotero.creators'])[0].creatorType,'translator');
    const response=await fetch(origin+'/api/v1/bib/articles/'+record.article.id+'/attachments/'+record.attachments[0].key+'/raw');
    assert.equal(response.status,200);
    const digest=createHash('sha256');
    for await (const chunk of response.body) digest.update(chunk);
    assert.equal(digest.digest('hex'),original);
    const retried=await execute();
    assert.deepEqual(retried.errors,[]);
    assert.equal(retried.counts.article.reused,2001);
    assert.equal(retried.attachments,0);
    assert.equal((await request('GET','/bib/articles')).total,2003);
    const rollback = '/bib/import/zotero-rollback?source_library=large-test';
    const preview = await request('GET',rollback);
    const applied = await request('POST',rollback,{revision:preview.revision,generation:preview.generation});
    assert.equal(applied.cleanup_pending,false);
    assert.equal((await request('GET', '/bib/articles')).total,2);
    console.log('PASS real API: 2001 records, 51 MiB resume and SHA-256, repeat without duplicates, whole migration rollback');
  }
  console.log('PASS real API: Zotero metadata/collection/note/attachment migration, idempotent retry, type fields, raw download, trash/restore, stale revision protection');
} finally { host.kill(); if (host.exitCode === null) await once(host, 'exit'); }

import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
const bundled = async name => {
  const result = await build({stdin:{ resolveDir:process.cwd(),contents:`
    import i18next from 'i18next';
    import en from './src/i18n/locales/en/bibliography.json';
    import zh from './src/i18n/locales/zh/bibliography.json';
    await i18next.init({lng:'en',resources:{en:{bibliography:en},zh:{bibliography:zh}}});
    export {i18next};
    export * from './src/features/bibliography/${name}.ts';
  `},bundle:true,platform:'node',format:'esm',write:false});
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
};
const {i18next,parseZoteroBundle,matchBundleFile,safeBundlePath}=await bundled('zotero-bundle-model');
const {migrateZoteroBundle}=await bundled('zotero-bundle-runner');
const contents=JSON.stringify({items:[
  {key:'PAPER',data:{itemType:'journalArticle',title:'Paper',collections:['CHILD'],notes:[{key:'INLINE',note:'Inline note'}],attachments:[{key:'PDF',path:'files/PAPER/article.pdf',title:'Original PDF'}]}},
  {key:'NOTE',data:{itemType:'note',parentItem:'PAPER',note:'Child note'}},
  {key:'UNSAFE',data:{itemType:'attachment',parentItem:'PAPER',path:'../../secret.txt'}},
],collections:{ROOT:{name:'Parent'},CHILD:{name:'Child',parentCollection:'ROOT',items:['PAPER']}}});
const plan=parseZoteroBundle(contents);
assert.equal(plan.records.length,1);assert.equal(plan.records[0].notes.length,2);assert.equal(plan.records[0].attachments.length,2);
assert.equal(plan.collections[1].parent,'ROOT');
for(const path of ['/etc/passwd','../secret','a/../../secret','C:\\secret','https://example.org/file','file:///tmp/x'])assert.equal(safeBundlePath(path),null);
const file=new File(['PDF fixture'],'article.pdf',{type:'application/pdf'});
Object.defineProperty(file,'webkitRelativePath',{value:'Export/files/PAPER/article.pdf'});
assert.equal(matchBundleFile('files/PAPER/article.pdf',[file]),file);
assert.equal(matchBundleFile('/etc/passwd',[file]),null);
assert.equal(matchBundleFile('other/article.pdf',[file]),null);
assert.throws(()=>matchBundleFile('files/PAPER/article.pdf',[file,file]),/Ambiguous/);
assert.throws(()=>parseZoteroBundle(JSON.stringify({items:[{title:'x'}],collections:{a:{name:'a',parentCollection:'b'},b:{name:'b',parentCollection:'a'}}})),/cycle/);
assert.throws(()=>parseZoteroBundle(JSON.stringify({items:[{key:'same',title:'x'},{key:'same',title:'y'}]})),/Duplicate source/);
const collections=[],notes=[],attachments=[],calls=[];let imported=false,failUpload=true;
const request=async(method,path,body)=>{
  calls.push({method,path,body});
  if(path==='/bib/import/commit'){const imported_ids=imported?[]:['stored'];imported=true;return{imported_ids,skipped_ids:[]};}
  if(path==='/bib/import/preview')return{records:[{index:0,duplicate_id:'stored',article:{id:'imported',title:'Paper'},warnings:['Non-author contributor roles are not mapped']}]};
  if(path==='/bib/collections'&&method==='GET')return{collections};
  if(path==='/bib/collections'&&method==='POST'){const collection={...body,id:`collection-${collections.length}`};collections.push(collection);return{collection};}
  if(path==='/bib/articles/stored'&&method==='GET')return{annotations:notes.map(note=>({...note})),attachments:[...attachments],fulltext:{attachment_key:'existing-preferred'}};
  if(path==='/bib/articles/stored/annotations'&&method==='POST'){const annotation={id:`note-${notes.length}`,content:body.content,tags:[]};notes.push(annotation);return{annotation};}
  if(path.startsWith('/bib/annotations/')&&method==='PATCH'){assert.ok(body.tags.length <= 50 && body.tags.every(tag => tag.length > 0 && tag.length <= 80), 'Match API annotation tag limits');const note=notes.find(value=>value.id===path.split('/').pop());note.tags=body.tags;return{annotation:note};}
  if(path.endsWith('/articles')&&method==='POST')return{ok:true};
  throw new Error(`Unexpected ${method} ${path}`);
};
const upload=async(id,file,options)=>{
  assert.equal(id,'stored');assert.equal(options.preferred,false);assert.equal(options.title,'Original PDF');
  if(failUpload)throw new Error('Temporary upload error');
  attachments.push({storage_hash:createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex')});return{};
};
const run=()=>migrateZoteroBundle({contents,plan,files:[file],sourceLabel:'My Zotero',request,upload,noteText:value=>value,progress:()=>{}});
const failed=await run();
assert.ok(failed.warnings.includes('Paper: Non-author contributor roles are not mapped'));
assert.equal(failed.notes,2);assert.equal(failed.collections,2);assert.equal(failed.errors.length,1);assert.match(failed.errors[0],/Temporary upload/);
assert.equal(collections[1].parent_id,collections[0].id);assert.ok(failed.warnings.some(value=>value.includes('../../secret')));
assert.ok(notes.every(value=>value.tags[0].startsWith('zotero-note:')));
failUpload=false;
// Exercise both sides of the size check without allocating a GiB.
Object.defineProperty(file, 'size', { value: 1024 ** 3 + 1, configurable: true });
const oversized = await run();
assert.equal(oversized.attachments, 0);
assert.ok(oversized.warnings.some(value => value.includes('1 GiB')));
Object.defineProperty(file, 'size', { value: 1024 ** 3 });

const retry=await run();assert.equal(retry.notes,0);assert.equal(retry.collections,0);assert.equal(retry.attachments,1);assert.equal(retry.errors.length,0);
const again=await run();assert.equal(again.attachments,0);assert.equal(notes.length,2);assert.equal(collections.length,2);
assert.ok(calls.some(call=>call.path===`/bib/collections/${collections[1].id}/articles`&&call.body.article_id==='stored'));
console.log('PASS Zotero bundle: parent mapping, hierarchy, path traversal/ambiguity rejection, note provenance, partial retry, attachment hash dedup and preferred-file preservation');

await i18next.changeLanguage('zh');
assert.throws(()=>matchBundleFile('files/PAPER/article.pdf',[file,file]),error=>error.message===i18next.t('bibliography:zoteroModel.ambiguousPath',{path:'files/PAPER/article.pdf'}) && /[一-龥]/.test(error.message));

const { metadataBatches, repairZoteroParent } = await bundled('zotero-bundle-model');
const broken = parseZoteroBundle(JSON.stringify([
  {key:'P',itemType:'book',title:'Known parent'},
  {key:'A',itemType:'attachment',parentItem:'MISSING',path:'files/lost.pdf'},
  {key:'N',itemType:'annotation',parentItem:'A',annotationType:'highlight'},
]));
assert.equal(repairZoteroParent(broken,'A','unknown'),null);
const repaired=repairZoteroParent(broken,'A','P');
assert.equal(broken.unmatched.length,2);
assert.equal(repaired.unmatched.length,0);
assert.deepEqual(repaired.records[0].attachments[0].annotations.map((row)=>row.key),['N']);
assert.equal(JSON.parse(metadataBatches(repaired)[0].contents)[0].attachments[0].parentItem,'MISSING');
console.log('PASS explicit orphan repair retains original provenance and dependent annotation');
const { migrationCsv } = await bundled('zotero-bundle-runner');
const { normalizeBoxes } = await bundled('zotero-geometry');
assert.throws(() => normalizeBoxes([[0, 0, 500, 1]], [0, 0, 100, 100]), /outside/);
for (const count of [1999, 2000, 2001]) {
  const input = JSON.stringify(Array.from({length:count}, (_,i)=>({key:'key-'+i, title:'文献 '+i})));
  const large = parseZoteroBundle(input);
  const batches = metadataBatches(large);
  assert.deepEqual(batches.map(b=>b.count), count>2000 ? [2000,1] : [count]);
  const seen = new Set();
  let attempts = 0;
  const runLarge = () => migrateZoteroBundle({
    contents:input, plan:large, files:[], sourceLabel:'fixture', progress:()=>{},
    request:async (method,path,body)=>{
      if (path==='/bib/collections') return {collections:[]};
      const rows=JSON.parse(body.contents);
      if (path==='/bib/import/preview') return {records:rows.map(({key},index)=>({index,duplicate_id:seen.has(key)?key:null}))};
      assert.equal(path,'/bib/import/commit');
      attempts++;
      for (const row of rows) {
        assert.ok(!seen.has(row.key));
        seen.add(row.key);
      }
      if (count===2001 && attempts===1) throw new Error('Lost response');
      return {imported_ids:rows.map(row=>row.key)};
    }
  });
  let report=await runLarge();
  if (count===2001) {
    assert.match(report.errors[0], /Lost response/);
    report=await runLarge();
    assert.deepEqual(report.counts.article,{reused:2000,created:1});
  }
  assert.equal(seen.size,count);
  assert.equal(report.mappings.length,count);
  assert.equal(report.mappings.at(-1).target,'key-'+(count-1));
  assert.equal((await runLarge()).articles,0);
  assert.equal(attempts,batches.length);
}
for (const size of [49,50,51]) {
  const largeFile = new File([new Uint8Array(size*1024*1024)],'same.pdf');
  const input = JSON.stringify({items:[
    {key:'paper',title:'中文译著',attachments:[{key:'att',path:'same.pdf'}]},
    {key:'ann',itemType:'annotation',parentItem:'att',annotationType:'highlight',annotationText:'quote',
      annotationComment:'comment',annotationPosition:JSON.stringify({pageIndex:0,rects:[[10,20,110,120]],nextPageRects:[[10,20,30,30]]})},
    {key:'=unsafe',itemType:'note',parentItem:'missing',note:'<b>Standalone</b>'},
  ]});
  const records=[],stored=[];
  const execute=()=>migrateZoteroBundle({
    contents:input,plan:parseZoteroBundle(input),sourceLabel:'fixture',files:[largeFile],progress:()=>{},
    upload:async(id,file)=>{
      assert.equal(file.size,size*1024*1024);
      const attachment={key:'file-key',storage_hash:createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex')};
      stored.push(attachment);
      return {attachment};
    },
    openPdf:async()=>({view:async()=>[10,20,210,220],close:async()=>{}}),
    request:async(method,path,body)=>{
      if (path==='/bib/import/preview') return {records:[{index:0,duplicate_id:'paper'}]};
      if (path==='/bib/collections') return {collections:[]};
      if (path==='/bib/articles/paper') return {annotations:[...records],attachments:stored};
      assert.equal(path,'/bib/articles/paper/attachments/file-key/annotations');
      const annotation={...body,id:'id'+body.page};
      records.push(annotation);
      return {annotation};
    }
  });
  const initial=await execute();
  assert.deepEqual(initial.errors,[]);
  assert.equal(initial.counts.annotation.created,1);
  assert.equal(initial.unmatched[0].data.note,'<b>Standalone</b>');
  assert.match(migrationCsv(initial), /'=unsafe/);
  assert.equal((await execute()).counts.annotation.reused,1);
  assert.equal(stored.length,1);
  assert.deepEqual(records.map(r=>r.page),[1,2]);
  assert.equal(records[0].comment,'comment');
  assert.deepEqual(records[0].rects,[{left:0,top:0,width:0.5,height:0.5,space:'pdf'}]);
}
console.log('PASS Zotero boundaries: 1999–2001 records, lost response, 49–51 MiB, cross-page geometry and repeat import');

const standaloneInput=JSON.stringify([{key:'N',data:{itemType:'note',note:'<i>保留</i>'}}]);
const standalonePlan=parseZoteroBundle(standaloneInput);
assert.equal(standalonePlan.standaloneNotes.length,1);
assert.equal(metadataBatches(standalonePlan).length,0);
const standaloneReport=await migrateZoteroBundle({
  contents:standaloneInput,plan:standalonePlan,sourceLabel:'A',files:[],noteText:()=> '保留',progress:()=>{},
  request:async(method,path,body)=>{
    assert.equal(path,'/bib/import/zotero-notes');
    assert.equal(body.original.note,'<i>保留</i>');
    return {key:'saved-note',created:true};
  }
});
assert.deepEqual(standaloneReport.errors,[]);
assert.equal(standaloneReport.notes,1);
assert.equal(standaloneReport.articles,0);
console.log('PASS standalone rich note with no article');

const pausedInput = JSON.stringify({
  items: [{key:'P',title:'Paper',collections:['C']}],
  collections: {C:{name:'Collection',items:['P','missing']}},
});
const pausedReport = await migrateZoteroBundle({
  contents:pausedInput,plan:parseZoteroBundle(pausedInput),sourceLabel:'fixture',files:[],
  progress:()=>{},shouldPause:()=>true,request:async()=>assert.fail('Pause should prevent writes'),
});
assert.equal(pausedReport.paused,true);
assert.deepEqual(pausedReport.counts.membership,{skipped:1,pending:1});
assert.equal(pausedReport.counts.article.pending,1);
assert.equal(pausedReport.counts.collection.pending,1);
console.log('PASS paused migration accounts for pending and unmatched collection memberships');
const {scanZoteroFile, streamBatches, sourceDigest, sourceChunks}=await bundled('zotero-stream');
for (const sample of [contents,JSON.stringify(JSON.parse(contents).items)]) {
  const input=new File([sample],'fixture.json');
  const scanned=await scanZoteroFile(input);
  assert.deepEqual(scanned.collections,parseZoteroBundle(sample).collections);
  assert.deepEqual(await Array.fromAsync(streamBatches(scanned,input)),metadataBatches(parseZoteroBundle(sample)));
}
await assert.rejects(scanZoteroFile(new Blob(['{"items":[{"title":"truncated"}'])));
if (process.env.BIB_TEST_LARGE) {
  const part='x'.repeat(1024*1024)+'😀';
  const chunks=['{"items":[',...Array.from({length:129},(_,i)=>(i?',':'')+JSON.stringify({key:'K'+i,title:'书'+i,abstractNote:part})),']}'];
  const hash=createHash('sha256');
  for(const chunk of chunks) hash.update(chunk);
  const input=new File(chunks,'large.json');
  chunks.length=0;
  input.text=input.arrayBuffer=()=>{throw new Error('whole-file read')};
  const scanned=await scanZoteroFile(input);
  assert.equal(scanned.records.length,129);
  assert.equal(await sourceDigest(input),hash.digest('hex'));
  let index=0;
  for await(const batch of streamBatches(scanned,input)){
    assert.equal(batch.offset,index);
    assert(Buffer.byteLength(batch.contents)<=8388608);
    for(const row of JSON.parse(batch.contents)){
      assert.equal(row.title,'书'+index++);
      assert.equal(row.abstractNote,part);
    }
  }
  assert.equal(index,129);
  console.log('PASS 129 MiB streamed metadata, bounded requests and SHA-256');
}

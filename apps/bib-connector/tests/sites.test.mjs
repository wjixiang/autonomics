import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
const {chromium,firefox}=createRequire(new URL('../../gui/package.json',import.meta.url))('playwright');
const sites=['pubmed.ncbi.nlm.nih.gov','arxiv.org','www.nature.com','www.science.org','link.springer.com','onlinelibrary.wiley.com','www.sciencedirect.com','ieeexplore.ieee.org','dl.acm.org','kns.cnki.net','www.wanfangdata.com.cn'];
for(const [name,browserType,path] of [['Chromium',chromium,'/usr/bin/chromium'],['Chrome',chromium,'/opt/google/chrome/chrome'],['Edge',chromium,process.env.BIB_EDGE || '/opt/microsoft/msedge/msedge'],['Firefox',firefox,firefox.executablePath()]]){
  test(name+' · synthetic list, detail and inert snapshot on 11 hosts',{skip:!existsSync(path)},async()=>{
    const browser=await browserType.launch({executablePath:path});
    try{
      const page=await browser.newPage();
      await page.addScriptTag({content:(await readFile(new URL('../translators.js',import.meta.url),'utf8')).replaceAll('export ','')});
      for(const host of sites){
        const result=await page.evaluate(host=>{
          const url='https://'+host;
          const href=host.startsWith('pubmed')?'/123/':host==='arxiv.org'?'/abs/2401.10001':'/article/123';
          const doc=html=>new DOMParser().parseFromString(html,'text/html');
          const list=doc([1,2].map(i=>'<h2><a class="docsum-title" href="'+href+i+'">Paper '+i+'</a></h2>').join(''));
          if(host.startsWith('pubmed'))list.querySelectorAll('a').forEach((a,i)=>a.setAttribute('href','/'+(i+1)+'/'));
          const detail=doc('<meta name="citation_title" content="Paper"><meta name="citation_doi" content="10.1111/fixture"><body>Evidence<script>alert(1)</script><form>secret</form></body>');
          return [detectWeb(list,url+'/search')?.translator.doWeb(list,url+'/search')?.multiple?.length,detectWeb(detail,url+href)?.translator.doWeb(detail,url+href)?.items?.[0].title,snapshot(detail)];
        },host);
        assert.deepEqual(result,[2,'Paper','Evidence'],host);
      }
    }finally{await browser.close();}
  });
}

import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';
import {brotliDecompressSync,gunzipSync} from 'node:zlib';
import {compileGuide,loadGuide,checkManifest,assetBudget,digest,featureAssets,staticClosure} from '../delivery/compiler.js';
import {openGuide} from '../delivery/http.js';
import {scenario,scenarioList} from '../observatory/scenarios.js';

let dir,lazy,eager;
before(async()=>{
  dir=await fs.mkdtemp(path.join(os.tmpdir(),'guide-delivery-'));
  lazy=await compileGuide(path.join(dir,'lazy'));
  eager=await compileGuide(path.join(dir,'eager'),'eager');
});
after(async()=>fs.rm(dir,{recursive:true,force:true}));

function request(url,headers={},method='GET',body) {
  return new Promise((resolve,reject)=>{
    const req=http.request(url,{headers,method},response=>{
      const chunks=[];
      response.on('data',chunk=>chunks.push(chunk));
      response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks)}));
      response.on('error',reject);
    });
    req.on('error',reject);
    req.end(body);
  });
}

function openStream(url) {
  return new Promise((resolve,reject)=>{
    const req=http.get(url,response=>{
      if(response.statusCode!==200) {
        reject(new Error('更新流状态 '+response.statusCode));
        return;
      }
      response.setEncoding('utf8');
      let buffer='';
      const events=[];
      response.on('data',chunk=>{
        buffer+=chunk;
        const parts=buffer.split('\n\n');
        buffer=parts.pop();
        for(const part of parts) {
          if(part.startsWith('event: graph')) events.push(part);
        }
      });
      resolve({events,close:()=>response.destroy()});
    });
    req.on('error',reject);
  });
}

async function waitEvents(stream,count) {
  const deadline=Date.now()+3000;
  while(stream.events.length<count) {
    if(Date.now()>deadline) throw new Error('等待通道变更通知超时');
    await sleep(10);
  }
}

test('real feature build has distinct script identity and accounts for shared dependencies',async()=>{
  const a=assetBudget(lazy);
  const b=assetBudget(eager);
  assert.notEqual(a.identity,b.identity);
  assert.ok(a.initialGzip<b.initialGzip);
  assert.ok(a.routeGzip>0);
  assert.ok(a.slotsGzip>0);
  assert.equal(b.routeGzip,0);
  assert.equal(b.slotsGzip,0);
  assert.equal(b.initialGzip,b.allScriptGzip);
  assert.ok(featureAssets(lazy,'route').has(lazy.features.route));
  assert.ok(featureAssets(lazy,'slots').has(lazy.features.slots));
  assert.ok(!featureAssets(lazy,'route').has(lazy.features.slots));
  assert.ok(!staticClosure(lazy,lazy.entrance).has(lazy.features.route));
  assert.equal(a.allScriptGzip,a.initialGzip+a.routeGzip+a.slotsGzip-a.sharedDeferredGzip);
  assert.deepEqual(await loadGuide(path.join(dir,'lazy')),lazy);
  assert.deepEqual(await loadGuide(path.join(dir,'eager')),eager);
  const html=await fs.readFile(path.join(dir,'lazy','index.html'),'utf8');
  assert.ok(html.includes('/'+lazy.entrance));
  for(const [name,info] of Object.entries(lazy.assets)) {
    const bytes=await fs.readFile(path.join(dir,'lazy',name));
    assert.equal(bytes.length,info.bytes);
    assert.equal(digest(bytes),info.hash);
  }
});

test('immutable build is idempotent and broken resource cannot be served',async()=>{
  assert.equal((await compileGuide(path.join(dir,'lazy'))).identity,lazy.identity);
  await assert.rejects(compileGuide(path.join(dir,'lazy'),'eager'),/其他版本/);
  const clone=path.join(dir,'broken');
  await fs.cp(path.join(dir,'lazy'),clone,{recursive:true});
  await fs.appendFile(path.join(clone,lazy.entrance),'\n//changed');
  await assert.rejects(loadGuide(clone),/内容不匹配/);
  await assert.rejects(openGuide(clone),/内容不匹配/);
  const manifest=structuredClone(lazy);
  manifest.assets[manifest.entrance].bytes++;
  assert.throws(()=>checkManifest(manifest),/身份/);
  const dangling=structuredClone(lazy);
  dangling.assets[dangling.entrance].imports.push('unknown.js');
  assert.throws(()=>checkManifest(dangling),/未知脚本/);
  assert.throws(()=>featureAssets(lazy,'other'),/未知功能/);
});

test('local publication negotiates actual compressed bytes and content identities',async()=>{
  const server=await openGuide(path.join(dir,'lazy'));
  try {
    const doc=await request(server.url);
    assert.equal(doc.status,200);
    assert.equal(doc.headers['cache-control'],'no-store');
    assert.equal(doc.headers['x-guide-identity'],lazy.identity);
    const url=server.url+'/'+lazy.entrance;
    const info=lazy.assets[lazy.entrance];
    const gzip=await request(url,{'Accept-Encoding':'gzip'});
    assert.equal(gzip.headers['content-encoding'],'gzip');
    assert.equal(gzip.body.length,info.gzip);
    assert.equal(digest(gunzipSync(gzip.body)),info.hash);
    const br=await request(url,{'Accept-Encoding':'br,gzip;q=0.1'});
    assert.equal(br.headers['content-encoding'],'br');
    assert.equal(br.body.length,info.brotli);
    assert.equal(digest(brotliDecompressSync(br.body)),info.hash);
    const plain=await request(url,{'Accept-Encoding':'br;q=0, gzip;q=0'});
    assert.equal(plain.headers['content-encoding'],undefined);
    assert.equal(digest(plain.body),info.hash);
    assert.match(plain.headers['cache-control'],/immutable/);
    assert.equal(plain.headers.vary,'Accept-Encoding');
    assert.equal(server.requests.length,4);
    assert.ok(server.requests.every(record=>record.status===200&&record.ended>=record.started));
    assert.equal(server.requests[1].length,info.gzip);
  } finally {
    await server.stop();
  }
});

test('directory graph and slots honour independent service contracts and measured delays',async()=>{
  const server=await openGuide(path.join(dir,'lazy'),{extra:12,closedEdges:['edge-8'],graphDelay:50,windowsDelay:40});
  try {
    const directory=await request(server.url+'/data/services');
    const json=JSON.parse(directory.body);
    assert.equal(json.services.length,19);
    assert.equal(json.version,server.community.version);
    assert.equal(directory.headers['cache-control'],'no-store');
    const graph=await request(server.url+'/data/graph');
    assert.deepEqual(JSON.parse(graph.body),server.community.graph);
    assert.ok(!JSON.parse(graph.body).edges.some(item=>item.id==='edge-8'));
    const slots=await request(server.url+'/data/windows/care');
    const list=JSON.parse(slots.body);
    assert.ok(list.length>0&&list.every(item=>item.service==='care'));
    assert.equal(server.requests[2].length,slots.body.length);
    assert.ok(server.requests[1].ended-server.requests[1].started>=45);
    assert.ok(server.requests[2].ended-server.requests[2].started>=35);
    const empty=await request(server.url+'/data/windows/extra-1');
    assert.deepEqual(JSON.parse(empty.body),[]);
    const missing=await request(server.url+'/data/windows/missing');
    assert.equal(missing.status,404);
    const method=await request(server.url+'/data/services',{},'POST');
    assert.equal(method.status,405);
    assert.equal((await request(server.url+'/unknown.js')).status,404);
    assert.equal((await request(server.url+'/data/windows/%FF')).status,400);
    assert.deepEqual(server.requests.slice(-4).map(row=>row.status),[404,405,404,400]);
  } finally {
    await server.stop();
  }
  await assert.rejects(openGuide(path.join(dir,'lazy'),{graphDelay:-1}),/延迟/);
});

test('channel outage and recovery are simulated within one session and pushed to clients',async()=>{
  const server=await openGuide(path.join(dir,'lazy'));
  try {
    const before=JSON.parse((await request(server.url+'/data/graph')).body);
    assert.equal(before.version,'demo-1:');
    assert.equal(before.edges.length,22);
    const stream=await openStream(server.url+'/data/updates');
    const post=body=>request(server.url+'/control/edges',{'Content-Type':'application/json'},'POST',JSON.stringify(body));
    try {
      const outage=await post({closed:['edge-8']});
      assert.equal(outage.status,200);
      assert.deepEqual(JSON.parse(outage.body.toString()),{version:'demo-1:edge-8',changed:true});
      await waitEvents(stream,1);
      assert.match(stream.events[0],/"demo-1:edge-8"/);
      const during=JSON.parse((await request(server.url+'/data/graph')).body);
      assert.equal(during.version,'demo-1:edge-8');
      assert.equal(during.edges.length,21);
      assert.ok(!during.edges.some(edge=>edge.id==='edge-8'));
      const noop=await post({closed:['edge-8']});
      assert.equal(JSON.parse(noop.body.toString()).changed,false);
      await sleep(120);
      assert.equal(stream.events.length,1);
      const restore=await post({closed:[]});
      assert.equal(JSON.parse(restore.body.toString()).changed,true);
      await waitEvents(stream,2);
      assert.match(stream.events[1],/"demo-1:"/);
      const restored=JSON.parse((await request(server.url+'/data/graph')).body);
      assert.equal(restored.edges.length,22);
      const invalid=await post({closed:['missing']});
      assert.equal(invalid.status,400);
      const duplicated=await post({closed:['edge-8','edge-8']});
      assert.equal(duplicated.status,400);
      const wrongMethod=await request(server.url+'/control/edges');
      assert.equal(wrongMethod.status,405);
      assert.ok(server.requests.every(record=>!record.path.startsWith('/control/')&&record.path!=='/data/updates'));
    } finally {
      stream.close();
    }
  } finally {
    await server.stop();
  }
});

test('scenario validation specifies real browser bounds with ordered features',()=>{
  const spec=scenario({name:'meal',service:'canteen',actions:['slots']});
  assert.equal(spec.day,1);
  assert.equal(spec.minutes,600);
  assert.equal(spec.cpu,1);
  assert.deepEqual(spec.actions,['slots']);
  assert.equal(spec.people,1);
  assert.throws(()=>scenario({...spec,service:'missing'}),/轨迹/);
  assert.throws(()=>scenario({...spec,actions:['slots','route']}),/先规划/);
  assert.throws(()=>scenario({...spec,actions:['route','route']}),/轨迹/);
  assert.throws(()=>scenario({...spec,day:8}),/日期/);
  assert.throws(()=>scenario({...spec,cpu:10}),/工况/);
  assert.throws(()=>scenario({...spec,width:100}),/工况/);
  assert.throws(()=>scenario({...spec,textScale:2}),/工况/);
  assert.throws(()=>scenario({...spec,people:0}),/工况/);
  assert.throws(()=>scenario({...spec,closedEdges:['edge-8','edge-8']}),/关闭通道/);
  assert.throws(()=>scenarioList([spec,spec]),/重复/);
  assert.throws(()=>scenarioList([]),/数量/);
  const changing=scenario({name:'outage',disruptions:[{closedEdges:['edge-8']},{closedEdges:[]}]});
  assert.deepEqual(changing.disruptions,[{closedEdges:['edge-8']},{closedEdges:[]}]);
  assert.throws(()=>scenario({name:'x1',disruptions:[{closedEdges:['edge-8']},{closedEdges:['edge-8']}]}),/未改变/);
  assert.throws(()=>scenario({name:'x2',disruptions:[{closedEdges:['edge-8','edge-8']}]}),/变更通道/);
  assert.throws(()=>scenario({name:'x3',disruptions:[{closedEdges:['missing']}]}),/未知通道/);
  assert.throws(()=>scenario({name:'x4',disruptions:[{closedEdges:['edge-8']},{closedEdges:[]},{closedEdges:['edge-8']},{closedEdges:[]}]}),/变更序列/);
});

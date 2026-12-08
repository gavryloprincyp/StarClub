import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import crypto from 'node:crypto';
const pause = ms => new Promise(r=>setTimeout(r,ms));
async function freePort() {
  const server=net.createServer(); server.listen(0,'127.0.0.1'); await once(server,'listening');
  const port=server.address().port; await new Promise(r=>server.close(r)); return port;
}
const cleanEnv = {...process.env};
for (const key of Object.keys(cleanEnv)) if (/^RAILWAY_|^(DATABASE_URL|POSTGRES_URL|DATABASE_FILE|BOT_TOKEN|NODE_OPTIONS|CORE_API_URL|ADMIN_INTERNAL_URL|RUN_BOT|STARCLUB_ROLE|ADMIN_API_KEY|ONE_C_API_TOKEN)$/.test(key)) delete cleanEnv[key];
const testBotToken='987654321:synthetic-local-test-token';
function signedInitData(token) {
  const params=new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),user:JSON.stringify({id:99987654321,first_name:'Split test'})});
  const data=[...params.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join('\n');
  const secret=crypto.createHmac('sha256','WebAppData').update(token).digest();
  params.set('hash',crypto.createHmac('sha256',secret).update(data).digest('hex'));
  return params.toString();
}
const baseEnv={...cleanEnv,BOT_TOKEN:testBotToken,NODE_ENV:'test',RUN_BOT:'false',ALLOW_DEV_LOGIN:'true',ADMIN_API_KEY:'split-admin-test',ONE_C_API_TOKEN:'split-1c-test',STARCLUB_LOCAL_TEST:'true'};
async function stop(child) { if (!child || child.exitCode!==null || child.signalCode!==null) return; const exited=once(child,'exit'); child.kill('SIGTERM'); const timer=setTimeout(()=>child.kill('SIGKILL'),4000); try {await exited;} finally {clearTimeout(timer);} }
async function waitFor(url,child) { for(let i=0;i<100;i++){if(child.exitCode!==null)throw Error(`Process exited: ${child.logs}`); try{if((await fetch(url,{signal:AbortSignal.timeout(500)})).ok)return;}catch{} await pause(100);}throw Error(`Service not ready: ${child.logs}`); }
function launch(args,env) {const child=spawn(process.execPath,args,{env:{...baseEnv,...env},stdio:['ignore','pipe','pipe']});child.logs='';for(const stream of [child.stdout,child.stderr]) stream.on('data',b=>child.logs+=b.toString());return child;}
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/P1sAAAAASUVORK5CYII=';
test('three processes: unchanged 1C, client and admin API; binary proxy; failure isolation; restart', {timeout:120000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'starclub-split-')); const database=join(dir,'local.sqlite');
  await copyFile('data/star-club.sqlite',database);
  const [wp,ap,mp]=await Promise.all([freePort(),freePort(),freePort()]);
  const workerUrl=`http://127.0.0.1:${wp}`, adminUrl=`http://127.0.0.1:${ap}`, miniUrl=`http://127.0.0.1:${mp}`;
  let w,a,m;
  const admin={'x-admin-key':'split-admin-test'}, oneC={'x-starclub-token':'split-1c-test'};
  const post=(url,body,headers={})=>fetch(url,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
  async function json(r,status=200){assert.equal(r.status,status,await r.clone().text());return r.json();}
  try {
    w=launch(['src/worker-start.js'],{PORT:String(wp),DATABASE_FILE:database}); await waitFor(workerUrl+'/health',w);
    a=launch(['src/gateway-start.js','admin'],{PORT:String(ap),CORE_API_URL:workerUrl});await waitFor(adminUrl+'/__starclub_health',a);
    m=launch(['src/gateway-start.js','miniapp'],{PORT:String(mp),CORE_API_URL:workerUrl,ADMIN_INTERNAL_URL:adminUrl});await waitFor(miniUrl+'/__starclub_health',m);
    assert.equal((await json(await fetch(miniUrl+'/health'))).service,'star-club');
    for(const file of ['/','/app.js','/styles.css','/admin','/admin/','/admin-pc','/admin-desktop','/admin.js?v=84','/admin.css','/assets/star.svg']) assert.equal((await fetch(miniUrl+file)).status,200,file);
    assert.match(await (await fetch(miniUrl+'/admin-desktop')).text(),/desktop-admin-body/);
    assert.match(await (await fetch(miniUrl+'/admin')).text(),/adminLogin/);
    await json(await fetch(miniUrl+'/api/admin/summary'),401);
    await json(await fetch(miniUrl+'/api/admin/summary',{headers:admin}));
    await json(await fetch(adminUrl+'/api/admin/summary',{headers:admin}));
    await json(await post(miniUrl+'/api/1c/products/sync',{}),401);
    for(const [i,price] of [1000,2000,3000,4000].entries()){
      const sync=await json(await post(miniUrl+'/api/1c/products/sync',{store_external_id:`split-store-${i}`,store_name:`Split Store ${i}`,products:[{external_id:'split-product-001',name:'Split test',price_cents:price,barcodes:['4821234567890','4821234567891']}]},oneC)); assert.equal(sync.ok,true);
    }
    const upload=await json(await post(miniUrl+'/api/1c/products/image',{external_id:'split-product-001',image_base64:png},oneC));
    const image=await fetch(miniUrl+upload.image_url);assert.equal(image.status,200); assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'),png);
    const badAuth=await json(await post(miniUrl+'/api/auth/telegram',{initData:signedInitData('987654321:wrong-token')}),401);
    assert.equal(badAuth.detail,'invalid hash');
    const auth=await json(await post(miniUrl+'/api/auth/telegram',{initData:signedInitData(testBotToken)}));
    const client={authorization:`Bearer ${auth.session.token}`};
    const card=await json(await fetch(miniUrl+'/api/client/card',{headers:client}));
    for(const [i,price] of [1000,2000,3000,4000].entries()){
      const result=await json(await fetch(miniUrl+`/api/client/price-check?barcode=4821234567890&store_id=split-store-${i}`,{headers:client})); assert.equal(result.product.price_cents,price);
    }
    const receipt={id:'split-receipt-001',card_number:card.card.card_number,store_id:'split-store-0',total_cents:1000,items:[{external_product_id:'split-product-001',name:'Split test',qty:1,price_cents:1000,line_total_cents:1000}]};
    const first=await json(await post(miniUrl+'/api/1c/receipts',receipt,oneC));assert.equal(first.ok,true);assert.equal(first.skipped,undefined);
    const duplicate=await json(await post(miniUrl+'/api/1c/receipts',receipt,oneC));assert.equal(duplicate.duplicate,true);
    for(const api of ['/api/client/me','/api/client/receipts','/api/client/reward-qrs','/api/client/progress','/api/client/support/tickets'])await json(await fetch(miniUrl+api,{headers:client}));
    for(const api of ['/api/admin/stores','/api/admin/catalog/rewards','/api/admin/audit','/api/admin/settings'])await json(await fetch(miniUrl+api,{headers:admin}));
    await stop(a);a=null;
    assert.equal((await fetch(miniUrl+'/admin')).status,503);
    await json(await fetch(miniUrl+'/api/client/me',{headers:client}));
    a=launch(['src/gateway-start.js','admin'],{PORT:String(ap),CORE_API_URL:workerUrl});await waitFor(adminUrl+'/__starclub_health',a);
    await stop(w);w=null;
    assert.equal((await fetch(miniUrl+'/api/public/stores')).status,503);
    assert.equal((await fetch(miniUrl+'/')).status,200);
    w=launch(['src/worker-start.js'],{PORT:String(wp),DATABASE_FILE:database});await waitFor(workerUrl+'/health',w);
    await json(await fetch(miniUrl+'/api/client/me',{headers:client}));
    const again=await json(await post(miniUrl+'/api/1c/receipts',receipt,oneC));assert.equal(again.duplicate,true);
    assert.equal(Buffer.from(await (await fetch(miniUrl+upload.image_url)).arrayBuffer()).toString('base64'),png);
    await json(await fetch(miniUrl+'/api/admin/summary',{headers:admin}));
  } finally {await Promise.all([stop(m),stop(a),stop(w)]);await rm(dir,{recursive:true,force:true});}
});
test('production worker fails closed without PostgreSQL',async()=>{
  const child=launch(['src/worker-start.js'],{RAILWAY_PROJECT_ID:'test-project',STARCLUB_WORKER_ENABLED:'true',PORT:'0'}); const [code]=await once(child,'exit');assert.notEqual(code,0);assert.match(child.logs,/requires the existing PostgreSQL/);
});

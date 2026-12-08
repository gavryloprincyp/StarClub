import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acquireWorkerLock } from '../src/worker-lock.js';
import { resolveBotWebAppUrl } from '../src/bot.js';
import { readFile } from 'node:fs/promises';

// PostgreSQL advisory lock behavior simulated with two independent sessions.
function fakeDatabase() {
  let owner = null;
  return {
    session(id) { return async strings => {
      assert.match(strings.join(' '), /pg_try_advisory_lock\(78341103\)/);
      if (owner === null || owner === id) { owner = id; return [{locked:true}]; }
      return [{locked:false}];
    }; },
    close(id) { if (owner === id) owner = null; },
    get owner() { return owner; }
  };
}

test('replacement waits until old writer exits, then acquires exclusive lock', async () => {
  const db = fakeDatabase();
  await acquireWorkerLock(db.session('old'));
  let sleeps = 0, notices = 0;
  await acquireWorkerLock(db.session('new'), {onWaiting:()=>notices++, pause:async()=>{
    assert.equal(db.owner,'old');
    if (++sleeps === 3) db.close('old');
  }});
  assert.equal(sleeps,3);
  assert.equal(notices,1);
  assert.equal(db.owner,'new');
});

test('persistent competing writer times out without stealing lock', async () => {
  const db = fakeDatabase(); await acquireWorkerLock(db.session('old'));
  let time=0;
  await assert.rejects(acquireWorkerLock(db.session('new'),{timeoutMs:50,intervalMs:10,now:()=>time,pause:async ms=>{time+=ms;}}),/Timed out/);
  assert.equal(db.owner,'old');
});

test('canceled waiter never acquires lock', async () => {
  const db = fakeDatabase(); await acquireWorkerLock(db.session('old'));
  const controller=new AbortController();
  await assert.rejects(acquireWorkerLock(db.session('new'),{signal:controller.signal,pause:async()=>{controller.abort();db.close('old');}}),{name:'AbortError'});
  assert.equal(db.owner,null);
});

test('database error is not mistaken for a competing writer', async () => {
  await assert.rejects(acquireWorkerLock(async()=>{throw Error('DB unavailable');}),/DB unavailable/);
});

test('worker deployment has no readiness gate that would block old container termination', async () => {
  const config=JSON.parse(await readFile(new URL('../deploy/worker.railway.json',import.meta.url),'utf8'));
  assert.equal(config.deploy.healthcheckPath,undefined);
  assert.equal(config.deploy.overlapSeconds,0);
  assert.equal(config.deploy.numReplicas,1);
  assert.equal(config.deploy.drainingSeconds,60);
});

test('bot uses environment-specific URLs and refuses missing/invalid URL', () => {
  assert.equal(resolveBotWebAppUrl({WEB_APP_URL:'https://test.example.com/',RAILWAY_PUBLIC_DOMAIN:'prod.example.com'}),'https://test.example.com');
  assert.equal(resolveBotWebAppUrl({RAILWAY_PUBLIC_DOMAIN:'staging.example.com'}),'https://staging.example.com');
  assert.equal(resolveBotWebAppUrl({APP_URL:'https://prod.example.com'}),'https://prod.example.com');
  for(const url of ['', 'http://test.example.com','https://user:password@test.example.com','https://test.example.com/admin']) assert.throws(()=>resolveBotWebAppUrl({WEB_APP_URL:url}),/HTTPS origin/);
});

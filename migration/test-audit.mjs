import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
const root = fileURLToPath(new URL('../',import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'starclub-audit-test-'));
const file = path.join(dir,'fixture.sqlite');
const sha = f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const env = {...process.env, DATABASE_FILE:file, DATABASE_URL:'', POSTGRES_URL:'', RUN_BOT:'false'};
for(const k of ['RAILWAY_ENVIRONMENT','RAILWAY_ENVIRONMENT_NAME','RAILWAY_PROJECT_ID','RAILWAY_SERVICE_ID']) delete env[k];
// Run only in a directory without .env: dotenv can fill removed variables.
assert(!fs.existsSync(path.join(root,'.env')), 'Run test in a clean extracted archive, without .env');
function call(args){ return spawnSync(process.execPath,args,{cwd:root,env,encoding:'utf8',maxBuffer:2*1024*1024}); }
try {
  fs.copyFileSync(path.join(root,'data/star-club.sqlite'),file);
  let r=call(['--input-type=module','-e',"import {initDb,closeDb} from './src/db.js'; await initDb(); await closeDb();"]);
  assert.equal(r.status,0,r.stderr);
  const db=new DatabaseSync(file,{enableForeignKeyConstraints:false});
  const t='2026-12-08T00:00:00.000Z';
  try {
    db.exec('BEGIN');
    const store=db.prepare('INSERT INTO stores(id,external_id,name) VALUES(?,?,?)');
    const prod=db.prepare('INSERT INTO products(id,external_id,name,price_cents,updated_at) VALUES(?,?,?,?,?)');
    const bar=db.prepare('INSERT INTO product_barcodes(barcode,product_id,is_primary,created_at,updated_at) VALUES(?,?,?,?,?)');
    const price=db.prepare('INSERT INTO product_store_prices(product_id,store_id,synced_price_cents,created_at,updated_at) VALUES(?,?,?,?,?)');
    for(let j=0;j<4;j++)store.run(`teststore${j}`,`teststore${j}`,`Fixture ${j}`);
    for(let i=0;i<9460;i++){const id=`testprod${i}`;prod.run(id,id,`Товар ${i}`,i,t);for(let j=0;j<4;j++)price.run(id,`teststore${j}`,i+j,t,t);}
    for(let i=0;i<11048;i++)bar.run(String(9000000000000+i),`testprod${i%9460}`,Number(i<9460),t,t);
    db.prepare('INSERT INTO product_images(product_id,mime_type,image_data,updated_at) VALUES(?,?,?,?)').run('testprod1','image/png',Buffer.alloc(300000,197),t);
    db.exec('COMMIT');
  } finally {db.close();}
  const before=sha(file);r=call(['scripts/stage-postgres.mjs','--sqlite',file]);assert.equal(r.status,0,r.stderr);
  const report=JSON.parse(r.stdout.slice(r.stdout.indexOf('{'),r.stdout.lastIndexOf('}')+1));
  assert.equal(Object.keys(report.tables).length,31);
  for(const [name,count] of Object.entries({products:9460,product_barcodes:11048,product_store_prices:37840,product_images:1}))assert.equal(report.tables[name].count,count);
  assert.equal(sha(file),before);
  const corrupt=path.join(dir,'missing-table.sqlite');fs.copyFileSync(file,corrupt);
  const bad=new DatabaseSync(corrupt);bad.exec('DROP TABLE product_images');bad.close();
  r=call(['scripts/stage-postgres.mjs','--sqlite',corrupt]);assert.notEqual(r.status,0);assert.match(r.stderr,/table inventory differs/);
  console.log('PASS: 31 tables; 9460 products; 11048 barcodes; 37840 prices; BLOB; unchanged source; missing table rejected. PostgreSQL server NOT tested.');
} finally {fs.rmSync(dir,{recursive:true,force:true});}

// Non-destructive migration rehearsal. No changes to the running StarClub backend.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import postgres from 'postgres';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
dotenv.config();
const root = fileURLToPath(new URL('../migration/', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const ddl = fs.readFileSync(path.join(root, 'schema.sql'), 'utf8');
const qi = s => '"' + String(s).replaceAll('"', '""') + '"';
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const args = process.argv.slice(2);
const stage = args.includes('--stage');
const local = args.indexOf('--sqlite');
const schemaArg = args.indexOf('--schema');
const schema = schemaArg < 0 ? 'starclub_stage_v1' : args[schemaArg + 1];
const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
assert(/^starclub_stage_[a-z0-9_]{1,40}$/.test(schema || ''), 'Invalid staging schema name; must start starclub_stage_');
assert(!stage || process.env.STARCLUB_STAGE_ALLOW_WRITE === '1', 'Staging writes require STARCLUB_STAGE_ALLOW_WRITE=1; use a restored test database');
assert(!(stage && local >= 0), 'Refusing to stage local data into a remote database. Use authoritative PostgreSQL snapshot.');
assert(local < 0 || args[local + 1], 'Specify SQLite path');
assert(local >= 0 || url, 'DATABASE_URL is required (or use --sqlite PATH for local read-only audit)');
function normalize(v, col, pg = false) {
  if (v === null) { assert(!col.notnull && !col.pk, `Unexpected NULL in ${col.name}`); return null; }
  switch (col.type.toUpperCase()) {
    case 'INTEGER': {
      assert(typeof v === 'bigint' || (pg && typeof v === 'string' && /^-?\d+$/.test(v)) || (typeof v === 'number' && Number.isSafeInteger(v)), `Noninteger value in ${col.name}`);
      const n = BigInt(v); assert(n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER), `Integer outside safe JS range in ${col.name}`); return n.toString();
    }
    case 'REAL': {
      assert(typeof v === 'number' && Number.isFinite(v) || typeof v === 'bigint' && Number.isSafeInteger(Number(v)), `Invalid REAL in ${col.name}`); return String(Number(v));
    }
    case 'TEXT': assert(typeof v === 'string' && !v.includes('\0'), `Unsupported TEXT in ${col.name}`); return v;
    case 'BLOB': assert(v instanceof Uint8Array, `Invalid BLOB in ${col.name}`); return Buffer.from(v).toString('base64');
    default: throw new Error(`Unknown column type: ${col.type}`);
  }
}
function digest(rows) { return sha(rows.sort().join('\n')); }
function hashRow(row, cols, pg = false) { return sha(JSON.stringify(cols.map(col => normalize(row[col.name], col, pg)))); }
function readBig(db, query) { const s = db.prepare(query); s.setReadBigInts(true); return s; }
function inspect(db) {
  const checks = db.prepare('PRAGMA integrity_check').all();
  assert(checks.every(r => Object.values(r)[0] === 'ok'), 'SQLite integrity check failed');
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  assert(JSON.stringify(names) === JSON.stringify(Object.keys(manifest)), 'Snapshot table inventory differs from latest schema; stop, do not discard tables');
  const extras = db.prepare("SELECT type,name FROM sqlite_master WHERE type IN ('view','trigger')").all();
  assert(!extras.length, 'Unexpected persisted triggers or views; manual review required');
  const sequences = Object.fromEntries(readBig(db, 'SELECT name, seq FROM sqlite_sequence').all().map(r => [r.name, r.seq]));
  const result = {};
  for (const name of names) {
    const spec = manifest[name];
    const actual = db.prepare(`PRAGMA table_info(${qi(name)})`).all().map(x => ({name:x.name,type:x.type,notnull:!!x.notnull,pk:x.pk}));
    const byName = arr => [...arr].sort((a,b) => a.name.localeCompare(b.name));
    assert(JSON.stringify(byName(actual)) === JSON.stringify(byName(spec.columns)), `Schema mismatch in ${name}; manual migration required`);
    const hashes = [];
    for (const row of readBig(db, `SELECT * FROM ${qi(name)}`).iterate()) hashes.push(hashRow(row, spec.columns));
    const maximum = spec.identity ? readBig(db, `SELECT COALESCE(MAX(id),0) AS v FROM ${qi(name)}`).get().v : 0n;
    const seq = sequences[name] || 0n;
    result[name] = { count: hashes.length, digest: digest(hashes), sequence: spec.identity ? String(seq > maximum ? seq : maximum) : null };
  }
  // Legacy foreign keys were disabled. Report violations without deleting or repairing records.
  const foreignViolations = db.prepare('PRAGMA foreign_key_check').all();
  const byTable = {};
  for (const row of foreignViolations) byTable[row.table] = (byTable[row.table] || 0) + 1;
  return { tables: result, foreignKeyViolations: byTable };
}
async function copyTable(tx, db, name, spec, expected) {
  const cols = spec.columns;
  const table = `${qi(schema)}.${qi(name)}`;
  let batch = [], bytes = 0;
  async function flush() {
    if (!batch.length) return;
    const params = [];
    const tuples = batch.map(row => '(' + row.map(v => { params.push(v); return '$' + params.length; }).join(',') + ')');
    await tx.unsafe(`INSERT INTO ${table} (${cols.map(c=>qi(c.name)).join(',')}) VALUES ${tuples.join(',')}`, params);
    batch = []; bytes = 0;
  }
  // Materialize small pages; no cursor survives a network await.
  let last = null;
  while (true) {
    const select = last === null ? `SELECT *, rowid AS __sc_rowid FROM ${qi(name)} ORDER BY rowid LIMIT ${cols.some(c=>c.type==='BLOB')?2:128}` : `SELECT *, rowid AS __sc_rowid FROM ${qi(name)} WHERE rowid > ? ORDER BY rowid LIMIT ${cols.some(c=>c.type==='BLOB')?2:128}`;
    const s = readBig(db,select);
    const rows = last === null ? s.all() : s.all(last);
    if (!rows.length) break;
    last = rows.at(-1).__sc_rowid;
    for (const row of rows) {
      const values = cols.map(c => { const v = row[c.name]; normalize(v,c); return typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v) : v; });
      const size = values.reduce((n,v)=>n+(Buffer.isBuffer(v)?v.length:typeof v==='string'?Buffer.byteLength(v):16),0);
      if (batch.length && (batch.length >= 128 || bytes + size > 4*1024*1024)) await flush();
      batch.push(values); bytes += size;
    }
    await flush();
  }
  if (spec.identity) {
    const value = BigInt(expected.sequence);
    await tx.unsafe('SELECT setval(pg_get_serial_sequence($1, $2), $3::bigint, $4::boolean)', [`${schema}.${name}`, 'id', (value > 0n ? value : 1n).toString(), value > 0n]);
  }
  const hashes = [];
  const query = tx.unsafe(`SELECT * FROM ${table}`);
  for await (const rows of query.cursor(128)) for (const row of rows) hashes.push(hashRow(row,cols,true));
  assert(hashes.length === expected.count && digest(hashes) === expected.digest, `Data verification failed for ${name}; staging transaction rolled back`);
  console.log(`Verified ${name}: ${hashes.length} rows`);
}
let client, db, dir;
try {
  let file, checksum, mirrorCounts;
  if (local >= 0) { file = path.resolve(args[local+1]); assert(fs.existsSync(file),'SQLite file not found'); assert(!['-wal','-journal'].some(suffix => fs.existsSync(file+suffix)), 'Use a standalone committed SQLite backup, not an active database with journal/WAL'); checksum = sha(fs.readFileSync(file)); }
  else {
    client = postgres(url,{max:1,prepare:false,connect_timeout:15,onnotice:()=>{}});
    const rows = await client.unsafe('SELECT s.db_data, s.checksum_sha256, m.sqlite_checksum_sha256 AS mirror_checksum, m.table_counts_json AS mirror_counts FROM public.starclub_database_state s LEFT JOIN public.starclub_sync_meta m ON m.id=s.id WHERE s.id=1');
    assert(rows.length === 1 && rows[0].db_data, 'Authoritative legacy snapshot missing; refusing to import bundled data');
    const data = Buffer.from(rows[0].db_data); checksum = sha(data);
    assert(rows[0].checksum_sha256 === checksum, 'Snapshot SHA-256 mismatch');
    assert(rows[0].mirror_checksum === checksum && rows[0].mirror_counts, 'Legacy relational mirror metadata does not match snapshot; investigate before migrating');
    mirrorCounts = rows[0].mirror_counts;
    dir = fs.mkdtempSync(path.join(os.tmpdir(),'starclub-stage-')); fs.chmodSync(dir,0o700);
    file = path.join(dir,'source.sqlite'); fs.writeFileSync(file,data,{mode:0o600});
  }
  db = new DatabaseSync(file,{readOnly:true,enableForeignKeyConstraints:false});
  const report = inspect(db);
  if (mirrorCounts) for (const [name, info] of Object.entries(report.tables)) assert(Number(mirrorCounts[name]) === info.count, `Mirror metadata count mismatch in ${name}`);
  if (local >= 0) assert(sha(fs.readFileSync(file)) === checksum, 'Local source changed during audit');
  console.log(`Source SHA-256: ${checksum}`);
  console.log(JSON.stringify(report,null,2));
  if (stage) {
    await client.begin(async tx => {
      await tx.unsafe('SELECT pg_advisory_xact_lock(781204226)');
      const existing = await tx.unsafe('SELECT 1 FROM pg_namespace WHERE nspname=$1',[schema]);
      assert(!existing.length, 'Staging schema already exists; choose a new name, never overwrite');
      await tx.unsafe(`CREATE SCHEMA ${qi(schema)}`);
      await tx.unsafe(`SET LOCAL search_path TO ${qi(schema)}, pg_catalog`);
      // SQL consists only of static DDL for new tables and indexes.
      await tx.unsafe(ddl).simple();
      for (const [name,spec] of Object.entries(manifest)) await copyTable(tx,db,name,spec,report.tables[name]);
      await tx.unsafe(`CREATE TABLE ${qi(schema)}._migration_manifest(source_sha256 TEXT NOT NULL, report JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await tx.unsafe(`INSERT INTO ${qi(schema)}._migration_manifest(source_sha256,report) VALUES($1,$2::jsonb)`,[checksum,JSON.stringify(report)]);
    });
    console.log(`STAGED in ${schema}. Existing public tables untouched. Do not switch production backend.`);
  } else console.log('READ-ONLY AUDIT COMPLETE. No database writes.');
} catch (error) {
  // Avoid leaking URLs, credentials, or SQL parameter values.
  console.error('Migration rehearsal failed:', String(error.message || error).replace(/postgres(?:ql)?:\/\/[^\s]+/gi,'[DATABASE_URL]'));
  process.exitCode = 1;
} finally { db?.close(); if (client) await client.end({timeout:5}); if (dir) fs.rmSync(dir,{recursive:true,force:true}); }

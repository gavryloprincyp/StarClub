import dotenv from 'dotenv';
import postgres from 'postgres';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectWorkerDatabase } from './worker-bootstrap.js';
dotenv.config();
process.env.RUN_BOT = 'false';
process.env.STARCLUB_ROLE = 'worker';
const url = String(process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim();
const railway = Boolean(process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_SERVICE_ID || process.env.RAILWAY_ENVIRONMENT_NAME);
const localTest = !railway && process.env.STARCLUB_LOCAL_TEST === 'true';
if (railway && process.env.STARCLUB_WORKER_ENABLED !== 'true') throw new Error('Worker activation is disabled. Stop the old database writer, then set STARCLUB_WORKER_ENABLED=true.');
if (!url && !localTest) throw new Error('Worker requires the existing PostgreSQL DATABASE_URL; refusing to use a local seed.');
if (url) {
  // Dedicated session lock. Do not share it with the existing transaction pool.
  // Legacy monolith does NOT take this lock; stop its deployment before starting Worker.
  let ownsLock = false;
  const guard = postgres(url, {max:1, idle_timeout:null, max_lifetime:null, prepare:false,
    onclose: () => { if (ownsLock) { console.error('Worker lost its exclusive PostgreSQL session; stopping to protect data'); process.exit(1); } }
  });
  try {
    const [result] = await guard`SELECT pg_try_advisory_lock(78341103) AS locked`;
    if (!result?.locked) throw new Error('Another StarClub Worker owns the database. Stop it before starting this deployment.');
    ownsLock = true;
    const mode = await inspectWorkerDatabase(guard, process.env.STARCLUB_ALLOW_EMPTY_DB_INIT === 'true');
    // PostgreSQL is authoritative. Never load a bundled SQLite file or touch an older mounted volume.
    process.env.DATABASE_FILE = join(mkdtempSync(join(tmpdir(), 'starclub-worker-')), 'star-club.sqlite');
    process.env.STARCLUB_WORKER_DB_MODE = mode;
    console.log(mode === 'restore'
      ? 'StarClub Worker: exclusive database session acquired; existing snapshot found'
      : 'StarClub Worker: exclusive database session acquired; initializing explicitly authorized empty database');
    const keepAlive = setInterval(() => { guard`SELECT 1`.catch(() => process.exit(1)); }, 10000);
    keepAlive.unref();
  } catch (err) { ownsLock = false; await guard.end({timeout:2}); throw err; }
}
// Same API, business logic, persistence and cleanup as the stable monolith.
await import('./index.js');

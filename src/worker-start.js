import dotenv from 'dotenv';
import postgres from 'postgres';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectWorkerDatabase } from './worker-bootstrap.js';
import { acquireWorkerLock } from './worker-lock.js';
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
  // Cancel an instance that Railway stops before it becomes the active writer.
  const startupAbort = new AbortController();
  const stopStartup = () => { startupAbort.abort(); process.exit(0); };
  process.once('SIGTERM', stopStartup);
  process.once('SIGINT', stopStartup);
  const guard = postgres(url, {max:1, idle_timeout:null, max_lifetime:null, prepare:false, connect_timeout:15,
    connection: { application_name: 'starclub-worker-lock' },
    onclose: () => { if (ownsLock) { console.error('Worker lost its exclusive PostgreSQL session; stopping to protect data'); process.exit(1); } }
  });
  try {
    await acquireWorkerLock(guard, {signal: startupAbort.signal,
      onWaiting: () => console.log('StarClub Worker: waiting for previous database writer to stop; no database opened yet')});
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
    // index.js installs its graceful HTTP drain and persistence shutdown handlers.
    // Retain the startup handler during initialization; no requests can enter yet.
    await import('./index.js');
    process.removeListener('SIGTERM', stopStartup);
    process.removeListener('SIGINT', stopStartup);
  } catch (err) {
    // If initialization failed, terminate the process (including persistence pool)
    // without releasing the guard while another DB transaction can still run.
    if (ownsLock) { console.error('StarClub Worker startup failed:', err.message); process.exit(1); }
    process.removeListener('SIGTERM', stopStartup);
    process.removeListener('SIGINT', stopStartup);
    await guard.end({timeout:2}); throw err;
  }
} else {
  // Local tests only; Railway never starts without PostgreSQL.
  await import('./index.js');
}

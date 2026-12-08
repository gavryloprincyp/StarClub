import { setTimeout as sleep } from 'node:timers/promises';

// Do not open the SQLite snapshot or start an API listener before this succeeds.
// The caller must keep this dedicated PostgreSQL session alive until all writes
// are flushed and the process exits. Never forcibly unlock another session.
export async function acquireWorkerLock(sql, {
  timeoutMs = 300_000, intervalMs = 2_000, signal,
  onWaiting = () => {}, now = () => performance.now(), pause = sleep
} = {}) {
  const deadline = now() + timeoutMs;
  let waiting = false;
  while (true) {
    signal?.throwIfAborted();
    const [result] = await sql`SELECT pg_try_advisory_lock(78341103) AS locked`;
    if (result?.locked === true) return;
    if (!waiting) { onWaiting(); waiting = true; }
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error('Timed out waiting for exclusive StarClub Worker database lock. Check for another deployment or a shared DATABASE_URL; no data was opened.');
    await pause(Math.min(intervalMs, remaining), undefined, {signal});
  }
}

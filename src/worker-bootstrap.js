// Called only after acquiring the exclusive Worker session lock.
export async function inspectWorkerDatabase(sql, allowEmpty) {
  const [state] = await sql`SELECT to_regclass('starclub_database_state') AS relation`;
  if (state?.relation) {
    const [snapshot] = await sql`SELECT EXISTS(SELECT 1 FROM starclub_database_state WHERE id=1 AND octet_length(db_data)>0) AS present`;
    if (snapshot?.present) return 'restore';
    const [rows] = await sql`SELECT EXISTS(SELECT 1 FROM starclub_database_state) AS present`;
    if (rows?.present) throw new Error('Invalid StarClub snapshot row; refusing to initialize or overwrite data. Restore from backup.');
  }
  if (!allowEmpty) throw new Error('Existing StarClub snapshot is missing; refusing to initialize or overwrite data. For a deliberately empty database only, set STARCLUB_ALLOW_EMPTY_DB_INIT=true.');
  // Allow only a truly empty application schema or empty internal tables left by an interrupted first startup.
  const tables = await sql`SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = current_schema() AND tablename NOT IN ('starclub_database_state','starclub_sync_meta')`;
  if (tables.length) throw new Error('PostgreSQL has existing application tables but no valid snapshot; refusing to initialize or overwrite data. Restore from backup.');
  const [meta] = await sql`SELECT to_regclass('starclub_sync_meta') AS relation`;
  if (meta?.relation) {
    const [rows] = await sql`SELECT EXISTS(SELECT 1 FROM starclub_sync_meta) AS present`;
    if (rows?.present) throw new Error('Existing StarClub sync metadata without a snapshot; refusing to initialize or overwrite data. Restore from backup.');
  }
  return 'initialize';
}

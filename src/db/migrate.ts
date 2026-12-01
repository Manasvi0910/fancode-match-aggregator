// Applies schema.sql, then seeds the identity mapping from config (LLD §9).
// Idempotent end to end: the DDL is all IF NOT EXISTS and the seed is
// ON CONFLICT DO NOTHING, so startup can call this every boot without harm.
import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';
import { config } from '../config';

const schemaSql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

export const migrate = async (pool: Pool): Promise<void> => {
  await pool.query(schemaSql);
  await seedMapping(pool);
};

// Seeds one client match and both providers' ids pointing at it. Configurable
// via CLIENT_MATCH_ID / PROVIDER_A_MATCH_ID / PROVIDER_B_MATCH_ID.
const seedMapping = async (pool: Pool): Promise<void> => {
  await pool.query('INSERT INTO matches (client_match_id) VALUES ($1) ON CONFLICT DO NOTHING', [
    config.CLIENT_MATCH_ID,
  ]);
  await pool.query(
    `INSERT INTO provider_match_map (provider, provider_match_id, client_match_id)
     VALUES ('provider-a', $1, $3), ('provider-b', $2, $3)
     ON CONFLICT DO NOTHING`,
    [config.PROVIDER_A_MATCH_ID, config.PROVIDER_B_MATCH_ID, config.CLIENT_MATCH_ID]
  );
};

// Allow `bun run src/db/migrate.ts` as a standalone step.
if (import.meta.main) {
  const { createPool } = await import('./pool');
  const pool = createPool();
  await migrate(pool);
  await pool.end();
  console.log('migrated');
}

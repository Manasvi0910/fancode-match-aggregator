// Shared test DB helpers. One pool per test file; migrate once; truncate the
// mutable tables before each test so cases are independent. Uses the real
// Postgres pointed at by DATABASE_URL (see test/support/env.ts).
import { afterAll, beforeAll, beforeEach } from 'bun:test';
import type { Pool } from 'pg';
import { migrate } from '../../src/db/migrate';
import { createPool } from '../../src/db/pool';

// Everything except the seeded identity tables; those are re-seeded by migrate
// and must survive truncation (they carry the FK target match row).
const MUTABLE_TABLES = ['score_snapshots', 'commentary', 'processed_deliveries'];

export const useTestDb = (): { pool: () => Pool } => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool();
    await migrate(pool);
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE ${MUTABLE_TABLES.join(', ')}`);
  });

  afterAll(async () => {
    await pool.end();
  });

  return { pool: () => pool };
};

// pg Pool factory. One connection string in, one pool out — the aggregator and
// the tests both build a pool this way so they exercise the same driver path.
import { Pool } from 'pg';
import { config } from '../config';

export const createPool = (connectionString: string = config.DATABASE_URL): Pool =>
  new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });

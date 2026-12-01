import { startPoller } from '../aggregator/poller';
import { buildServer } from '../aggregator/server';
// Aggregator process (LLD §1): webhook intake + poller + client read API.
// Migrates on boot (idempotent), serves the Hono app, and runs the Provider B
// poller inside this same process. All state is in Postgres, so a fresh boot on
// the same DB serves prior score/status/commentary.
import { config } from '../config';
import { migrate } from '../db/migrate';
import { createPool } from '../db/pool';

const pool = createPool();
await migrate(pool);

const app = buildServer(pool);
const server = Bun.serve({ port: config.PORT, fetch: app.fetch });
console.log(`[aggregator] listening on :${config.PORT}  webhook ${config.WEBHOOK_PATH}`);

const stopPoller = config.POLL_ENABLED
  ? startPoller(pool, config.PROVIDER_B_URL, config.PROVIDER_B_MATCH_ID, config.POLL_INTERVAL_MS)
  : () => {};
if (config.POLL_ENABLED) {
  console.log(`[aggregator] polling ${config.PROVIDER_B_URL} every ${config.POLL_INTERVAL_MS}ms`);
}

const shutdown = async (signal: string): Promise<void> => {
  console.log(`[aggregator] ${signal} — shutting down`);
  stopPoller();
  await server.stop();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

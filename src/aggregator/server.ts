// buildServer wires routes onto a fresh Hono app and returns it WITHOUT
// listening — bin/ owns the port, tests call app.fetch(req) directly, and the
// restart test builds a second app on the same pool. Keeping listen() out of
// here is what makes the app trivially testable and multi-instance-safe.
import { Hono } from 'hono';
import type { Pool } from 'pg';
import { registerRoutes } from './routes';

export const buildServer = (pool: Pool): Hono => {
  const app = new Hono();
  registerRoutes(app, pool);
  return app;
};

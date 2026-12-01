// HTTP surface (LLD §10): the Provider A webhook + the client read API, wired
// onto a Hono app. Validation (zod) lives at the webhook edge; everything below
// deals only in the canonical model. Handlers are thin — all state logic is in
// ingest/repository.
import type { Hono } from 'hono';
import type { Pool } from 'pg';
import { config } from '../config';
import { normalizeProviderA, providerAWireSchema } from '../providers/provider-a-push';
import { ingestPushEvent } from './ingest';
import { getCommentary, getScore, listMatches, matchExists } from './repository';

export const registerRoutes = (app: Hono, pool: Pool): void => {
  // --- Ingest: Provider A webhook -----------------------------------------
  app.post(config.WEBHOOK_PATH, async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = providerAWireSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { status: 'error', reason: 'invalid payload', issues: parsed.error.issues },
        400
      );
    }

    const result = await ingestPushEvent(pool, normalizeProviderA(parsed.data));
    if (result.ignored) {
      // Unknown mapping: accept (202) so the provider stops retrying, but store nothing.
      console.warn(`[webhook] ignored unknown providerMatchId: ${parsed.data.match_id}`);
      return c.json({ status: 'ignored', reason: 'unknown providerMatchId' }, 202);
    }
    // Ack only here — AFTER the DB commit (at-least-once; retries are ledger no-ops).
    return c.json({ status: 'ok', duplicate: result.duplicate }, 200);
  });

  // --- Client read API -----------------------------------------------------
  app.get('/matches', async (c) => c.json(await listMatches(pool)));

  app.get('/matches/:id', async (c) => {
    const id = c.req.param('id');
    if (!(await matchExists(pool, id))) return c.json({ error: 'unknown match' }, 404);
    const score = await getScore(pool, id);
    return c.json({
      clientMatchId: id,
      status: score?.status ?? null,
      score: score
        ? { innings: score.innings, runs: score.runs, wickets: score.wickets, overs: score.overs }
        : null,
    });
  });

  app.get('/matches/:id/score', async (c) => {
    const id = c.req.param('id');
    if (!(await matchExists(pool, id))) return c.json({ error: 'unknown match' }, 404);
    const score = await getScore(pool, id);
    if (!score) return c.json({ error: 'no score yet' }, 404);
    return c.json(score);
  });

  app.get('/matches/:id/commentary', async (c) => {
    const id = c.req.param('id');
    if (!(await matchExists(pool, id))) return c.json({ error: 'unknown match' }, 404);
    return c.json(await getCommentary(pool, id));
  });

  app.get('/health', (c) => c.json({ status: 'ok' }));
};

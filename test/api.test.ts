// Client read API + webhook contract over HTTP (LLD §10, §12). Exercises the
// real Hono app via app.fetch — routes, zod validation, status codes, shapes.
import { describe, expect, test } from 'bun:test';
import { buildServer } from '../src/aggregator/server';
import { config } from '../src/config';
import { providerATimeline } from '../src/scenarios/timelines';
import { useTestDb } from './support/db';

const { pool } = useTestDb();
const app = () => buildServer(pool());

const post = (path: string, body: unknown) =>
  app().fetch(
    new Request(`http://t${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
const get = (path: string) => app().fetch(new Request(`http://t${path}`));

// Seed some state through the webhook (steps d1,d2 → 4/1, [b1,b2]).
const seed = async () => {
  await post(config.WEBHOOK_PATH, providerATimeline[0]);
  await post(config.WEBHOOK_PATH, providerATimeline[1]);
};

describe('webhook contract', () => {
  test('valid delivery → 200 { ok, duplicate:false }', async () => {
    const res = await post(config.WEBHOOK_PATH, providerATimeline[0]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', duplicate: false });
  });

  test('repeated delivery → 200 { ok, duplicate:true }', async () => {
    await post(config.WEBHOOK_PATH, providerATimeline[1]);
    const res = await post(config.WEBHOOK_PATH, providerATimeline[2]); // d2 again
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', duplicate: true });
  });

  test('unknown providerMatchId → 202 ignored', async () => {
    const res = await post(config.WEBHOOK_PATH, {
      ...providerATimeline[0],
      match_id: 'a-match-unknown',
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ status: 'ignored' });
  });

  test('malformed body → 400', async () => {
    const res = await post(config.WEBHOOK_PATH, { nope: true });
    expect(res.status).toBe(400);
  });
});

describe('client read API', () => {
  test('GET /matches → summary with resolved score', async () => {
    await seed();
    const res = await get('/matches');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      {
        clientMatchId: 'match-1001',
        status: 'live',
        score: { innings: 1, runs: 4, wickets: 1, overs: '0.5' },
      },
    ]);
  });

  test('GET /matches/:id → detail', async () => {
    await seed();
    const res = await get('/matches/match-1001');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      clientMatchId: 'match-1001',
      status: 'live',
      score: { innings: 1, runs: 4, wickets: 1, overs: '0.5' },
    });
  });

  test('GET /matches/:id/score → full scoreboard', async () => {
    await seed();
    const res = await get('/matches/match-1001/score');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'live',
      innings: 1,
      runs: 4,
      wickets: 1,
      overs: '0.5',
    });
  });

  test('GET /matches/:id/commentary → list ordered by sequence', async () => {
    await seed();
    const res = await get('/matches/match-1001/commentary');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ ballId: string; sequence: number }>;
    expect(body.map((c) => c.ballId)).toEqual(['b1', 'b2']);
    expect(body[0]).toMatchObject({
      ballId: 'b1',
      sequence: 1,
      revision: 1,
      text: expect.any(String),
    });
  });

  test('unknown match id → 404', async () => {
    const res = await get('/matches/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'unknown match' });
  });

  test('known match, no snapshot yet → score null in detail, 404 on /score', async () => {
    // migrate seeds match-1001 but we ingest nothing this test.
    const detail = await get('/matches/match-1001');
    expect(await detail.json()).toEqual({ clientMatchId: 'match-1001', status: null, score: null });
    const score = await get('/matches/match-1001/score');
    expect(score.status).toBe(404);
  });
});

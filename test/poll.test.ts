// Poll ingestion against a real Postgres (LLD §12 cases 5-7). Drives the real
// Provider B mock's fetch handler as the HTTP client, so the same normalize +
// conditional-upsert path the live poller uses is under test.
import { describe, expect, test } from 'bun:test';
import { pollProviderBOnce } from '../src/aggregator/poller';
import { getCommentary, getScore } from '../src/aggregator/repository';
import { type FetchLike, createProviderBMock } from '../src/providers/provider-b-poll';
import { useTestDb } from './support/db';

const MATCH = 'match-1001';
const B_MATCH = 'b-match-1001';
const { pool } = useTestDb();

// Adapt the mock's Request->Response handler into the (url, init) client shape.
const clientFor =
  (mock: ReturnType<typeof createProviderBMock>): FetchLike =>
  (input, init) =>
    mock.fetch(new Request(input, init));

const pollOnce = (mock: ReturnType<typeof createProviderBMock>) =>
  pollProviderBOnce(pool(), clientFor(mock), 'http://mock', B_MATCH);

describe('poll ingestion', () => {
  test('repeated identical polls → one ball, snapshot unchanged (case 5)', async () => {
    const mock = createProviderBMock(); // step 0: seq 15, 98/2, [bb1]
    const first = await pollOnce(mock);
    expect(first).toEqual({ ok: true, snapshotApplied: true, commentaryApplied: 1 });

    const second = await pollOnce(mock); // identical body
    expect(second).toEqual({ ok: true, snapshotApplied: false, commentaryApplied: 0 });

    expect(await getScore(pool(), MATCH)).toMatchObject({ runs: 98, wickets: 2, overs: '12.4' });
    expect((await getCommentary(pool(), MATCH)).map((c) => c.ballId)).toEqual(['bb1']);
  });

  test('stale poll loses to the newer stored snapshot (case 6)', async () => {
    const mock = createProviderBMock();
    mock.setStep(2); // seq 17, 110/3, "14.0"
    await pollOnce(mock);
    expect(await getScore(pool(), MATCH)).toMatchObject({ runs: 110, overs: '14.0' });

    mock.setMode('stale'); // serves seq 14, 95/2 — older than 17
    const r = await pollOnce(mock);
    expect(r.ok).toBe(true);
    expect(r.snapshotApplied).toBe(false);
    expect(await getScore(pool(), MATCH)).toMatchObject({ runs: 110, overs: '14.0' }); // unchanged
  });

  test('provider error (503) writes nothing; last good state intact (case 7)', async () => {
    const mock = createProviderBMock(); // step 0: 98/2
    await pollOnce(mock);
    expect(await getScore(pool(), MATCH)).toMatchObject({ runs: 98, wickets: 2 });

    mock.setMode('error'); // 503 on every endpoint
    const r = await pollOnce(mock);
    expect(r.ok).toBe(false);
    expect(await getScore(pool(), MATCH)).toMatchObject({ runs: 98, wickets: 2 }); // untouched
  });

  test('status normalizes B vocabulary (in_play → live, mid_innings → innings_break)', async () => {
    const mock = createProviderBMock();
    await pollOnce(mock);
    expect(await getScore(pool(), MATCH)).toMatchObject({ status: 'live' });
    mock.setStep(3); // mid_innings
    await pollOnce(mock);
    expect(await getScore(pool(), MATCH)).toMatchObject({ status: 'innings_break' });
  });
});

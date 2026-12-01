// Push ingestion against a real Postgres (LLD §12 cases 1-4 + concurrency).
// Drives the SAME worked-example timeline the live generator replays, asserting
// the stored state after each step matches the §11 table.
import { describe, expect, test } from 'bun:test';
import { ingestPushEvent } from '../src/aggregator/ingest';
import { getCommentary, getScore } from '../src/aggregator/repository';
import type { PushEvent } from '../src/domain/types';
import { normalizeProviderA } from '../src/providers/provider-a-push';
import { providerATimeline } from '../src/scenarios/timelines';
import { useTestDb } from './support/db';

const MATCH = 'match-1001';
const { pool } = useTestDb();

const applyStep = (i: number) => ingestPushEvent(pool(), normalizeProviderA(providerATimeline[i]));
const score = () => getScore(pool(), MATCH);
const ballIds = async () => (await getCommentary(pool(), MATCH)).map((c) => c.ballId);

describe('push ingestion — the worked example', () => {
  test('step 1 (d1): ordered first delivery applies snapshot + commentary', async () => {
    const r = await applyStep(0);
    expect(r).toEqual({ duplicate: false, snapshotApplied: true, commentaryApplied: true });
    expect(await score()).toMatchObject({ runs: 4, wickets: 0, overs: '0.4' });
    expect(await ballIds()).toEqual(['b1']);
  });

  test('steps 1-2 (d1,d2): ordered ingestion → 4/1, [b1,b2]', async () => {
    await applyStep(0);
    await applyStep(1);
    expect(await score()).toMatchObject({ runs: 4, wickets: 1, overs: '0.5' });
    expect(await ballIds()).toEqual(['b1', 'b2']);
  });

  test('step 3 (d2 repeat): duplicate delivery is an idempotent no-op', async () => {
    await applyStep(0);
    await applyStep(1);
    const dup = await applyStep(2); // same deliveryId d2
    expect(dup).toEqual({ duplicate: true });
    expect(await score()).toMatchObject({ runs: 4, wickets: 1 });
    expect(await ballIds()).toEqual(['b1', 'b2']); // still one b2
  });

  test('steps 1-5: out-of-order (d4 before d3) + late ball lands in sequence', async () => {
    for (const i of [0, 1, 3, 4]) await applyStep(i); // d1,d2,d4,d3
    // d4 (seq4) then d3 (seq3): older snapshot ignored, score stays 10/1.
    expect(await score()).toMatchObject({ runs: 10, wickets: 1, overs: '1.1' });
    // but b3 (seq3) still inserts, ordered by sequence between b2 and b4.
    expect(await ballIds()).toEqual(['b1', 'b2', 'b3', 'b4']);
  });

  test('step 6 (d5): snapshot no-op, commentary correction replaces text in place', async () => {
    for (const i of [0, 1, 3, 4, 5]) await applyStep(i);
    expect(await score()).toMatchObject({ runs: 10, wickets: 1 }); // (4,1) not strictly newer
    const comments = await getCommentary(pool(), MATCH);
    expect(comments.map((c) => c.ballId)).toEqual(['b1', 'b2', 'b3', 'b4']); // still one b2
    const b2 = comments.find((c) => c.ballId === 'b2');
    expect(b2?.revision).toBe(2);
    expect(b2?.text).toBe('OUT — review stays out');
  });
});

describe('concurrency (bonus) — DB is the authority', () => {
  test('N concurrent out-of-order snapshots converge to the newest', async () => {
    // Distinct deliveryIds (ledger needs uniqueness); sequences 1..20 shuffled.
    const sequences = [7, 3, 20, 1, 14, 9, 2, 18, 5, 11, 20, 4, 16, 8, 13, 6, 19, 10, 15, 12];
    const events: PushEvent[] = sequences.map((seq, i) => ({
      provider: 'provider-a',
      deliveryId: `c-${i}`,
      providerMatchId: 'a-match-1001',
      snapshot: {
        sequence: seq,
        revision: 1,
        status: 'live',
        innings: 1,
        runs: seq * 2,
        wickets: 0,
        overs: `${seq}.0`,
        occurredAt: null,
      },
    }));
    await Promise.all(events.map((e) => ingestPushEvent(pool(), e)));
    // Highest sequence is 20 → runs 40. No lost update despite concurrency.
    expect(await score()).toMatchObject({ runs: 40, overs: '20.0' });
  });
});

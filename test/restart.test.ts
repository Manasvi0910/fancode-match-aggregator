// Restart durability (LLD §12 case 8, §14). State lives entirely in Postgres,
// so a fresh app instance on the same DB serves prior score/status/commentary.
// We simulate a restart by ingesting through one pool/app, then building a
// SECOND pool + app and reading only through it.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { buildServer } from '../src/aggregator/server';
import { config } from '../src/config';
import { migrate } from '../src/db/migrate';
import { createPool } from '../src/db/pool';
import { providerATimeline } from '../src/scenarios/timelines';

const writer = createPool();
const reader = createPool(); // a distinct pool standing in for the restarted process

afterAll(async () => {
  await writer.end();
  await reader.end();
});

beforeEach(async () => {
  await migrate(writer);
  await writer.query('TRUNCATE score_snapshots, commentary, processed_deliveries');
});

describe('restart against the same DB', () => {
  test('a fresh app on the same DB still serves ingested data', async () => {
    const before = buildServer(writer);
    for (const step of [0, 1]) {
      await before.fetch(
        new Request(`http://t${config.WEBHOOK_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(providerATimeline[step]),
        })
      );
    }

    // "Restart": brand-new server bound to a brand-new pool.
    const after = buildServer(reader);
    const scoreRes = await after.fetch(new Request('http://t/matches/match-1001/score'));
    expect(await scoreRes.json()).toMatchObject({ runs: 4, wickets: 1, overs: '0.5' });

    const commentaryRes = await after.fetch(new Request('http://t/matches/match-1001/commentary'));
    const commentary = (await commentaryRes.json()) as Array<{ ballId: string }>;
    expect(commentary.map((c) => c.ballId)).toEqual(['b1', 'b2']);
  });
});

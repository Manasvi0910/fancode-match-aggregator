// The ingestion ports (LLD §7). Providers normalize at the edge and call these
// — the only way application state is mutated. Push goes through the ledger +
// conditional upserts inside one transaction; poll is a bare conditional upsert
// whose idempotency is intrinsic (an unchanged/stale body is "not strictly
// newer" and applies 0 rows).
import type { Pool } from 'pg';
import type { CommentaryItem, PushEvent, Snapshot } from '../domain/types';
import { applyCommentary, applySnapshot, recordDelivery, resolveClientMatchId } from './repository';

export type PushResult =
  | { ignored: true }
  | { ignored?: false; duplicate: true }
  | { ignored?: false; duplicate: false; snapshotApplied: boolean; commentaryApplied: boolean };

// --- Push (Provider A webhook) ---------------------------------------------

export const ingestPushEvent = async (pool: Pool, event: PushEvent): Promise<PushResult> => {
  const clientMatchId = await resolveClientMatchId(pool, event.provider, event.providerMatchId);
  if (clientMatchId === null) return { ignored: true }; // unknown mapping → 202, logged by caller

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { firstTime } = await recordDelivery(client, event.provider, event.deliveryId);
    if (!firstTime) {
      await client.query('COMMIT'); // idempotent no-op; ledger already had this delivery
      return { duplicate: true };
    }

    const snapshotApplied = event.snapshot
      ? await applySnapshot(client, clientMatchId, event.provider, event.snapshot)
      : false;
    const commentaryApplied = event.commentary
      ? await applyCommentary(client, clientMatchId, event.provider, event.commentary)
      : false;

    await client.query('COMMIT');
    return { duplicate: false, snapshotApplied, commentaryApplied };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// --- Poll (Provider B) ------------------------------------------------------
// No deliveryId, no ledger: each is a single atomic conditional upsert, so a
// repeated or stale poll is self-cancelling. Returns false if the match id is
// unmapped (caller logs and moves on).

export const ingestPollSnapshot = async (
  pool: Pool,
  providerMatchId: string,
  snapshot: Snapshot
): Promise<{ ignored: boolean; applied: boolean }> => {
  const clientMatchId = await resolveClientMatchId(pool, 'provider-b', providerMatchId);
  if (clientMatchId === null) return { ignored: true, applied: false };
  const applied = await applySnapshot(pool, clientMatchId, 'provider-b', snapshot);
  return { ignored: false, applied };
};

export const ingestPollCommentary = async (
  pool: Pool,
  providerMatchId: string,
  item: CommentaryItem
): Promise<{ ignored: boolean; applied: boolean }> => {
  const clientMatchId = await resolveClientMatchId(pool, 'provider-b', providerMatchId);
  if (clientMatchId === null) return { ignored: true, applied: false };
  const applied = await applyCommentary(pool, clientMatchId, 'provider-b', item);
  return { ignored: false, applied };
};

// The poller (LLD §7b) runs inside the aggregator process on an interval and
// pulls Provider B. One poll = fetch score + commentary, normalize, apply. On
// any non-2xx / network failure it writes NOTHING and returns ok:false — the
// last good stored state persists and is still served. No deliveryId/ledger:
// idempotency is intrinsic (an unchanged or stale body is "not strictly newer"
// and applies 0 rows).
import type { Pool } from 'pg';
import {
  type FetchLike,
  fetchProviderBCommentary,
  fetchProviderBScore,
  normalizeBCommentary,
  normalizeBSnapshot,
} from '../providers/provider-b-poll';
import { ingestPollCommentary, ingestPollSnapshot } from './ingest';

export interface PollResult {
  ok: boolean;
  snapshotApplied?: boolean;
  commentaryApplied?: number;
}

export const pollProviderBOnce = async (
  pool: Pool,
  fetchImpl: FetchLike,
  baseUrl: string,
  providerMatchId: string
): Promise<PollResult> => {
  let score: Awaited<ReturnType<typeof fetchProviderBScore>>;
  let commentary: Awaited<ReturnType<typeof fetchProviderBCommentary>>;
  try {
    score = await fetchProviderBScore(fetchImpl, baseUrl, providerMatchId);
    commentary = await fetchProviderBCommentary(fetchImpl, baseUrl, providerMatchId);
  } catch (err) {
    // 503 / network / malformed — leave last good state untouched.
    console.warn(`[poller] provider-b unavailable, keeping last good state: ${String(err)}`);
    return { ok: false };
  }

  const snap = await ingestPollSnapshot(
    pool,
    score.providerMatchId,
    normalizeBSnapshot(score.snapshot)
  );

  let commentaryApplied = 0;
  for (const item of commentary.items) {
    const r = await ingestPollCommentary(
      pool,
      commentary.providerMatchId,
      normalizeBCommentary(item)
    );
    if (r.applied) commentaryApplied++;
  }

  return { ok: true, snapshotApplied: snap.applied, commentaryApplied };
};

// Interval loop. Returns a stop() that clears the timer and prevents re-entry.
export const startPoller = (
  pool: Pool,
  baseUrl: string,
  providerMatchId: string,
  intervalMs: number,
  fetchImpl: FetchLike = fetch
): (() => void) => {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return; // skip if a prior poll is still in flight
    running = true;
    try {
      await pollProviderBOnce(pool, fetchImpl, baseUrl, providerMatchId);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  void tick(); // kick one immediately so the demo has data fast
  return () => clearInterval(timer);
};

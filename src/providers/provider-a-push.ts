// Provider A lives on the PUSH side: it POSTs a webhook per update. This module
// is the anti-corruption boundary for A — it owns A's wire shape, validates it
// (zod, at the edge), and normalizes it into the canonical PushEvent. It also
// carries the one-shot push generator that replays a scripted timeline.
//
// A's wire vocabulary is deliberately NOT ours: compact field names (`r`,`wkts`,
// `ov`) and its own status words (`LIVE`,`BREAK`). Mapping them here is the
// whole point of the boundary — the core never sees an A-specific token.
import { z } from 'zod';
import type { MatchStatus, PushEvent } from '../domain/types';

const A_STATUS: Record<string, MatchStatus> = {
  SCHEDULED: 'scheduled',
  LIVE: 'live',
  BREAK: 'innings_break',
  DONE: 'completed',
  ABANDONED: 'abandoned',
};

export const providerAScoreSchema = z.object({
  seq: z.number().int(),
  rev: z.number().int().min(1),
  state: z.enum(['SCHEDULED', 'LIVE', 'BREAK', 'DONE', 'ABANDONED']),
  inngs: z.number().int(),
  r: z.number().int(),
  wkts: z.number().int(),
  ov: z.string(),
  ts: z.string().nullish(),
});

export const providerABallSchema = z.object({
  ref: z.string(),
  seq: z.number().int(),
  rev: z.number().int().min(1),
  inngs: z.number().int().nullable(),
  over: z.number().int().nullable(),
  num: z.number().int().nullable(),
  text: z.string(),
});

export const providerAWireSchema = z.object({
  delivery_id: z.string().min(1),
  match_id: z.string().min(1),
  score: providerAScoreSchema.optional(),
  ball: providerABallSchema.optional(),
});

export type ProviderAWire = z.infer<typeof providerAWireSchema>;

// Normalizes a validated A payload into the canonical event. Field names and
// status tokens become ours here and nowhere else.
export const normalizeProviderA = (wire: ProviderAWire): PushEvent => ({
  provider: 'provider-a',
  deliveryId: wire.delivery_id,
  providerMatchId: wire.match_id,
  snapshot: wire.score
    ? {
        sequence: wire.score.seq,
        revision: wire.score.rev,
        status: A_STATUS[wire.score.state],
        innings: wire.score.inngs,
        runs: wire.score.r,
        wickets: wire.score.wkts,
        overs: wire.score.ov,
        occurredAt: wire.score.ts ?? null,
      }
    : undefined,
  commentary: wire.ball
    ? {
        ballId: wire.ball.ref,
        sequence: wire.ball.seq,
        revision: wire.ball.rev,
        innings: wire.ball.inngs,
        over: wire.ball.over,
        ball: wire.ball.num,
        text: wire.ball.text,
      }
    : undefined,
});

// The push generator (LLD §1, §11): POSTs each scripted wire payload to the
// aggregator webhook in array order, then returns. At-least-once in spirit —
// it does not retry, the aggregator's ledger is what makes retries safe.
export const runProviderA = async (
  aggregatorUrl: string,
  webhookPath: string,
  timeline: readonly ProviderAWire[]
): Promise<void> => {
  for (const [i, payload] of timeline.entries()) {
    const res = await fetch(`${aggregatorUrl}${webhookPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    console.log(`[provider-a] step ${i + 1} ${payload.delivery_id} → ${res.status}`, body);
  }
};

// Deterministic worked-example data (LLD §11). No randomness — the same bytes
// every run, so tests and the live demo exercise identical sequences. Provider
// A's timeline is a list of wire payloads the generator POSTs in order; Provider
// B's script is the step-by-step poll responses the mock serves.
import type { ProviderAWire } from '../providers/provider-a-push';
import type { ProviderBWireItem, ProviderBWireSnapshot } from '../providers/provider-b-poll';

// --- Provider A push timeline = the spec's worked example -------------------
// Score notation runs/wickets. ballIds b1..b4. This single timeline exercises:
// ordered delivery, a repeated deliveryId (step 3 == step 2), out-of-order
// arrival (d4 before d3), a delayed older snapshot, and a correction (b2 rev2).
//
// Expected state is pinned by test/ingest-push.test.ts:
//   after 1: 4/0  [b1]
//   after 2: 4/1  [b1,b2]
//   after 3: 4/1  [b1,b2]            (duplicate d2, no-op)
//   after 4: 10/1 [b1,b2,b4]
//   after 5: 10/1 [b1,b2,b3,b4]      (older snapshot ignored; late ball in order)
//   after 6: 10/1 [b1,b2(text replaced),b3,b4]

const aMatch = 'a-match-1001';

const step2: ProviderAWire = {
  delivery_id: 'd2',
  match_id: aMatch,
  score: { seq: 2, rev: 1, state: 'LIVE', inngs: 1, r: 4, wkts: 1, ov: '0.5', ts: null },
  ball: { ref: 'b2', seq: 2, rev: 1, inngs: 1, over: 0, num: 5, text: 'OUT, caught at point' },
};

export const providerATimeline: readonly ProviderAWire[] = [
  // 1
  {
    delivery_id: 'd1',
    match_id: aMatch,
    score: { seq: 1, rev: 1, state: 'LIVE', inngs: 1, r: 4, wkts: 0, ov: '0.4', ts: null },
    ball: { ref: 'b1', seq: 1, rev: 1, inngs: 1, over: 0, num: 4, text: 'FOUR through covers' },
  },
  // 2
  step2,
  // 3 — exact repeat of delivery d2 (duplicate delivery; ledger makes it a no-op)
  step2,
  // 4 — arrives before d3 (out of order)
  {
    delivery_id: 'd4',
    match_id: aMatch,
    score: { seq: 4, rev: 1, state: 'LIVE', inngs: 1, r: 10, wkts: 1, ov: '1.1', ts: null },
    ball: { ref: 'b4', seq: 4, rev: 1, inngs: 1, over: 1, num: 1, text: 'single to long-on' },
  },
  // 5 — older snapshot (seq 3) after newer (seq 4); snapshot ignored, ball still lands
  {
    delivery_id: 'd3',
    match_id: aMatch,
    score: { seq: 3, rev: 1, state: 'LIVE', inngs: 1, r: 8, wkts: 1, ov: '1.0', ts: null },
    ball: { ref: 'b3', seq: 3, rev: 1, inngs: 1, over: 1, num: 0, text: 'dot ball' },
  },
  // 6 — snapshot (4,1) not strictly newer (no-op); b2 correction rev2 replaces text
  {
    delivery_id: 'd5',
    match_id: aMatch,
    score: { seq: 4, rev: 1, state: 'LIVE', inngs: 1, r: 10, wkts: 1, ov: '1.1', ts: null },
    ball: { ref: 'b2', seq: 2, rev: 2, inngs: 1, over: 0, num: 5, text: 'OUT — review stays out' },
  },
];

// --- Provider B poll script -------------------------------------------------
// Happy path (autoplay walks 0→3 and clamps). Control endpoints add stale/error.
// Commentary is cumulative; bbN use their own ball keys and sequences (70+),
// deliberately unlike A's — the two providers are never merged (LLD §8).

export interface ProviderBStep {
  snapshot: ProviderBWireSnapshot;
  items: ProviderBWireItem[];
}

const bb1: ProviderBWireItem = {
  id: 'bb1',
  seq: 70,
  rev: 1,
  inngs: 1,
  over: 12,
  ball: 4,
  text: 'worked away to deep square',
};
const bb2: ProviderBWireItem = {
  id: 'bb2',
  seq: 71,
  rev: 1,
  inngs: 1,
  over: 13,
  ball: 2,
  text: 'driven for two',
};
const bb3: ProviderBWireItem = {
  id: 'bb3',
  seq: 72,
  rev: 1,
  inngs: 1,
  over: 14,
  ball: 0,
  text: 'end of over, drinks',
};

export const providerBScript: readonly ProviderBStep[] = [
  {
    snapshot: { seq: 15, rev: 1, status: 'in_play', inngs: 1, r: 98, w: 2, ov: '12.4', asOf: null },
    items: [bb1],
  },
  {
    snapshot: {
      seq: 16,
      rev: 1,
      status: 'in_play',
      inngs: 1,
      r: 104,
      w: 2,
      ov: '13.2',
      asOf: null,
    },
    items: [bb1, bb2],
  },
  {
    snapshot: {
      seq: 17,
      rev: 3,
      status: 'in_play',
      inngs: 1,
      r: 110,
      w: 3,
      ov: '14.0',
      asOf: null,
    },
    items: [bb1, bb2, bb3],
  },
  {
    snapshot: {
      seq: 18,
      rev: 1,
      status: 'mid_innings',
      inngs: 1,
      r: 110,
      w: 3,
      ov: '14.0',
      asOf: null,
    },
    items: [bb1, bb2, bb3],
  },
];

// Served when mode='stale': an older tuple (seq 14) than any step above, so the
// aggregator's stored snapshot must win and stay put.
export const providerBStaleSnapshot: ProviderBWireSnapshot = {
  seq: 14,
  rev: 1,
  status: 'in_play',
  inngs: 1,
  r: 95,
  w: 2,
  ov: '12.3',
  asOf: null,
};

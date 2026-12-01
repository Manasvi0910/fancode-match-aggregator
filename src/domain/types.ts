// Canonical internal model (LLD §3). Provider payloads are normalized into
// these before they touch storage — field names are ours, not any wire's.
// The core never imports a provider-specific type; this file is the shared
// vocabulary on the inside of the anti-corruption boundary.

export type ProviderId = 'provider-a' | 'provider-b';

export type MatchStatus = 'scheduled' | 'live' | 'innings_break' | 'completed' | 'abandoned';

export interface Snapshot {
  // a full scoreboard, NOT a delta
  sequence: number; // provider's publication order (per match, per provider)
  revision: number; // correction counter for this sequence, >= 1
  status: MatchStatus;
  innings: number;
  runs: number;
  wickets: number;
  overs: string; // opaque, e.g. "12.4" — stored/returned unchanged
  occurredAt: string | null; // occurredAt (push) / asOf (poll) — informational only
}

export interface CommentaryItem {
  ballId: string; // stable per provider per match; a correction reuses it
  sequence: number; // display order
  revision: number; // >= 1; a higher revision replaces the text
  innings: number | null;
  over: number | null;
  ball: number | null;
  text: string;
}

export interface PushEvent {
  // normalized Provider A webhook
  provider: ProviderId;
  deliveryId: string;
  providerMatchId: string;
  snapshot?: Snapshot; // either may be absent
  commentary?: CommentaryItem;
}

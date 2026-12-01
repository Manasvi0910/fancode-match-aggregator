// All SQL lives here (LLD §6, §8). Writes are lock-free conditional upserts:
// the `ON CONFLICT ... WHERE` encodes the newness rule and is atomic per row,
// which is what makes concurrent writes safe without SELECT ... FOR UPDATE.
// A losing message updates 0 rows and leaves state untouched. Reads are O(1)
// PK lookups already shaped for the API, with provider precedence applied here.
import type { Pool, PoolClient } from 'pg';
import { config } from '../config';
import type { CommentaryItem, MatchStatus, ProviderId, Snapshot } from '../domain/types';

// Both a pooled connection and a transaction client satisfy this — ingest runs
// the writes inside one BEGIN/COMMIT, the reads run on the bare pool.
export type Queryable = Pool | PoolClient;

export interface ScoreView {
  status: MatchStatus;
  innings: number;
  runs: number;
  wickets: number;
  overs: string;
}

export interface CommentaryView {
  ballId: string;
  sequence: number;
  revision: number;
  innings: number | null;
  over: number | null;
  ball: number | null;
  text: string;
}

export interface MatchSummary {
  clientMatchId: string;
  status: MatchStatus | null;
  score: Omit<ScoreView, 'status'> | null; // null until a snapshot exists
}

// --- Identity ---------------------------------------------------------------

export const resolveClientMatchId = async (
  db: Queryable,
  provider: ProviderId,
  providerMatchId: string
): Promise<string | null> => {
  const { rows } = await db.query<{ client_match_id: string }>(
    `SELECT client_match_id FROM provider_match_map
     WHERE provider = $1 AND provider_match_id = $2`,
    [provider, providerMatchId]
  );
  return rows[0]?.client_match_id ?? null;
};

export const matchExists = async (db: Queryable, clientMatchId: string): Promise<boolean> => {
  const { rowCount } = await db.query('SELECT 1 FROM matches WHERE client_match_id = $1', [
    clientMatchId,
  ]);
  return (rowCount ?? 0) > 0;
};

// --- Writes: conditional upserts (the authority) ----------------------------

// Returns true iff the incoming snapshot was strictly newer and thus applied.
// The WHERE compares the row-value (seq, rev) lexicographically — exactly the
// rule in domain/rules.ts.
export const applySnapshot = async (
  db: Queryable,
  clientMatchId: string,
  provider: ProviderId,
  s: Snapshot
): Promise<boolean> => {
  const { rowCount } = await db.query(
    `INSERT INTO score_snapshots
       (client_match_id, provider, sequence, revision, status, innings, runs, wickets, overs, occurred_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (client_match_id, provider) DO UPDATE SET
       sequence=EXCLUDED.sequence, revision=EXCLUDED.revision, status=EXCLUDED.status,
       innings=EXCLUDED.innings, runs=EXCLUDED.runs, wickets=EXCLUDED.wickets,
       overs=EXCLUDED.overs, occurred_at=EXCLUDED.occurred_at, updated_at=now()
     WHERE (EXCLUDED.sequence, EXCLUDED.revision)
         > (score_snapshots.sequence, score_snapshots.revision)`,
    [
      clientMatchId,
      provider,
      s.sequence,
      s.revision,
      s.status,
      s.innings,
      s.runs,
      s.wickets,
      s.overs,
      s.occurredAt,
    ]
  );
  return (rowCount ?? 0) > 0;
};

// Returns true iff inserted (new ball) or replaced (strictly greater revision).
// Sequence is display order only, so a late ball still inserts; it never gates
// replacement of an existing ball.
export const applyCommentary = async (
  db: Queryable,
  clientMatchId: string,
  provider: ProviderId,
  c: CommentaryItem
): Promise<boolean> => {
  const { rowCount } = await db.query(
    `INSERT INTO commentary
       (client_match_id, provider, ball_id, sequence, revision, innings, over, ball, text)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (client_match_id, provider, ball_id) DO UPDATE SET
       sequence=EXCLUDED.sequence, revision=EXCLUDED.revision, innings=EXCLUDED.innings,
       over=EXCLUDED.over, ball=EXCLUDED.ball, text=EXCLUDED.text, updated_at=now()
     WHERE EXCLUDED.revision > commentary.revision`,
    [clientMatchId, provider, c.ballId, c.sequence, c.revision, c.innings, c.over, c.ball, c.text]
  );
  return (rowCount ?? 0) > 0;
};

// Idempotency ledger. firstTime=false means this delivery was already processed.
export const recordDelivery = async (
  db: Queryable,
  provider: ProviderId,
  deliveryId: string
): Promise<{ firstTime: boolean }> => {
  const { rowCount } = await db.query(
    `INSERT INTO processed_deliveries (provider, delivery_id) VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [provider, deliveryId]
  );
  return { firstTime: (rowCount ?? 0) > 0 };
};

// --- Reads: projections with provider precedence (LLD §8) -------------------

// Score precedence is per-match "primary wins, else fallback": order the two
// providers' rows with the primary first and take one. During a primary
// outage its last good row persists and is still served.
export const getScore = async (db: Queryable, clientMatchId: string): Promise<ScoreView | null> => {
  const { rows } = await db.query<ScoreView>(
    `SELECT status, innings, runs, wickets, overs
     FROM score_snapshots
     WHERE client_match_id = $1
     ORDER BY (provider = $2) DESC
     LIMIT 1`,
    [clientMatchId, config.PRIMARY_PROVIDER]
  );
  return rows[0] ?? null;
};

// Commentary precedence is "whole provider wins": serve the primary's list if
// it has any ball, else the secondary's — never a merge of differently-keyed
// balls. Ordered by sequence ASC.
export const getCommentary = async (
  db: Queryable,
  clientMatchId: string
): Promise<CommentaryView[]> => {
  const { rows } = await db.query<{
    ball_id: string;
    sequence: string;
    revision: number;
    innings: number | null;
    over: number | null;
    ball: number | null;
    text: string;
  }>(
    `WITH chosen AS (
       SELECT provider FROM commentary
       WHERE client_match_id = $1
       ORDER BY (provider = $2) DESC
       LIMIT 1
     )
     SELECT ball_id, sequence, revision, innings, over, ball, text
     FROM commentary
     WHERE client_match_id = $1 AND provider = (SELECT provider FROM chosen)
     ORDER BY sequence ASC`,
    [clientMatchId, config.PRIMARY_PROVIDER]
  );
  return rows.map((r) => ({
    ballId: r.ball_id,
    sequence: Number(r.sequence), // BIGINT arrives as string from pg
    revision: r.revision,
    innings: r.innings,
    over: r.over,
    ball: r.ball,
    text: r.text,
  }));
};

// All matches with their resolved (precedence-applied) score. score is null
// until a snapshot exists for the match.
export const listMatches = async (db: Queryable): Promise<MatchSummary[]> => {
  const { rows } = await db.query<{
    client_match_id: string;
    status: MatchStatus | null;
    innings: number | null;
    runs: number | null;
    wickets: number | null;
    overs: string | null;
  }>(
    `SELECT m.client_match_id, s.status, s.innings, s.runs, s.wickets, s.overs
     FROM matches m
     LEFT JOIN LATERAL (
       SELECT status, innings, runs, wickets, overs
       FROM score_snapshots ss
       WHERE ss.client_match_id = m.client_match_id
       ORDER BY (ss.provider = $1) DESC
       LIMIT 1
     ) s ON true
     ORDER BY m.client_match_id`,
    [config.PRIMARY_PROVIDER]
  );
  return rows.map((r) => ({
    clientMatchId: r.client_match_id,
    status: r.status,
    score:
      r.status === null
        ? null
        : { innings: r.innings!, runs: r.runs!, wickets: r.wickets!, overs: r.overs! },
  }));
};

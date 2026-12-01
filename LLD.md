# Low-Level Design — Live Sports Match Data Aggregator

> Scope note: This is the engineering LLD used to build the system. A reader-facing
> `DESIGN.md` (database choice, trade-offs, scale discussion) is derived from this
> once the build is done. The deployed artifact is deliberately **one process + one
> Postgres**, per the assignment; this LLD records the seams that let it scale without
> a rewrite.

---

## 1. Components & processes

Three runnable processes + one database. All share one TypeScript codebase.

```
                         POST {webhookPath}
 ┌──────────────────┐   (push, at-least-once)   ┌─────────────────────────┐
 │ Provider A mock  │ ─────────────────────────►│                         │
 │ (push generator) │                            │      AGGREGATOR         │
 └──────────────────┘                            │                         │   GET /matches
                                                 │  ┌───────────────────┐  │   GET /matches/:id
 ┌──────────────────┐   GET /score /commentary   │  │  core (ports)     │  │ ─► GET /matches/:id/score
 │ Provider B mock  │ ◄───────────────────────── │  │  repository       │  │   GET /matches/:id/commentary
 │ (poll server)    │ ───── 200 / 503 ──────────►│  └───────────────────┘  │
 └──────────────────┘        (poller pulls)      │        │                │
                                                 └────────┼────────────────┘
                                                          ▼
                                                   ┌──────────────┐
                                                   │  Postgres    │ (durable, Docker volume)
                                                   └──────────────┘
```

| Process | Entry point | Port (default) | Role |
|---|---|---|---|
| Aggregator | `src/bin/start-aggregator.ts` | 3000 | Webhook intake + poller + client read API |
| Provider B mock | `src/bin/start-provider-b.ts` | 4000 | Deterministic poll endpoints |
| Provider A generator | `src/bin/run-provider-a.ts` | — (one-shot) | POSTs the scripted push timeline, then exits |

The aggregator's **poller** runs inside the aggregator process on an interval and pulls Provider B.

---

## 2. File / module layout

```
src/
├── config.ts                 # env → typed config (ports, DATABASE_URL, primary provider, mapping)
├── db/
│   ├── pool.ts               # pg Pool factory
│   ├── schema.sql            # DDL (idempotent, IF NOT EXISTS) + seed match mapping
│   └── migrate.ts            # apply schema.sql on startup
├── domain/
│   ├── types.ts              # canonical internal model (provider-agnostic)
│   └── rules.ts              # PURE: isSnapshotNewer(), isCommentaryNewer() — unit-tested
├── aggregator/
│   ├── repository.ts         # all SQL: conditional upserts + read projections
│   ├── ingest.ts             # ports: ingestPushEvent(), ingestPollSnapshot(), ingestPollCommentary()
│   ├── poller.ts             # pollProviderBOnce() + interval loop
│   ├── routes.ts             # express routes: webhook + client read API
│   └── server.ts             # buildServer(pool, config) → express app (no listen)
├── providers/
│   ├── provider-a-push.ts    # normalize A payload → canonical; the push generator
│   └── provider-b-poll.ts    # Provider B mock server + its deterministic script
├── scenarios/
│   └── timelines.ts          # Provider A worked-example events; Provider B score/commentary script
└── bin/                      # thin process entry points (wire config + listen)
test/
├── rules.test.ts             # pure rule unit tests
├── ingest-push.test.ts       # ordered, duplicate, out-of-order+late ball, correction
├── poll.test.ts              # repeated identical poll, stale poll, 503 leaves last good
├── api.test.ts               # client read API shapes + unknown id 404
└── restart.test.ts           # new app instance, same DB, data still served
```

**Dependency direction:** `bin → server → routes → ingest → repository → db`. `domain/rules.ts` is a
leaf imported by `ingest` and tests. Providers normalize at the edge and call `ingest` ports. The core
never imports provider-specific types — this is the anti-corruption boundary.

---

## 3. Canonical internal model (`domain/types.ts`)

Provider payloads are normalized into these before touching storage. Field names are ours, not the wire's.

```ts
type ProviderId = 'provider-a' | 'provider-b';
type MatchStatus = 'scheduled' | 'live' | 'innings_break' | 'completed' | 'abandoned';

interface Snapshot {               // a full scoreboard, NOT a delta
  sequence: number;                // provider's publication order (per match, per provider)
  revision: number;                // correction counter for this sequence, ≥ 1
  status: MatchStatus;
  innings: number;
  runs: number;
  wickets: number;
  overs: string;                   // opaque, e.g. "12.4" — stored/returned unchanged
  occurredAt: string | null;       // occurredAt (push) / asOf (poll) — informational only
}

interface CommentaryItem {
  ballId: string;                  // stable per provider per match; correction reuses it
  sequence: number;                // display order
  revision: number;                // ≥ 1; higher replaces text
  innings: number | null;
  over: number | null;
  ball: number | null;
  text: string;
}

interface PushEvent {              // normalized Provider A webhook
  provider: ProviderId;
  deliveryId: string;
  providerMatchId: string;
  snapshot?: Snapshot;             // either may be absent
  commentary?: CommentaryItem;
}
```

---

## 4. Database schema (`db/schema.sql`)

Postgres. All DDL `IF NOT EXISTS` so `migrate` is idempotent and restart-safe. Timestamps `timestamptz`.

```sql
-- Client-facing match identity
CREATE TABLE IF NOT EXISTS matches (
  client_match_id TEXT PRIMARY KEY,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- provider match id → client match id (seeded, see §9)
CREATE TABLE IF NOT EXISTS provider_match_map (
  provider          TEXT NOT NULL,
  provider_match_id TEXT NOT NULL,
  client_match_id   TEXT NOT NULL REFERENCES matches(client_match_id),
  PRIMARY KEY (provider, provider_match_id)
);

-- Current (latest-applied) snapshot per (match, provider). One row per provider per match.
CREATE TABLE IF NOT EXISTS score_snapshots (
  client_match_id TEXT NOT NULL REFERENCES matches(client_match_id),
  provider        TEXT NOT NULL,
  sequence        BIGINT NOT NULL,
  revision        INT    NOT NULL,
  status          TEXT   NOT NULL,
  innings         INT    NOT NULL,
  runs            INT    NOT NULL,
  wickets         INT    NOT NULL,
  overs           TEXT   NOT NULL,
  occurred_at     TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_match_id, provider)
);

-- Current commentary per logical ball, keyed by (match, provider, ballId).
CREATE TABLE IF NOT EXISTS commentary (
  client_match_id TEXT NOT NULL REFERENCES matches(client_match_id),
  provider        TEXT NOT NULL,
  ball_id         TEXT NOT NULL,
  sequence        BIGINT NOT NULL,
  revision        INT    NOT NULL,
  innings         INT,
  over            INT,
  ball            INT,
  text            TEXT   NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_match_id, provider, ball_id)
);
CREATE INDEX IF NOT EXISTS commentary_order_idx
  ON commentary (client_match_id, provider, sequence);

-- Idempotency ledger for push delivery
CREATE TABLE IF NOT EXISTS processed_deliveries (
  provider     TEXT NOT NULL,
  delivery_id  TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, delivery_id)
);
```

**Why current-state tables, not an event log:** reads are O(1) PK lookups already shaped for the API
(CQRS-lite). We don't need history; the merge rules only ever need "what's stored now vs. incoming."
Trade-off (noted in DESIGN.md): we keep no audit trail of superseded snapshots.

---

## 5. Core rules (`domain/rules.ts`) — pure, the heart of the system

```ts
// Snapshot is applied only if STRICTLY newer: compare sequence, then revision.
function isSnapshotNewer(incoming: Snapshot, stored: Snapshot | null): boolean {
  if (!stored) return true;
  if (incoming.sequence !== stored.sequence) return incoming.sequence > stored.sequence;
  return incoming.revision > stored.revision;
}

// Commentary text is replaced only if revision is strictly greater. Sequence is display order,
// not a newness signal, so it never gates replacement.
function isCommentaryNewer(incoming: CommentaryItem, stored: CommentaryItem | null): boolean {
  if (!stored) return true;
  return incoming.revision > stored.revision;
}
```

These functions document intent and are unit-tested in isolation. **The same logic is enforced at the
database layer** (§6) as the actual authority under concurrency — the SQL `WHERE` is the source of truth;
`rules.ts` mirrors it for clarity and fast unit tests.

Truth table pinned by tests:
| incoming | stored | snapshot newer? |
|---|---|---|
| (5,1) | (4,9) | yes (seq) |
| (4,2) | (4,1) | yes (rev) |
| (4,1) | (4,1) | **no** |
| (4,1) | (4,2) | no |

---

## 6. Repository (`aggregator/repository.ts`) — conditional upserts are the authority

Writes are **lock-free conditional upserts**; the `WHERE` encodes the rule and is atomic per row, which
is what makes concurrent writes safe without `SELECT ... FOR UPDATE`.

```sql
-- applySnapshot: returns rowCount 1 if applied, 0 if incoming was not strictly newer
INSERT INTO score_snapshots
  (client_match_id, provider, sequence, revision, status, innings, runs, wickets, overs, occurred_at)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
ON CONFLICT (client_match_id, provider) DO UPDATE SET
  sequence=EXCLUDED.sequence, revision=EXCLUDED.revision, status=EXCLUDED.status,
  innings=EXCLUDED.innings, runs=EXCLUDED.runs, wickets=EXCLUDED.wickets,
  overs=EXCLUDED.overs, occurred_at=EXCLUDED.occurred_at, updated_at=now()
WHERE (EXCLUDED.sequence, EXCLUDED.revision)
    > (score_snapshots.sequence, score_snapshots.revision);
```

```sql
-- applyCommentary: returns rowCount 1 if inserted/replaced, 0 if revision not greater
INSERT INTO commentary
  (client_match_id, provider, ball_id, sequence, revision, innings, over, ball, text)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
ON CONFLICT (client_match_id, provider, ball_id) DO UPDATE SET
  sequence=EXCLUDED.sequence, revision=EXCLUDED.revision, innings=EXCLUDED.innings,
  over=EXCLUDED.over, ball=EXCLUDED.ball, text=EXCLUDED.text, updated_at=now()
WHERE EXCLUDED.revision > commentary.revision;
```

The `ON CONFLICT ... WHERE` evaluates against the *existing* row; a losing message updates 0 rows and
leaves state untouched. Note the row-value comparison `(a,b) > (c,d)` is exactly lexicographic — the rule.

Read projections (precedence applied here, §8):
```ts
resolveClientMatchId(db, provider, providerMatchId): Promise<string | null>
getScore(db, clientMatchId): Promise<ScoreView | null>          // primary, else fallback
getCommentary(db, clientMatchId): Promise<CommentaryView[]>      // primary list, else fallback, seq ASC
listMatches(db): Promise<MatchSummary[]>
recordDelivery(db, provider, deliveryId): Promise<{ firstTime: boolean }>  // ON CONFLICT DO NOTHING
```

---

## 7. Ingestion flows (`aggregator/ingest.ts`) — the ports

### 7a. Push (Provider A webhook)
```
ingestPushEvent(pool, event):
  clientMatchId = resolveClientMatchId(event.provider, event.providerMatchId)
  if clientMatchId is null: return { ignored: true }         # unknown mapping → 202, logged
  BEGIN
    { firstTime } = recordDelivery(event.provider, event.deliveryId)   # INSERT .. ON CONFLICT DO NOTHING
    if not firstTime:
        COMMIT; return { duplicate: true }                  # idempotent no-op
    if event.snapshot:    applySnapshot(clientMatchId, event.provider, event.snapshot)
    if event.commentary:  applyCommentary(clientMatchId, event.provider, event.commentary)
  COMMIT
  return { duplicate: false, snapshotApplied, commentaryApplied }
```
Two layers of idempotency: the ledger stops reprocessing; the conditional upserts are themselves
idempotent, so even a ledger bypass (e.g. race) cannot corrupt state.

### 7b. Poll (Provider B)
```
pollProviderBOnce(pool, httpClient, config):
  try:
    score = GET {B}/provider/matches/{bMatchId}/score
    commentary = GET {B}/provider/matches/{bMatchId}/commentary
  catch (non-2xx / network):                                 # e.g. 503
    log + metric; return { ok: false }                       # last good state stays (no write)
  clientMatchId = resolveClientMatchId('provider-b', score.providerMatchId)
  applySnapshot(clientMatchId, 'provider-b', normalize(score.snapshot))
  for item in commentary.items: applyCommentary(clientMatchId, 'provider-b', normalize(item))
  return { ok: true }
```
No `deliveryId` on the poll path — idempotency is intrinsic: an unchanged body is "not strictly newer"
so applies 0 rows; a stale body loses to the stored tuple; identical commentary never duplicates.

---

## 8. Precedence — one view from two providers

Config: `PRIMARY_PROVIDER` (default `provider-a`). Rule, applied in read projections:

- **Score:** serve the primary provider's current snapshot. If the primary has no snapshot yet, fall
  back to the secondary's. (During a primary outage, its last good row persists and is still served.)
- **Commentary:** serve the primary provider's commentary list (sequence ASC). If the primary has none,
  fall back to the secondary's. We do **not** merge the two providers' differently-keyed balls into one
  list — that keeps the output deterministic and avoids double-counting the same physical ball.
- **Cross-provider sequences are never compared.** Precedence is "whole provider wins," chosen by config.

Automatic failover (switching primary mid-match on error) is described in DESIGN.md, not implemented.

---

## 9. Identity mapping (seed)

Seeded in `schema.sql` (configurable via env, these are defaults):

| Provider | providerMatchId | clientMatchId |
|---|---|---|
| provider-a | `a-match-1001` | `match-1001` |
| provider-b | `b-match-1001` | `match-1001` |

```sql
INSERT INTO matches (client_match_id) VALUES ('match-1001') ON CONFLICT DO NOTHING;
INSERT INTO provider_match_map VALUES
  ('provider-a','a-match-1001','match-1001'),
  ('provider-b','b-match-1001','match-1001')
ON CONFLICT DO NOTHING;
```

---

## 10. HTTP contracts

### Aggregator — ingest
`POST {WEBHOOK_PATH}` (default `/ingest/provider-a`) — body = Provider A event (§3 wire form).
- `200 { "status": "ok", "duplicate": false }` — applied (or losing-but-valid message).
- `200 { "status": "ok", "duplicate": true }` — delivery already processed.
- `202 { "status": "ignored", "reason": "unknown providerMatchId" }` — unmapped match.
- `400` — malformed body (zod validation).

**Ack semantics (crash story, documented in DESIGN.md):** we ack **after** the DB commit → at-least-once.
If we crash before the ack, the provider retries the same `deliveryId`; the ledger makes reprocessing a
no-op, so no double-apply. If we crash after commit but before the socket flush, same outcome. We never
ack before commit, so an ack always means "durably stored."

### Aggregator — client read API
| Endpoint | Response |
|---|---|
| `GET /matches` | `[{ clientMatchId, status, score }]` — `score` null until a snapshot exists |
| `GET /matches/:id` | `{ clientMatchId, status, score }` or `404` |
| `GET /matches/:id/score` | `{ status, innings, runs, wickets, overs }` or `404` |
| `GET /matches/:id/commentary` | `[{ ballId, sequence, revision, innings, over, ball, text }]`, sequence ASC |
Unknown `:id` → `404 { error: "unknown match" }`. Commentary may be `[]`.

### Provider B mock — poll
- `GET /provider/matches/:id/score` → `{ provider, providerMatchId, snapshot:{...,asOf} }`
- `GET /provider/matches/:id/commentary` → `{ provider, providerMatchId, items:[...] }`
- Test-control (autoplay off): `POST /_control/reset`, `POST /_control/step { step }`, `POST /_control/mode { mode: 'live'|'stale'|'error' }`.
- `mode:'error'` → `503`. `mode:'stale'` → an older tuple than already served.

---

## 11. Deterministic scenarios (`scenarios/timelines.ts`)

### Provider A push timeline = the spec's worked example (no randomness)
Score notation `runs/wickets`. ballIds `b1..b4`.

| Step | deliveryId | snapshot (seq,rev) | commentary | expected score after | expected commentary after |
|---|---|---|---|---|---|
| 1 | d1 | (1,1) 4/0 "0.4" | b1 rev1 "four" | 4/0 | b1 |
| 2 | d2 | (2,1) 4/1 "0.5" | b2 rev1 "out" | 4/1 | b1,b2 |
| 3 | d2 (repeat) | — | — | 4/1 | unchanged (duplicate) |
| 4 | d4 | (4,1) 10/1 "1.1" | b4 rev1 | 10/1 | b1,b2,b4 |
| 5 | d3 | (3,1) 8/1 "1.0" | b3 rev1 | **10/1** (older snapshot ignored) | b1,b2,b3,b4 (late ball in sequence) |
| 6 | d5 | (4,1) repeat | b2 rev2 "out, review stays out" | **10/1** (not strictly newer) | one b2, text replaced |

This single timeline exercises: ordered delivery, repeated deliveryId, out-of-order (d4 before d3),
delayed older snapshot, and a correction. `run-provider-a.ts` POSTs these in array order.

### Provider B poll script (autoplay = happy path; control endpoints add stale/error)
| step | snapshot (seq,rev) | status | commentary items (cumulative) |
|---|---|---|---|
| 0 | (15,1) 98/2 "12.4" | live | bb1 (seq70) |
| 1 | (16,1) 104/2 "13.2" | live | bb1, bb2 (seq71) |
| 2 | (17,3) 110/3 "14.0" | live | bb1, bb2, bb3 (seq72) |
| 3 | (18,1) 110/3 "14.0" | innings_break | (unchanged list) |
Special (via `/_control/mode`): `stale` → (14,1) [older than any served]; `error` → HTTP 503.
"Unchanged response" = poll the same step twice. Autoplay clamps at the last step (so the demo settles good).

---

## 12. Test matrix (maps 1:1 to required cases)

| # | Required case | Test | Assertion |
|---|---|---|---|
| 1 | ordered ingestion | ingest-push | after d1,d2 → score 4/1, commentary [b1,b2] |
| 2 | duplicate push delivery | ingest-push | d2 twice → one b2, state unchanged, `duplicate:true` |
| 3 | older snapshot after newer + late ball in order | ingest-push | d4 then d3 → score 10/1, commentary [b1,b2,b3,b4] |
| 4 | commentary correction | ingest-push | d5 b2 rev2 → one b2 text replaced, score still 10/1 |
| 5 | repeated identical polls | poll | pollOnce ×2 same step → one bb1, snapshot unchanged |
| 6 | stale poll | poll | newer then `mode:stale` → stored stays newer |
| 7 | provider error → last good state | poll | `mode:error` (503) → prior stored snapshot intact |
| 8 | restart against same DB | restart | ingest, build fresh server on same pool → reads return data |
| — | snapshot/commentary rules | rules | truth table in §5 |
| — | unknown match id | api | `GET /matches/nope` → 404 |
| — | concurrency (bonus) | ingest-push | N concurrent out-of-order applies → converges to newest |

Tests run against a real Postgres (the compose DB or a local one via `DATABASE_URL`); `beforeEach`
truncates tables. Rationale: the conditional upserts/row-locking are the thing under test — an in-memory
fake wouldn't exercise them.

---

## 13. Configuration (`config.ts`)

| Env | Default | Used by |
|---|---|---|
| `PORT` | 3000 | aggregator |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/aggregator` | all |
| `WEBHOOK_PATH` | `/ingest/provider-a` | aggregator, generator |
| `PRIMARY_PROVIDER` | `provider-a` | read projections |
| `CLIENT_MATCH_ID` | `match-1001` | seed |
| `PROVIDER_A_MATCH_ID` | `a-match-1001` | generator, seed |
| `PROVIDER_B_MATCH_ID` | `b-match-1001` | poller, seed |
| `PROVIDER_B_URL` | `http://localhost:4000` | poller |
| `POLL_INTERVAL_MS` | 3000 | poller |
| `POLL_ENABLED` | true | aggregator |
| `AGGREGATOR_URL` | `http://localhost:3000` | generator |
| `PROVIDER_B_PORT` | 4000 | provider-b mock |
| `PROVIDER_B_AUTOPLAY` | false (true in compose) | provider-b mock |

---

## 14. Concurrency, failure, and restart — explicit guarantees

- **Concurrency:** correctness lives in the DB, not the app. Each write is a single atomic conditional
  upsert; losing writers update 0 rows. No read-modify-write in app code, so no lost updates. Holds for
  concurrent webhooks, concurrent poll+webhook, and multiple app replicas against one DB.
- **Idempotency:** push → ledger + idempotent upsert; poll → idempotent upsert (no ledger needed).
- **Provider error:** poller catches non-2xx/network, writes nothing, logs; last good row is still served.
- **Crash around ack:** ack only post-commit (at-least-once); retried `deliveryId` is a no-op.
- **Restart:** state is 100% in Postgres; a fresh process on the same DB serves prior score/status/commentary.
  (Surviving a wiped DB is explicitly out of scope.)
- **Single-process assumption:** none required for correctness — the design is multi-replica-safe because
  all mutation is atomic in Postgres. Stated in DESIGN.md.

---

## 15. Tech choices (summary; expanded in DESIGN.md)

- **Runtime:** Node 20 + TypeScript, run via `tsx` (no separate build step to run; `tsc --noEmit` for typecheck).
- **HTTP:** Express. **DB driver:** `pg`. **Validation:** `zod` at the webhook edge. **Tests:** Vitest + supertest.
- **DB:** Postgres 16 in Docker Compose with a named volume for durability across restarts.
- **Why Postgres over SQLite:** the concurrency story (atomic conditional upserts, `ON CONFLICT ... WHERE`)
  and the honest scale narrative (read replicas, partitioning) read better for a high-throughput service.
```

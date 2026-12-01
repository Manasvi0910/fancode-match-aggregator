# Design — Live Sports Match Data Aggregator

A reader-facing companion to [`LLD.md`](./LLD.md). The LLD is the build spec (every file, table,
SQL statement); this document explains the **decisions and trade-offs** behind it — database choice,
the correctness model, failure behaviour, and how it would scale. Where the LLD says "see DESIGN.md",
this is that section.

---

## 1. The problem, in one paragraph

The same cricket match arrives from two providers that disagree on almost everything about delivery.
**Provider A pushes** webhooks: at-least-once, so duplicates happen; out-of-order, so an older update
can land after a newer one; and it issues **corrections** (a ball's text is restated). **Provider B
is polled**: we pull on an interval, the body may be **unchanged**, **stale** (an older scoreboard
than we already have), or the endpoint may be **down** (503). The job is to fold both into one
client-facing view that is always internally consistent, never regresses, and survives a restart.

Everything downstream follows from one observation: **"newer wins" is the only hard rule**, and it
must hold under duplicates, reordering, concurrency, and crashes. So the design pushes that rule down
to the one place that can enforce it atomically — the database row.

---

## 2. Why Postgres (and why not the alternatives)

| Option | Why not |
|---|---|
| **In-memory / in-process map** | Loses everything on restart; the brief explicitly wants durable state. No concurrency story beyond one process. |
| **SQLite** | Durable and simple, but its writer is effectively single-threaded (one write lock). The interesting part of this problem *is* concurrent conditional writes (push + poll + corrections racing). SQLite would serialize them behind a lock rather than let the engine arbitrate per row, and the "scale later" story (replicas, partitioning) doesn't exist. |
| **A log / event store (Kafka, append-only table)** | Correct but over-built for the ask. We'd then need a projection layer to answer "what's the score now". Reads would be O(log) folds instead of O(1) lookups. We keep no history by choice (§5). |
| **Postgres** ✅ | Gives us the one primitive this design is built on: an **atomic conditional upsert** (`INSERT … ON CONFLICT … DO UPDATE … WHERE`). The `WHERE` is evaluated against the existing row inside the same statement, so "apply only if strictly newer" is a single lock-free operation. Plus an honest scale path. |

The decision is really "what enforces *newer wins* under concurrency?" — and Postgres lets the **row**
enforce it, which is both simpler and safer than doing it in application code.

---

## 3. The correctness model: the database row is the authority

Every mutation is one statement:

```sql
INSERT INTO score_snapshots (…) VALUES (…)
ON CONFLICT (client_match_id, provider) DO UPDATE SET …, updated_at = now()
WHERE (EXCLUDED.sequence, EXCLUDED.revision) > (score_snapshots.sequence, score_snapshots.revision);
```

Three properties fall out of this for free:

1. **Newer-wins is atomic and lock-free.** The row-value comparison `(a,b) > (c,d)` is exactly
   lexicographic — compare sequence, then revision — the same rule stated in `domain/rules.ts`. A
   losing message (older, equal, or duplicate) matches the conflict but fails the `WHERE`, so it
   updates **0 rows** and leaves state untouched. No `SELECT … FOR UPDATE`, no read-modify-write in
   app code, therefore **no lost updates** — under concurrent webhooks, concurrent poll+webhook, or
   multiple app replicas against one DB.

2. **`rules.ts` is a mirror, not the source of truth.** The pure functions exist to *document* intent
   and to be unit-tested in isolation (fast, no DB). The SQL `WHERE` is the actual authority under
   concurrency. They are kept byte-for-byte equivalent on purpose; the truth table in LLD §5 pins it.

3. **Commentary corrections are the same idea, keyed differently.** Commentary is keyed by
   `(match, provider, ballId)` and gated by `revision` only — sequence is *display order*, not a
   newness signal, so a late ball still inserts in its sequence slot while a re-sent ball with equal
   revision is a no-op and a higher revision replaces the text in place.

### Trade-off: no audit trail

We store **current state only** (CQRS-lite: write tables already shaped for the read API). We do
**not** keep superseded snapshots. The merge rule never needs history — it only ever compares "stored
now vs. incoming" — so an event log would be weight we don't use. The cost: if you wanted to answer
"what did the score look like 5 minutes ago" or debug *why* a value was overwritten, that data is
gone. For this service's job (serve the live truth) that's the right trade; for a system that needed
replay or audit, it would not be, and the seam to add an append-only `snapshot_events` table is clean.

---

## 4. Idempotency: two independent layers

- **Push** carries a `deliveryId`. We write it to a `processed_deliveries` ledger with
  `ON CONFLICT DO NOTHING` inside the same transaction as the apply; a second delivery of the same id
  finds the row already there and short-circuits to a no-op (`duplicate: true`). But even if the
  ledger were bypassed (a race, a bug), the conditional upserts are **themselves** idempotent — a
  re-applied snapshot is "not strictly newer" and a re-applied ball has equal revision. Two layers,
  so neither is a single point of failure.
- **Poll** needs **no ledger at all**. Idempotency is intrinsic: an unchanged body is not strictly
  newer (0 rows), a stale body loses the row-value comparison, identical commentary never duplicates.
  This is why the poll path is a bare upsert, not a transaction.

---

## 5. Failure behaviour — what happens when things go wrong

| Failure | Behaviour | Mechanism |
|---|---|---|
| **Provider B returns 503 / times out** | Last good state stays served; nothing is written. | Poller catches non-2xx/network, logs, returns `ok:false` before any write. |
| **Provider B returns a stale scoreboard** | Stored (newer) row wins and stays. | Conditional upsert — stale tuple fails the `WHERE`. |
| **Duplicate webhook** | Idempotent no-op, acked `duplicate:true`. | Delivery ledger + idempotent upsert. |
| **Out-of-order webhook** (older after newer) | Older snapshot ignored; a late *ball* still lands in sequence. | Snapshot gated on `(seq,rev)`; commentary gated on `revision` only. |
| **Crash around the ack** | At-least-once; the retried `deliveryId` is a no-op. | Ack is sent **only after** the DB commit (§6). |
| **Process restart** | Fresh process on the same DB serves prior score/status/commentary. | 100% of state is in Postgres; nothing lives in memory. |
| **Unknown match id** | `202 ignored` (push) / `404` (read) — accepted but stored nowhere. | Mapping lookup returns null; we ack so the provider stops retrying. |

### Ack semantics (the crash story)

We **never ack before commit**. The webhook returns `200` only after the transaction commits, which
makes the contract **at-least-once**: if we crash before the ack (or after commit but before the
socket flush), Provider A retries the same `deliveryId`, and the ledger makes reprocessing a no-op.
An ack therefore always means "durably stored" — never "received but maybe lost".

---

## 6. Precedence — one view from two providers

Reads apply a config-driven precedence (`PRIMARY_PROVIDER`, default `provider-a`), and it is
deliberately **"whole provider wins,"** not a cross-provider merge:

- **Score:** serve the primary's current snapshot; if the primary has none yet, fall back to the
  secondary's. During a primary outage its last good row persists and is still served (we never
  blank out). Implemented as `ORDER BY (provider = $primary) DESC LIMIT 1` — the primary's row sorts
  first when present, the secondary's otherwise.
- **Commentary:** serve the primary's list if it has any ball, else the secondary's entire list. We
  do **not** interleave the two providers' differently-keyed balls — A's `b3` and B's `bb3` are not
  the same physical delivery, and merging them would double-count and make output non-deterministic.
- **Cross-provider sequences are never compared.** A's `seq` and B's `seq` are different number lines;
  comparing them would be meaningless. Precedence is a provider-level choice, made by config.

### Deliberately not implemented: automatic failover

A tempting feature is *switching primary mid-match* when the primary errors. We don't. It adds a
state machine (when to fail over, when to fail back, how to avoid flapping) and a correctness
question (the two providers' sequences aren't comparable, so "resume where we left off" is ill-defined).
The static fallback above already covers the common case — a missing primary is served from the
secondary — without any of that risk. The config knob (`PRIMARY_PROVIDER`) is the manual override.

---

## 7. Concurrency & scale — the honest version

**Correctness needs no single-process assumption.** Because every mutation is a single atomic
conditional upsert and there's no read-modify-write in app code, the design is already
**multi-replica-safe**: run N aggregator instances against one Postgres and they cannot corrupt each
other. The deployed artifact is one process + one Postgres (per the brief), but that's a packaging
choice, not a correctness requirement.

How it grows, without a rewrite:

- **Reads scale horizontally.** The read API is O(1) PK/index lookups over current-state tables. Add
  Postgres **read replicas** and point `GET /matches/*` at them; writes are tiny and stay on primary.
- **More matches → partition by match.** Every table is keyed by `client_match_id`; the hot tables
  partition cleanly on it. Nothing in the write path assumes a single match.
- **More providers → add a normalizer.** Providers are isolated behind the anti-corruption boundary
  (`providers/*` normalize to the canonical model). A third provider is a new normalizer + a mapping
  row + a precedence entry; the core doesn't change.
- **Higher push volume → the webhook is stateless.** It validates, normalizes, and does one short
  transaction. Put K instances behind a load balancer; the ledger + conditional upserts make
  concurrent delivery safe.

What would need real work beyond this exercise: cross-region write locality, exactly-once *delivery*
end-to-end (we provide at-least-once + idempotency, which is the pragmatic equivalent), and retention
if an audit trail were later required (§3).

---

## 8. Tech choices (and why they're boring on purpose)

- **Bun + TypeScript** — one runtime for app, scripts, and tests; no separate build step to run.
  Chosen to match the team's existing service conventions.
- **Hono** — a thin HTTP layer; `buildServer(pool)` returns an app **without** listening, which is
  what makes the whole thing testable (`app.fetch(req)` in tests) and multi-instance-safe.
- **`pg`** — the conditional-upsert SQL is the heart of the system; a thin driver keeps it visible
  rather than hidden behind an ORM.
- **zod** — validation at exactly one place, the webhook edge, so malformed input is a `400` and the
  core only ever sees well-typed canonical data.
- **Tests against a real Postgres** — the conditional upserts and row-value comparisons *are* the
  thing under test. An in-memory fake would pass while testing nothing that matters, so the suite
  truncates and runs against a live database (LLD §12).

---

## 9. What's intentionally out of scope

Surviving a **wiped database** (we persist to Postgres, not beyond it), **authentication** on the
endpoints, back-pressure/rate-limiting, and a metrics/tracing stack. Each is a known gap with an
obvious place to land, left out to keep the core — *normalize two providers, let the row enforce
newer-wins, serve one consistent view* — legible.

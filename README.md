# Live Sports Match Data Aggregator

Ingests the **same cricket match** from two providers that behave very differently —
Provider A **pushes** webhooks (at-least-once, out-of-order, with corrections), Provider B
is **polled** (may be stale or down) — normalizes both into one canonical model, and serves a
single client-facing view. State is durable in Postgres and survives restarts.

The full engineering design is in [`LLD.md`](./LLD.md). This README is the run book.

## Stack

Bun + Hono (HTTP) · `pg` (Postgres) · zod (webhook validation) · Biome (format/lint) · `bun test`.
One TypeScript codebase, three runnable processes, one Postgres.

| Process | Entry point | Port | Role |
|---|---|---|---|
| Aggregator | `src/bin/start-aggregator.ts` | 3000 | Webhook intake + Provider B poller + client read API |
| Provider B mock | `src/bin/start-provider-b.ts` | 4000 | Deterministic poll endpoints + test controls |
| Provider A generator | `src/bin/run-provider-a.ts` | — | One-shot: POSTs the scripted push timeline, then exits |

## Run it — Docker (one command)

```bash
docker compose up --build
```

Brings up Postgres (durable named volume), the Provider B mock (autoplay on), the aggregator
(polling B), and the one-shot Provider A generator. Then:

```bash
curl localhost:3000/matches
curl localhost:3000/matches/match-1001/score
curl localhost:3000/matches/match-1001/commentary
```

## Run it — locally (Bun + a Postgres)

```bash
bun install
createdb aggregator                      # or set DATABASE_URL to any Postgres

# terminal 1 — Provider B mock (autoplay so the score advances on its own)
PROVIDER_B_AUTOPLAY=true bun run provider-b

# terminal 2 — aggregator (migrates on boot, starts polling B)
bun run aggregator

# terminal 3 — replay the Provider A push timeline, then read
bun run provider-a
curl localhost:3000/matches/match-1001/score
```

With Provider A present it is the **primary** (configurable via `PRIMARY_PROVIDER`), so its
`10/1` worked-example state is served; before it arrives, the aggregator falls back to Provider
B's polled state. That precedence is the whole point of the read layer (LLD §8).

## Test

```bash
bun test     # runs against a REAL Postgres (see below) — the conditional upserts are the thing under test
```

Tests default `DATABASE_URL` to `postgres://$USER@localhost:5432/aggregator_test`
(see `test/support/env.ts`); override it to point anywhere, e.g.:

```bash
createdb aggregator_test
DATABASE_URL=postgres://postgres:postgres@localhost:5432/aggregator_test bun test
```

The suite maps 1:1 to the LLD §12 matrix: pure rule truth table, ordered/duplicate/out-of-order/
correction push cases, repeated/stale/error poll cases, restart durability, unknown-id 404, and a
concurrency convergence check.

## Lint / typecheck

```bash
bun run lint   # biome format --write && tsc --noEmit && biome check
```

## How it holds together

- **Anti-corruption boundary.** `providers/` own each wire format and normalize to the canonical
  model in `domain/types.ts`; the core never sees a provider-specific token.
- **The DB is the authority.** Every write is a single atomic conditional upsert
  (`ON CONFLICT ... WHERE (seq,rev) > (seq,rev)`); a losing/stale/duplicate message updates 0 rows.
  `domain/rules.ts` mirrors that rule for fast unit tests. No read-modify-write, so no lost updates
  under concurrency or multiple replicas.
- **Idempotency.** Push → delivery ledger + idempotent upserts; poll → idempotent upsert, no ledger
  needed (an unchanged or stale body is "not strictly newer").
- **Durability.** All state is in Postgres; a fresh process on the same DB serves prior data.

## Key configuration

Defaults let the demo run with zero env (see `.env.example` / `src/config.ts`): `PORT=3000`,
`DATABASE_URL`, `WEBHOOK_PATH=/ingest/provider-a`, `PRIMARY_PROVIDER=provider-a`, `PROVIDER_B_URL`,
`POLL_INTERVAL_MS=3000`, `POLL_ENABLED=true`, `PROVIDER_B_AUTOPLAY`, and the seed match-id mapping.

// Preloaded for `bun test` (see bunfig.toml). Tests run against a REAL Postgres
// — the conditional upserts / row-value comparisons are the thing under test,
// so an in-memory fake would not exercise them (LLD §12).
//
// DATABASE_URL defaults to a local test DB but a real value always wins, so CI
// or docker can point it at the compose Postgres:
//   DATABASE_URL=postgres://postgres:postgres@localhost:5432/aggregator_test bun test
const user = process.env.USER ?? 'postgres';
const defaults: Record<string, string> = {
  DATABASE_URL: `postgres://${user}@localhost:5432/aggregator_test`,
  PRIMARY_PROVIDER: 'provider-a',
  CLIENT_MATCH_ID: 'match-1001',
  PROVIDER_A_MATCH_ID: 'a-match-1001',
  PROVIDER_B_MATCH_ID: 'b-match-1001',
  POLL_ENABLED: 'false',
};

for (const [key, value] of Object.entries(defaults)) {
  process.env[key] ??= value;
}

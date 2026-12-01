// env → typed config (LLD §13). Every setting has a default so the demo runs
// with zero env; real values always win. Unlike the reference service we do not
// hard-fail on missing vars — this is a self-contained exercise, not a deploy.
import type { ProviderId } from './domain/types';

const str = (name: string, fallback: string): string => process.env[name] ?? fallback;

const int = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isNaN(n) ? fallback : n;
};

const bool = (name: string, fallback: boolean): boolean => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
};

const primaryProvider = ((): ProviderId => {
  const v = str('PRIMARY_PROVIDER', 'provider-a');
  return v === 'provider-b' ? 'provider-b' : 'provider-a';
})();

export const config = {
  // Aggregator process
  PORT: int('PORT', 3000),
  DATABASE_URL: str('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/aggregator'),
  WEBHOOK_PATH: str('WEBHOOK_PATH', '/ingest/provider-a'),
  PRIMARY_PROVIDER: primaryProvider,

  // Identity mapping (seed, LLD §9)
  CLIENT_MATCH_ID: str('CLIENT_MATCH_ID', 'match-1001'),
  PROVIDER_A_MATCH_ID: str('PROVIDER_A_MATCH_ID', 'a-match-1001'),
  PROVIDER_B_MATCH_ID: str('PROVIDER_B_MATCH_ID', 'b-match-1001'),

  // Poller (runs inside the aggregator process)
  PROVIDER_B_URL: str('PROVIDER_B_URL', 'http://localhost:4000'),
  POLL_INTERVAL_MS: int('POLL_INTERVAL_MS', 3000),
  POLL_ENABLED: bool('POLL_ENABLED', true),

  // Provider A generator (one-shot)
  AGGREGATOR_URL: str('AGGREGATOR_URL', 'http://localhost:3000'),

  // Provider B mock
  PROVIDER_B_PORT: int('PROVIDER_B_PORT', 4000),
  PROVIDER_B_AUTOPLAY: bool('PROVIDER_B_AUTOPLAY', false),
};

export type Config = typeof config;

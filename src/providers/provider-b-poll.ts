// Provider B lives on the POLL side: it exposes read endpoints the aggregator
// pulls on an interval. This module owns B's wire shape + status vocabulary,
// the normalizers into the canonical model, AND a deterministic mock server
// (the real Provider B, faked) driven by a scripted timeline plus test-control
// endpoints. B is anti-corrupted here exactly as A is in provider-a-push.ts.
import type { CommentaryItem, MatchStatus, Snapshot } from '../domain/types';
import { providerBScript, providerBStaleSnapshot } from '../scenarios/timelines';

const B_STATUS: Record<string, MatchStatus> = {
  scheduled: 'scheduled',
  in_play: 'live',
  mid_innings: 'innings_break',
  complete: 'completed',
  abandoned: 'abandoned',
};

export interface ProviderBWireSnapshot {
  seq: number;
  rev: number;
  status: string; // B's vocabulary, mapped in normalizeBSnapshot
  inngs: number;
  r: number;
  w: number;
  ov: string;
  asOf: string | null;
}

export interface ProviderBWireItem {
  id: string;
  seq: number;
  rev: number;
  inngs: number | null;
  over: number | null;
  ball: number | null;
  text: string;
}

export interface ProviderBScoreResponse {
  provider: 'provider-b';
  providerMatchId: string;
  snapshot: ProviderBWireSnapshot;
}

export interface ProviderBCommentaryResponse {
  provider: 'provider-b';
  providerMatchId: string;
  items: ProviderBWireItem[];
}

export const normalizeBSnapshot = (w: ProviderBWireSnapshot): Snapshot => ({
  sequence: w.seq,
  revision: w.rev,
  status: B_STATUS[w.status],
  innings: w.inngs,
  runs: w.r,
  wickets: w.w,
  overs: w.ov,
  occurredAt: w.asOf,
});

export const normalizeBCommentary = (w: ProviderBWireItem): CommentaryItem => ({
  ballId: w.id,
  sequence: w.seq,
  revision: w.rev,
  innings: w.inngs,
  over: w.over,
  ball: w.ball,
  text: w.text,
});

// --- The mock server --------------------------------------------------------
// Holds a step cursor and a mode. Autoplay walks the cursor forward and clamps
// at the last step so the demo settles on a good state. Control endpoints let
// tests force `stale` (an older tuple than already served) or `error` (503).

export type ProviderBMode = 'live' | 'stale' | 'error';

export interface ProviderBMock {
  fetch(req: Request): Promise<Response>;
  startAutoplay(intervalMs: number): void;
  stopAutoplay(): void;
  // test seams
  reset(): void;
  setStep(step: number): void;
  setMode(mode: ProviderBMode): void;
  currentStep(): number;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export const createProviderBMock = (): ProviderBMock => {
  let step = 0;
  let mode: ProviderBMode = 'live';
  let timer: ReturnType<typeof setInterval> | null = null;

  const clampStep = (n: number): number => Math.max(0, Math.min(n, providerBScript.length - 1));

  const scoreFor = (providerMatchId: string): ProviderBScoreResponse => ({
    provider: 'provider-b',
    providerMatchId,
    snapshot: mode === 'stale' ? providerBStaleSnapshot : providerBScript[step].snapshot,
  });

  const commentaryFor = (providerMatchId: string): ProviderBCommentaryResponse => ({
    provider: 'provider-b',
    providerMatchId,
    items: providerBScript[step].items,
  });

  return {
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const parts = url.pathname.split('/').filter(Boolean);

      // /provider/matches/:id/score | /commentary
      if (parts[0] === 'provider' && parts[1] === 'matches' && parts.length === 4) {
        const providerMatchId = parts[2];
        const leaf = parts[3];
        if (mode === 'error') return json({ error: 'provider unavailable' }, 503);
        if (leaf === 'score') return json(scoreFor(providerMatchId));
        if (leaf === 'commentary') return json(commentaryFor(providerMatchId));
      }

      // /_control/reset | /_control/step | /_control/mode
      if (parts[0] === '_control' && req.method === 'POST') {
        const body = (await req.json().catch(() => ({}))) as {
          step?: number;
          mode?: ProviderBMode;
        };
        if (parts[1] === 'reset') {
          this.reset();
          return json({ ok: true, step, mode });
        }
        if (parts[1] === 'step' && typeof body.step === 'number') {
          this.setStep(body.step);
          return json({ ok: true, step });
        }
        if (parts[1] === 'mode' && body.mode) {
          this.setMode(body.mode);
          return json({ ok: true, mode });
        }
        return json({ error: 'bad control request' }, 400);
      }

      return json({ error: 'not found' }, 404);
    },

    startAutoplay(intervalMs: number): void {
      if (timer) return;
      timer = setInterval(() => {
        step = clampStep(step + 1);
      }, intervalMs);
    },

    stopAutoplay(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },

    reset(): void {
      step = 0;
      mode = 'live';
    },
    setStep(n: number): void {
      step = clampStep(n);
    },
    setMode(m: ProviderBMode): void {
      mode = m;
    },
    currentStep(): number {
      return step;
    },
  };
};

// Convenience for the poller/tests: fetch + normalize in one call against any
// base URL (the real mock process, or an in-test mock's `fetch`).
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const fetchProviderBScore = async (
  fetchImpl: FetchLike,
  baseUrl: string,
  providerMatchId: string
): Promise<ProviderBScoreResponse> => {
  const res = await fetchImpl(`${baseUrl}/provider/matches/${providerMatchId}/score`);
  if (!res.ok) throw new Error(`provider-b score ${res.status}`);
  return (await res.json()) as ProviderBScoreResponse;
};

export const fetchProviderBCommentary = async (
  fetchImpl: FetchLike,
  baseUrl: string,
  providerMatchId: string
): Promise<ProviderBCommentaryResponse> => {
  const res = await fetchImpl(`${baseUrl}/provider/matches/${providerMatchId}/commentary`);
  if (!res.ok) throw new Error(`provider-b commentary ${res.status}`);
  return (await res.json()) as ProviderBCommentaryResponse;
};

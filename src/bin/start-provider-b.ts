// Provider B mock process (LLD §1): deterministic poll endpoints + test-control.
// With PROVIDER_B_AUTOPLAY the step cursor walks forward on an interval and
// clamps at the last step, so an unattended demo settles on a good state.
import { config } from '../config';
import { createProviderBMock } from '../providers/provider-b-poll';

const mock = createProviderBMock();
const server = Bun.serve({ port: config.PROVIDER_B_PORT, fetch: (req) => mock.fetch(req) });
console.log(
  `[provider-b] listening on :${config.PROVIDER_B_PORT}  autoplay=${config.PROVIDER_B_AUTOPLAY}`
);

if (config.PROVIDER_B_AUTOPLAY) mock.startAutoplay(config.POLL_INTERVAL_MS);

const shutdown = (signal: string): void => {
  console.log(`[provider-b] ${signal} — shutting down`);
  mock.stopAutoplay();
  server.stop();
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

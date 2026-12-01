// Provider A generator process (LLD §1): one-shot. POSTs the scripted push
// timeline to the aggregator webhook in order, logs each ack, then exits.
import { config } from '../config';
import { runProviderA } from '../providers/provider-a-push';
import { providerATimeline } from '../scenarios/timelines';

await runProviderA(config.AGGREGATOR_URL, config.WEBHOOK_PATH, providerATimeline);
console.log('[provider-a] timeline complete');
process.exit(0);

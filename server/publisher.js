// Scheduled publishing entry points. The work itself is in delivery.js (per-channel deliveries
// through the network adapters in networks/); channels that are not connected are recorded as
// "not sent", so planning and demos work before any network is connected.
import { runPublishing } from './delivery.js';

/** Publish everything that is due and advance deliveries in progress. Safe to run from several processes. */
export async function runDuePosts(options) {
  return runPublishing(options);
}

/** Local server: run every `intervalMs` (Vercel uses request-triggered runs and the cron endpoint instead). */
export function startPublisher(intervalMs = 15_000) {
  let running = false;
  const tick = async () => {
    if (running) return; // a long upload may outlast the interval
    running = true;
    try { await runDuePosts(); } catch (err) { console.error('[publisher]', err); } finally { running = false; }
  };
  tick();
  return setInterval(tick, intervalMs);
}

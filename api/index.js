// Vercel entry point: the whole Express app as one serverless function.
// vercel.json rewrites /api/*, OAuth callbacks, the public link routes and /media-store/* here;
// Vercel serves public/ itself. There are no timers on serverless, so publishing runs in the
// background after a request is answered (at most once a minute per instance, via waitUntil)
// and from the cron endpoint /api/cron/tick (see server/app.js and vercel.json).
import { waitUntil } from '@vercel/functions';
import { migrate, describeDbError } from '../server/db.js';
import { createApp } from '../server/app.js';
import { runDuePosts } from '../server/publisher.js';

const app = createApp();
let ready = null;
let lastRun = 0;

export default async function handler(req, res) {
  ready ??= migrate().catch((err) => { ready = null; throw err; });
  try {
    await ready;
  } catch (err) {
    console.error('[startup] database', err);
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: `Database problem: ${describeDbError(err)}` }));
    return;
  }
  if (Date.now() - lastRun > 60_000) {
    lastRun = Date.now();
    // Real uploads can take a while: never make the visitor wait for them.
    waitUntil(runDuePosts().catch((err) => console.error('[publisher]', err)));
  }
  return app(req, res);
}

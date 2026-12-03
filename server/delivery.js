// Publishing engine: due posts → one delivery per channel → network adapters → post status.
//
// 1. queueDuePosts: scheduled posts that are due become 'publishing' with a post_deliveries row
//    per channel. Channels without a working connection are 'skipped' (recorded, not sent).
// 2. runQueue: claims deliveries (row lock + lease, so two servers never send the same one) and
//    runs the adapter in steps until it publishes, needs to wait (video processing), or fails.
//    Temporary errors retry with backoff; permanent ones fail at once with the network's reason.
// 3. finishPosts: a post whose deliveries are all done becomes 'published', or 'failed' if any failed.
import { many, one, pool, tx, logActivity } from './db.js';
import * as storage from './storage.js';
import { NETWORKS } from './networks/index.js';
import { NetworkError } from './networks/http.js';
import { credsFor, liveToken, markReconnect } from './connections.js';

const LEASE_SECONDS = 180;
const MAX_ATTEMPTS = 6;
const BACKOFF = [60, 300, 900, 1800, 3600]; // seconds between retries of temporary errors

async function queueDuePosts() {
  return tx(async (c) => {
    const { rows: posts } = await c.query(`
      SELECT p.id, p.brand_id, p.channel_ids, b.workspace_id FROM posts p JOIN brands b ON b.id = p.brand_id
      WHERE p.status = 'scheduled' AND p.scheduled_at <= now()
      ORDER BY p.scheduled_at LIMIT 50 FOR UPDATE OF p SKIP LOCKED`);
    for (const post of posts) {
      const { rows: chans } = await c.query(`
        SELECT ch.id, ch.platform, cc.status AS connection FROM channels ch
        LEFT JOIN channel_connections cc ON cc.channel_id = ch.id
        WHERE ch.id = ANY($1::int[]) AND ch.brand_id = $2`, [post.channel_ids, post.brand_id]);
      if (!chans.length) {
        await c.query(`UPDATE posts SET status = 'failed', review_note = 'No channels selected', updated_at = now() WHERE id = $1`, [post.id]);
        continue;
      }
      // A retry keeps channels that already published (no duplicates) and forgets channels no longer on the post.
      await c.query(`DELETE FROM post_deliveries WHERE post_id = $1 AND (status <> 'published' OR NOT (channel_id = ANY($2::int[])))`,
        [post.id, chans.map((ch) => ch.id)]);
      for (const ch of chans) {
        const live = ch.connection === 'connected' && NETWORKS[ch.platform];
        const note = live ? '' : ch.connection === 'reconnect' ? 'Not sent: the channel needs to be connected again'
          : NETWORKS[ch.platform] ? 'Not sent: channel not connected' : 'Not sent: this network cannot be connected yet';
        await c.query(`INSERT INTO post_deliveries (post_id, channel_id, status, error) VALUES ($1, $2, $3, $4)
          ON CONFLICT (post_id, channel_id) DO NOTHING`,
        [post.id, ch.id, live ? 'queued' : 'skipped', note]);
      }
      await c.query(`UPDATE posts SET status = 'publishing', updated_at = now() WHERE id = $1`, [post.id]);
    }
    return posts.length;
  });
}

/** Claim one due delivery: lock it, then push its next_at out so others skip it while we work. */
async function claim() {
  return tx(async (c) => {
    const { rows } = await c.query(`
      SELECT d.post_id, d.channel_id FROM post_deliveries d
      WHERE d.status IN ('queued','working') AND d.next_at <= now()
      ORDER BY d.next_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!rows[0]) return null;
    await c.query(`UPDATE post_deliveries SET status = 'working', next_at = now() + make_interval(secs => $3), updated_at = now()
      WHERE post_id = $1 AND channel_id = $2`, [rows[0].post_id, rows[0].channel_id, LEASE_SECONDS]);
    return rows[0];
  });
}

const save = (d, fields) => pool.query(`
  UPDATE post_deliveries SET status = $3, state = $4, external_id = $5, url = $6, error = $7, attempts = $8,
    next_at = now() + make_interval(secs => $9), updated_at = now()
  WHERE post_id = $1 AND channel_id = $2`,
[d.post_id, d.channel_id, fields.status, JSON.stringify(fields.state ?? {}), fields.external_id ?? '', fields.url ?? '',
  (fields.error ?? '').slice(0, 1000), fields.attempts ?? 0, fields.delay ?? 0]);

async function deliver(claimed, deadline) {
  const d = await one(`
    SELECT d.*, p.content, p.brand_id, ch.platform, b.workspace_id,
      cc.channel_id AS conn_channel, cc.account_id, cc.account_name, cc.extra, cc.token_enc, cc.status AS connection
    FROM post_deliveries d JOIN posts p ON p.id = d.post_id JOIN channels ch ON ch.id = d.channel_id
    JOIN brands b ON b.id = p.brand_id LEFT JOIN channel_connections cc ON cc.channel_id = d.channel_id
    WHERE d.post_id = $1 AND d.channel_id = $2`, [claimed.post_id, claimed.channel_id]);
  const network = NETWORKS[d.platform];
  if (!network || !d.conn_channel || d.connection !== 'connected') {
    return save(d, { status: 'skipped', error: 'Not sent: the channel was disconnected' });
  }
  const media = await many(`SELECT m.* FROM post_media pm JOIN media m ON m.id = pm.media_id
    WHERE pm.post_id = $1 AND m.status <> 'uploading' ORDER BY pm.position`, [d.post_id]);
  let state = d.state || {};
  try {
    const creds = await credsFor(d.workspace_id, d.platform);
    if (!creds) throw new NetworkError(`${network.label} is no longer set up on this site (no app details).`, { permanent: true });
    const token = await liveToken({ channel_id: d.channel_id, token_enc: d.token_enc }, network, creds);
    const ctx = {
      text: d.content, media, token, creds,
      account: { id: d.account_id, name: d.account_name, extra: d.extra || {} },
      mediaUrl: (m) => storage.publicUrl(m.storage_key, 3600),
      readBytes: (m, start, len) => storage.read(m.storage_key, start, len),
      timeLeft: () => deadline - Date.now(),
    };
    for (;;) {
      ctx.state = state;
      const r = await network.publish(ctx);
      if (r.status === 'published') {
        return save(d, { status: 'published', external_id: r.external_id, url: r.url || '', attempts: d.attempts });
      }
      state = r.state ?? state;
      if (r.checkpoint) await save(d, { status: 'working', state, attempts: d.attempts, delay: LEASE_SECONDS });
      // Keep going in this run only when there's no wait and time left; otherwise resume later.
      if (r.delay > 0 || ctx.timeLeft() < 15_000) {
        return save(d, { status: 'working', state, attempts: d.attempts, delay: r.delay || 0 });
      }
    }
  } catch (err) {
    const attempts = d.attempts + 1;
    const message = err instanceof NetworkError ? err.message : `Unexpected error: ${err.message}`;
    if (!(err instanceof NetworkError)) console.error(`[delivery] post ${d.post_id} → ${d.platform}`, err);
    if (err.reconnect) await markReconnect(d.channel_id, message);
    if (err.permanent || attempts >= MAX_ATTEMPTS) return save(d, { status: 'failed', error: message, attempts, state });
    return save(d, { status: 'working', error: message, attempts, state: err.resetState ? {} : state, delay: BACKOFF[attempts - 1] || 3600 });
  }
}

async function finishPosts() {
  const done = await many(`
    SELECT p.id, b.workspace_id,
      count(*) FILTER (WHERE d.status = 'failed') AS failed,
      count(*) FILTER (WHERE d.status = 'published') AS sent,
      string_agg(CASE WHEN d.status = 'failed' THEN ch.platform || ': ' || d.error END, ' · ') AS errors
    FROM posts p JOIN brands b ON b.id = p.brand_id JOIN post_deliveries d ON d.post_id = p.id JOIN channels ch ON ch.id = d.channel_id
    WHERE p.status = 'publishing'
    GROUP BY p.id, b.workspace_id
    HAVING bool_and(d.status IN ('published','failed','skipped'))`);
  for (const p of done) {
    // Conditional on 'publishing' so two runs finishing at once log it only once.
    if (p.failed > 0) {
      const r = await pool.query(`UPDATE posts SET status = 'failed', review_note = $2, published_at = CASE WHEN $3::int > 0 THEN now() END,
        updated_at = now() WHERE id = $1 AND status = 'publishing'`, [p.id, `Publishing failed on ${p.errors}`.slice(0, 1000), p.sent]);
      if (r.rowCount) await logActivity(p.workspace_id, null, 'post.failed', `Post #${p.id}: ${p.errors}`.slice(0, 500));
    } else {
      const r = await pool.query(`UPDATE posts SET status = 'published', published_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'publishing'`, [p.id]);
      if (r.rowCount) await logActivity(p.workspace_id, null, 'post.published', `Post #${p.id}`);
    }
  }
}

/** One publishing run. `budgetMs` bounds the time spent sending (serverless functions have limits). */
export async function runPublishing({ budgetMs = 40_000 } = {}) {
  const deadline = Date.now() + budgetMs;
  await queueDuePosts();
  let n = 0;
  while (Date.now() < deadline - 5_000) {
    const claimed = await claim();
    if (!claimed) break;
    await deliver(claimed, deadline);
    n += 1;
  }
  await finishPosts();
  return n;
}

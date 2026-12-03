// Connecting brand channels to real network accounts (OAuth), and the tokens used to publish.
// Flow: Setup → POST start (admin) → network consent screen → GET /oauth/callback/:network
// → pick the Page/account/board in the app → POST pick → channel_connections row.
import crypto from 'node:crypto';
import express from 'express';
import { one, pool, logActivity } from './db.js';
import { requireRole } from './auth.js';
import { encrypt, decrypt } from './integrations.js';
import { NETWORKS, NOT_AVAILABLE } from './networks/index.js';
import { NetworkError } from './networks/http.js';

const ah = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const fail = (status, message) => { throw Object.assign(new Error(message), { status, expose: true }); };
const STATE_MINUTES = 15;

/** The network's saved app details (client id/secret …) for a workspace, or null. */
export async function credsFor(workspaceId, network) {
  const row = await one("SELECT data_enc FROM integration_credentials WHERE workspace_id = $1 AND kind = 'social' AND key = $2", [workspaceId, network]);
  return row ? decrypt(row.data_enc) : null;
}

/** The callback URL to register with each network's developer app. */
export function callbackUrl(req, network) {
  const origin = process.env.APP_URL ? process.env.APP_URL.replace(/\/$/, '') : `${req.protocol}://${req.get('host')}`;
  return `${origin}/oauth/callback/${network}`;
}

async function channelFor(req, id) {
  return (await one(`SELECT c.*, b.name AS brand_name FROM channels c JOIN brands b ON b.id = c.brand_id
    WHERE c.id = $1 AND b.workspace_id = $2`, [Number(id) || 0, req.user.workspace_id])) || fail(404, 'Channel not found');
}

/** A usable access token for a connection, refreshed first when the network needs it. */
export async function liveToken(conn, network, creds) {
  let token = decrypt(conn.token_enc);
  if (network.refreshDue?.(token)) {
    token = await network.refresh(token, creds);
    await pool.query(`UPDATE channel_connections SET token_enc = $2, refreshed_at = now(), status = 'connected', last_error = ''
      WHERE channel_id = $1`, [conn.channel_id, encrypt(token)]);
  } else if (token.expires_at && token.expires_at < Date.now()) {
    throw new NetworkError(`The ${network.label} login has expired. Connect the channel again.`, { reconnect: true });
  }
  return token;
}

export async function markReconnect(channelId, message) {
  await pool.query("UPDATE channel_connections SET status = 'reconnect', last_error = $2 WHERE channel_id = $1", [channelId, message.slice(0, 500)]);
}

// ---------- in-app API (mounted at /api/integrations) ----------

export const connectionsApi = express.Router();

connectionsApi.post('/social/:network/oauth/start', requireRole('admin'), ah(async (req, res) => {
  const key = req.params.network;
  if (NOT_AVAILABLE[key]) fail(501, NOT_AVAILABLE[key]);
  const network = NETWORKS[key] || fail(404, 'Unknown network');
  const channel = await channelFor(req, req.body.channel_id);
  if (channel.platform !== key) fail(400, `That channel is on ${channel.platform}, not ${network.label}.`);
  const creds = await credsFor(req.user.workspace_id, key);
  if (!creds?.client_id || !creds?.client_secret) fail(400, `Save your ${network.label} app details first (Add details).`);

  await pool.query('DELETE FROM oauth_states WHERE expires_at < now()');
  const id = crypto.randomBytes(24).toString('base64url');
  const verifier = network.pkce ? crypto.randomBytes(48).toString('base64url') : null;
  const challenge = verifier ? crypto.createHash('sha256').update(verifier).digest('base64url') : null;
  const redirectUri = callbackUrl(req, key);
  await pool.query(`INSERT INTO oauth_states (id, workspace_id, user_id, channel_id, network, redirect_uri, verifier, expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(mins => $8))`,
  [id, req.user.workspace_id, req.user.id, channel.id, key, redirectUri, verifier, STATE_MINUTES]);
  res.json({ url: network.authorizeUrl({ clientId: creds.client_id, redirectUri, state: id, challenge, creds }) });
}));

async function pendingState(req) {
  const s = await one(`SELECT * FROM oauth_states WHERE id = $1 AND workspace_id = $2 AND user_id = $3 AND expires_at > now()
    AND accounts_enc IS NOT NULL`, [String(req.params.state), req.user.workspace_id, req.user.id]);
  return s || fail(404, 'This connection request has expired. Click Connect again.');
}

connectionsApi.get('/oauth/:state', requireRole('admin'), ah(async (req, res) => {
  const s = await pendingState(req);
  const channel = await channelFor(req, s.channel_id);
  const accounts = decrypt(s.accounts_enc).map(({ id, name, url }) => ({ id, name, url }));
  res.json({ network: s.network, label: NETWORKS[s.network].label, channel: { id: channel.id, handle: channel.handle, brand: channel.brand_name }, accounts });
}));

connectionsApi.post('/oauth/:state/pick', requireRole('admin'), ah(async (req, res) => {
  const s = await pendingState(req);
  const account = decrypt(s.accounts_enc).find((a) => a.id === String(req.body.account_id)) || fail(400, 'Choose one of the listed accounts');
  await pool.query(`
    INSERT INTO channel_connections (channel_id, workspace_id, network, account_id, account_name, account_url, extra, token_enc, connected_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (channel_id) DO UPDATE SET network = EXCLUDED.network, account_id = EXCLUDED.account_id,
      account_name = EXCLUDED.account_name, account_url = EXCLUDED.account_url, extra = EXCLUDED.extra, token_enc = EXCLUDED.token_enc,
      status = 'connected', last_error = '', connected_by = EXCLUDED.connected_by, connected_at = now(), refreshed_at = NULL`,
  [s.channel_id, s.workspace_id, s.network, account.id, account.name.slice(0, 200), account.url || '', JSON.stringify(account.extra || {}),
    encrypt(account.token), req.user.id]);
  await pool.query('DELETE FROM oauth_states WHERE id = $1', [s.id]);
  await logActivity(req.user.workspace_id, req.user.id, 'channel.connected', `${NETWORKS[s.network].label}: ${account.name}`);
  res.json({ ok: true, account: { id: account.id, name: account.name, url: account.url || '' } });
}));

connectionsApi.delete('/connections/:channelId', requireRole('admin'), ah(async (req, res) => {
  const channel = await channelFor(req, req.params.channelId);
  const r = await pool.query('DELETE FROM channel_connections WHERE channel_id = $1 RETURNING network, account_name', [channel.id]);
  if (r.rows[0]) await logActivity(req.user.workspace_id, req.user.id, 'channel.disconnected', `${r.rows[0].network}: ${r.rows[0].account_name}`);
  res.json({ ok: true });
}));

// ---------- public callback (mounted at /oauth/callback, needs the browser's session) ----------

export const oauthCallback = express.Router();

oauthCallback.get('/:network', ah(async (req, res) => {
  const back = (path) => res.redirect(302, `/#/setup/${path}`);
  const failTo = (msg) => back(`error-${encodeURIComponent(String(msg).slice(0, 300))}`);
  const s = await one('SELECT * FROM oauth_states WHERE id = $1 AND network = $2', [String(req.query.state || ''), req.params.network]);
  if (!s || new Date(s.expires_at) < new Date()) return failTo('This connection request has expired or is not valid. Click Connect again.');
  // The person who started the connection must be the one finishing it (CSRF protection).
  if (!req.user || req.user.id !== s.user_id) return failTo('Sign in to Nexora in this browser as the person who clicked Connect, then try again.');
  const network = NETWORKS[s.network];
  if (req.query.error) {
    await pool.query('DELETE FROM oauth_states WHERE id = $1', [s.id]);
    const denied = /denied|cancel/i.test(String(req.query.error) + String(req.query.error_reason || ''));
    return failTo(denied ? `${network.label} connection was cancelled.` : `${network.label} said: ${req.query.error_description || req.query.error}`);
  }
  try {
    const creds = await credsFor(s.workspace_id, s.network);
    if (!creds) throw new Error(`Your ${network.label} app details were removed. Add them again.`);
    const token = await network.exchange({ clientId: creds.client_id, clientSecret: creds.client_secret, code: String(req.query.code || ''), redirectUri: s.redirect_uri, verifier: s.verifier });
    const accounts = await network.accounts(token, creds);
    if (!accounts.length) throw new Error(`No ${network.label} accounts were found that this login can post to.`);
    await pool.query('UPDATE oauth_states SET accounts_enc = $2 WHERE id = $1', [s.id, encrypt(accounts)]);
    return back(`pick-${s.id}`);
  } catch (err) {
    await pool.query('DELETE FROM oauth_states WHERE id = $1', [s.id]);
    console.error(`[oauth] ${s.network}`, err.message);
    return failTo(err.message);
  }
}));

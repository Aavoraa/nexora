// Connecting brand channels to real network accounts (OAuth), and the tokens used to publish.
// Flow: Setup → POST start (editor+) → the network's own sign-in and consent screen
// → GET /oauth/callback/:network → pick the Page/account/board → POST pick → channel_connections row.
// People never give Nexora their social media password: they sign in on the network's site.
//
// The developer app used is Nexora's own (PLATFORM_APPS, set once by the operator in the
// server's environment), unless a workspace admin has saved its own app details (override).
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

/** Environment variables holding Nexora's own app for each network. Facebook and Instagram share one Meta app. */
export const PLATFORM_APPS = {
  facebook: ['META_APP_ID', 'META_APP_SECRET'],
  instagram: ['META_APP_ID', 'META_APP_SECRET'],
  threads: ['THREADS_APP_ID', 'THREADS_APP_SECRET'],
  linkedin: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'],
  youtube: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  x: ['X_CLIENT_ID', 'X_CLIENT_SECRET'],
  pinterest: ['PINTEREST_APP_ID', 'PINTEREST_APP_SECRET'],
};

/** Nexora's own app for a network, from the environment, or null if the operator hasn't set it. */
export function platformCreds(network) {
  // Instagram: an Instagram-login app (no Facebook Page needed) wins over the Meta app's Facebook login.
  if (network === 'instagram' && process.env.INSTAGRAM_APP_ID && process.env.INSTAGRAM_APP_SECRET) {
    return { client_id: process.env.INSTAGRAM_APP_ID, client_secret: process.env.INSTAGRAM_APP_SECRET, provider: 'Instagram login', source: 'platform' };
  }
  const [idVar, secretVar] = PLATFORM_APPS[network] || [];
  const id = idVar && process.env[idVar];
  const secret = secretVar && process.env[secretVar];
  if (!id || !secret) return null;
  // LinkedIn company pages need the Community Management API on Nexora's app.
  const provider = network === 'instagram' ? 'Facebook login'
    : network === 'linkedin' && /^(1|true|yes)$/i.test(process.env.LINKEDIN_COMPANY_PAGES || '') ? 'Company pages' : 'Personal profile';
  return { client_id: id, client_secret: secret, provider, source: 'platform' };
}

/** The app details to use: the workspace's own app if an admin saved one, else Nexora's. Null if neither. */
export async function credsFor(workspaceId, network) {
  const row = await one("SELECT data_enc FROM integration_credentials WHERE workspace_id = $1 AND kind = 'social' AND key = $2", [workspaceId, network]);
  if (row) return { ...decrypt(row.data_enc), source: 'workspace' };
  return platformCreds(network);
}

/** The callback URL to register with each network's developer app. */
export function callbackUrl(req, network) {
  const origin = process.env.APP_URL ? process.env.APP_URL.replace(/\/$/, '') : `${req.protocol}://${req.get('host')}`;
  return `${origin}/oauth/callback/${network}`;
}

async function brandFor(req, id) {
  return (await one('SELECT id, name FROM brands WHERE id = $1 AND workspace_id = $2', [Number(id) || 0, req.user.workspace_id])) || fail(404, 'Brand not found');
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

/**
 * Start connecting. Body: channel_id (connect or reconnect that channel) or brand_id (connect a new
 * account to the brand; the channel is created when the account is picked).
 */
connectionsApi.post('/social/:network/oauth/start', requireRole('editor'), ah(async (req, res) => {
  const key = req.params.network;
  if (NOT_AVAILABLE[key]) fail(501, NOT_AVAILABLE[key]);
  const network = NETWORKS[key] || fail(404, 'Unknown network');
  let channelId = null;
  let brandId;
  if (req.body.channel_id) {
    const channel = await channelFor(req, req.body.channel_id);
    if (channel.platform !== key) fail(400, `That channel is on ${channel.platform}, not ${network.label}.`);
    channelId = channel.id;
    brandId = channel.brand_id;
  } else {
    brandId = (await brandFor(req, req.body.brand_id)).id;
  }
  const creds = await credsFor(req.user.workspace_id, key);
  if (!creds?.client_id || !creds?.client_secret) {
    fail(400, `${network.label} isn't set up on this site yet. Ask the site operator to add Nexora's ${network.label} app${req.user.role === 'owner' || req.user.role === 'admin' ? ', or add your own app under Advanced' : ''}.`);
  }

  await pool.query('DELETE FROM oauth_states WHERE expires_at < now()');
  const id = crypto.randomBytes(24).toString('base64url');
  const verifier = network.pkce ? crypto.randomBytes(48).toString('base64url') : null;
  const challenge = verifier ? crypto.createHash('sha256').update(verifier).digest('base64url') : null;
  const redirectUri = callbackUrl(req, key);
  await pool.query(`INSERT INTO oauth_states (id, workspace_id, user_id, channel_id, brand_id, network, redirect_uri, verifier, expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + make_interval(mins => $9))`,
  [id, req.user.workspace_id, req.user.id, channelId, brandId, key, redirectUri, verifier, STATE_MINUTES]);
  res.json({ url: network.authorizeUrl({ clientId: creds.client_id, redirectUri, state: id, challenge, creds }) });
}));

async function pendingState(req) {
  const s = await one(`SELECT * FROM oauth_states WHERE id = $1 AND workspace_id = $2 AND user_id = $3 AND expires_at > now()
    AND accounts_enc IS NOT NULL`, [String(req.params.state), req.user.workspace_id, req.user.id]);
  return s || fail(404, 'This connection request has expired. Click Connect again.');
}

connectionsApi.get('/oauth/:state', requireRole('editor'), ah(async (req, res) => {
  const s = await pendingState(req);
  const brand = await brandFor(req, s.brand_id);
  const channel = s.channel_id ? await channelFor(req, s.channel_id) : null;
  const accounts = decrypt(s.accounts_enc).map(({ id, name, url }) => ({ id, name, url }));
  res.json({ network: s.network, label: NETWORKS[s.network].label, brand: brand.name,
    channel: channel ? { id: channel.id, handle: channel.handle } : null, accounts });
}));

/** The brand channel an account connects to: the one being reconnected, else an unconnected one, else a new one. */
async function channelForPick(s, account) {
  if (s.channel_id) return s.channel_id;
  const free = await one(`SELECT c.id FROM channels c LEFT JOIN channel_connections cc ON cc.channel_id = c.id
    WHERE c.brand_id = $1 AND c.platform = $2 AND cc.channel_id IS NULL ORDER BY c.id LIMIT 1`, [s.brand_id, s.network]);
  if (free) return free.id;
  const handle = account.name.replace(/^@/, '').replace(/\s*\(personal profile\)$/, '').slice(0, 100) || s.network;
  const ch = await one('INSERT INTO channels (brand_id, platform, handle) VALUES ($1, $2, $3) RETURNING id', [s.brand_id, s.network, handle]);
  await logActivity(s.workspace_id, s.user_id, 'channel.added', `${NETWORKS[s.network].label} @${handle}`);
  return ch.id;
}

connectionsApi.post('/oauth/:state/pick', requireRole('editor'), ah(async (req, res) => {
  const s = await pendingState(req);
  const account = decrypt(s.accounts_enc).find((a) => a.id === String(req.body.account_id)) || fail(400, 'Choose one of the listed accounts');
  const channelId = await channelForPick(s, account);
  await pool.query(`
    INSERT INTO channel_connections (channel_id, workspace_id, network, account_id, account_name, account_url, extra, token_enc, connected_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (channel_id) DO UPDATE SET network = EXCLUDED.network, account_id = EXCLUDED.account_id,
      account_name = EXCLUDED.account_name, account_url = EXCLUDED.account_url, extra = EXCLUDED.extra, token_enc = EXCLUDED.token_enc,
      status = 'connected', last_error = '', connected_by = EXCLUDED.connected_by, connected_at = now(), refreshed_at = NULL`,
  [channelId, s.workspace_id, s.network, account.id, account.name.slice(0, 200), account.url || '', JSON.stringify(account.extra || {}),
    encrypt(account.token), req.user.id]);
  await pool.query('DELETE FROM oauth_states WHERE id = $1', [s.id]);
  await logActivity(req.user.workspace_id, req.user.id, 'channel.connected', `${NETWORKS[s.network].label}: ${account.name}`);
  res.json({ ok: true, channel_id: channelId, account: { id: account.id, name: account.name, url: account.url || '' } });
}));

connectionsApi.delete('/connections/:channelId', requireRole('editor'), ah(async (req, res) => {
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
    if (!creds) throw new Error(`${network.label} is no longer set up on this site.`);
    const token = await network.exchange({ clientId: creds.client_id, clientSecret: creds.client_secret, code: String(req.query.code || ''), redirectUri: s.redirect_uri, verifier: s.verifier }, creds);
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

// Shared HTTP helpers for the network adapters (server/networks/*.js).

/**
 * A publishing or connection error. `permanent` errors are not retried (bad format, rejected
 * content); `reconnect` means the stored login no longer works and the channel must be
 * connected again.
 */
export class NetworkError extends Error {
  constructor(message, { status = 0, permanent = false, reconnect = false } = {}) {
    super(message);
    this.status = status;
    this.permanent = permanent || reconnect;
    this.reconnect = reconnect;
  }
}

/** Pull a human-readable message out of the many error shapes networks return. */
export function errorText(body, fallback) {
  if (!body || typeof body !== 'object') return typeof body === 'string' && body ? body.slice(0, 300) : fallback;
  const e = body.error;
  return (typeof e === 'object' && (e?.error_user_msg || e?.message))
    || body.error_description || body.error_message || body.detail || body.message
    || (typeof e === 'string' ? e : '') || body.title || body.errors?.[0]?.message || fallback;
}

/**
 * fetch + JSON with consistent errors. Options: method, headers, json (object body),
 * form (object → x-www-form-urlencoded), body (raw), token (Bearer), basic ([id, secret]),
 * raw (return the Response instead of parsed JSON), label (network name for messages).
 */
export async function call(url, opts = {}) {
  const headers = { Accept: 'application/json', ...opts.headers };
  let body = opts.body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  if (opts.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(Object.entries(opts.form).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])).toString();
  }
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.basic) headers.Authorization = `Basic ${Buffer.from(`${opts.basic[0]}:${opts.basic[1]}`).toString('base64')}`;
  const label = opts.label || 'The network';
  let res;
  try {
    res = await fetch(url, { method: opts.method || (body !== undefined ? 'POST' : 'GET'), headers, body, redirect: 'follow' });
  } catch (err) {
    throw new NetworkError(`${label} could not be reached (${err.cause?.code || err.message}). Will retry.`);
  }
  if (opts.raw) return res;
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw httpFailure(res.status, data, label);
  return data;
}

/** Turn an HTTP failure into a NetworkError with the right retry behaviour. */
export function httpFailure(status, data, label) {
  const msg = errorText(data, `request failed (HTTP ${status})`);
  if (status === 401) return new NetworkError(`${label} rejected the saved login: ${msg}. Connect the channel again.`, { status, reconnect: true });
  if (status === 429) return new NetworkError(`${label} rate limit reached: ${msg}. Will retry.`, { status });
  if (status >= 500) return new NetworkError(`${label} had a temporary problem (HTTP ${status}). Will retry.`, { status });
  return new NetworkError(`${label}: ${msg}`, { status, permanent: true });
}

/** Seconds → absolute ms timestamp, or null. */
export const expiresAt = (seconds) => (Number(seconds) > 0 ? Date.now() + Number(seconds) * 1000 : null);

/** First line of the post, trimmed to `max` characters (for titles). */
export function firstLine(text, max) {
  const line = String(text || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** Media of one kind, in post order. */
export const images = (media) => media.filter((m) => m.kind === 'image');
export const video = (media) => media.find((m) => m.kind === 'video') || null;

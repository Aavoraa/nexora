// X (Twitter): OAuth 2.0 with PKCE, media upload v2 (one-shot images, chunked video), POST /2/tweets.
// Posting needs a paid X API plan. Access tokens last 2 hours; refresh tokens rotate.
import { call, NetworkError, expiresAt, images, video, httpFailure, errorText } from './http.js';

const API = 'https://api.x.com/2';
const label = 'X';
const SEGMENT = 4 * 1024 * 1024;

/** POST multipart/form-data (media bytes) with the user token. */
async function multipart(url, token, fields) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw httpFailure(res.status, data, label);
  return data;
}

export const x = {
  key: 'x',
  label,
  pkce: true,
  authorizeUrl({ clientId, redirectUri, state, challenge }) {
    const q = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state,
      scope: 'tweet.read tweet.write users.read media.write offline.access', code_challenge: challenge, code_challenge_method: 'S256',
    });
    return `https://x.com/i/oauth2/authorize?${q}`;
  },
  async exchange({ clientId, clientSecret, code, redirectUri, verifier }) {
    const r = await call(`${API}/oauth2/token`, {
      basic: [clientId, clientSecret], form: { code, grant_type: 'authorization_code', redirect_uri: redirectUri, code_verifier: verifier }, label });
    return { access_token: r.access_token, expires_at: expiresAt(r.expires_in), refresh_token: r.refresh_token || null };
  },
  async accounts(token) {
    const me = await call(`${API}/users/me?user.fields=username`, { token: token.access_token, label });
    const u = me.data;
    return [{ id: u.id, name: `@${u.username}`, url: `https://x.com/${u.username}`, token, extra: { username: u.username } }];
  },
  refreshDue: (token) => token.expires_at && token.expires_at - Date.now() < 5 * 60_000,
  async refresh(token, creds) {
    if (!token.refresh_token) throw new NetworkError('The X login has expired. Connect the channel again.', { reconnect: true });
    try {
      const r = await call(`${API}/oauth2/token`, {
        basic: [creds.client_id, creds.client_secret], form: { grant_type: 'refresh_token', refresh_token: token.refresh_token }, label });
      // Store whatever refresh token comes back: X rotates them.
      return { ...token, access_token: r.access_token, expires_at: expiresAt(r.expires_in), refresh_token: r.refresh_token || token.refresh_token };
    } catch (err) {
      if (err.status === 400 || err.status === 401) throw new NetworkError(`X no longer accepts the saved login (${err.message}). Connect the channel again.`, { reconnect: true });
      throw err;
    }
  },
  async publish(ctx) {
    const t = ctx.token.access_token;
    const v = video(ctx.media);
    let s = ctx.state;
    if (!s.mediaIds) {
      if (v) {
        if (!s.videoId) {
          const init = await call(`${API}/media/upload/initialize`, { token: t, json: { media_type: v.mime === 'video/quicktime' ? 'video/mp4' : v.mime, total_bytes: v.bytes, media_category: 'tweet_video' }, label });
          s = { videoId: init.data.id, sent: 0, segment: 0, checks: 0 };
        }
        while (s.sent < v.bytes) {
          if (ctx.timeLeft() < 15_000) return { status: 'continue', state: s, delay: 0 };
          const len = Math.min(SEGMENT, v.bytes - s.sent);
          const bytes = await ctx.readBytes(v, s.sent, len);
          await multipart(`${API}/media/upload/${s.videoId}/append`, t, { segment_index: String(s.segment), media: new Blob([bytes]) });
          s = { ...s, sent: s.sent + len, segment: s.segment + 1 };
        }
        if (!s.finalized) {
          const fin = await call(`${API}/media/upload/${s.videoId}/finalize`, { token: t, method: 'POST', label });
          const pi = fin?.data?.processing_info;
          if (pi && pi.state !== 'succeeded') return { status: 'continue', state: { ...s, finalized: true }, delay: pi.check_after_secs || 5 };
          s = { ...s, finalized: true, ready: true };
        }
        if (!s.ready) {
          const st = await call(`${API}/media/upload?${new URLSearchParams({ command: 'STATUS', media_id: s.videoId })}`, { token: t, label });
          const pi = st?.data?.processing_info;
          if (pi?.state === 'failed') throw new NetworkError(`X could not process the video: ${errorText(pi.error, 'processing failed')}.`, { permanent: true });
          if (pi && pi.state !== 'succeeded') {
            if (s.checks >= 60) throw new NetworkError('X is still processing the video after 20 minutes.', { permanent: true });
            return { status: 'continue', state: { ...s, checks: s.checks + 1 }, delay: pi.check_after_secs || 10 };
          }
        }
        s = { mediaIds: [s.videoId] };
      } else {
        const ids = [];
        for (const img of images(ctx.media).slice(0, 4)) {
          const bytes = await ctx.readBytes(img, 0, img.bytes);
          const r = await multipart(`${API}/media/upload`, t, { media: new Blob([bytes], { type: img.mime }), media_category: 'tweet_image' });
          ids.push(r.data.id);
        }
        s = { mediaIds: ids };
      }
    }
    const body = { text: ctx.text };
    if (s.mediaIds.length) body.media = { media_ids: s.mediaIds };
    const r = await call(`${API}/tweets`, { token: t, json: body, label });
    const user = ctx.account.extra?.username;
    return { status: 'published', external_id: r.data.id, url: user ? `https://x.com/${user}/status/${r.data.id}` : `https://x.com/i/web/status/${r.data.id}` };
  },
};

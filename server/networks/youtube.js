// YouTube: videos.insert with the resumable upload protocol, in chunks that can span runs.
import { call, NetworkError, expiresAt, video, firstLine, httpFailure } from './http.js';

const label = 'YouTube';
const CHUNK = 64 * 256 * 1024; // 16 MiB: must be a multiple of 256 KiB.
const clean = (s) => String(s || '').replace(/[<>]/g, '');

export const youtube = {
  key: 'youtube',
  label,
  authorizeUrl({ clientId, redirectUri, state }) {
    const q = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state, access_type: 'offline', prompt: 'consent',
      include_granted_scopes: 'true',
      scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
  },
  async exchange({ clientId, clientSecret, code, redirectUri }) {
    const r = await call('https://oauth2.googleapis.com/token', {
      form: { code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }, label });
    return { access_token: r.access_token, expires_at: expiresAt(r.expires_in), refresh_token: r.refresh_token || null };
  },
  async accounts(token) {
    const r = await call('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { token: token.access_token, label });
    if (!r.items?.length) throw new NetworkError('This Google account has no YouTube channel. Create one first.', { permanent: true });
    return r.items.map((c) => ({ id: c.id, name: c.snippet?.title || 'YouTube channel', url: `https://www.youtube.com/channel/${c.id}`, token }));
  },
  refreshDue: (token) => token.expires_at && token.expires_at - Date.now() < 5 * 60_000,
  async refresh(token, creds) {
    if (!token.refresh_token) throw new NetworkError('The YouTube login has expired. Connect the channel again.', { reconnect: true });
    try {
      const r = await call('https://oauth2.googleapis.com/token', {
        form: { client_id: creds.client_id, client_secret: creds.client_secret, refresh_token: token.refresh_token, grant_type: 'refresh_token' }, label });
      return { ...token, access_token: r.access_token, expires_at: expiresAt(r.expires_in) };
    } catch (err) {
      if (/invalid_grant/i.test(err.message)) throw new NetworkError('Google no longer accepts the saved YouTube login. Connect the channel again.', { reconnect: true });
      throw err;
    }
  },
  async publish(ctx) {
    const v = video(ctx.media);
    if (!v) throw new NetworkError('YouTube needs a video.', { permanent: true });
    let s = ctx.state;
    const auth = { Authorization: `Bearer ${ctx.token.access_token}` };
    if (!s.session) {
      const title = clean(firstLine(ctx.text, 100)) || clean(v.filename).slice(0, 100) || 'New video';
      const res = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(v.bytes), 'X-Upload-Content-Type': v.mime },
        body: JSON.stringify({
          snippet: { title, description: clean(ctx.text).slice(0, 5000), categoryId: '22' },
          status: { privacyStatus: 'public', selfDeclaredMadeForKids: false },
        }),
      });
      if (!res.ok) throw httpFailure(res.status, await res.text(), label);
      s = { session: res.headers.get('location'), offset: 0 };
    }
    while (s.offset < v.bytes) {
      if (ctx.timeLeft() < 20_000) return { status: 'continue', state: s, delay: 0 };
      const end = Math.min(s.offset + CHUNK, v.bytes) - 1;
      const bytes = await ctx.readBytes(v, s.offset, end - s.offset + 1);
      const res = await fetch(s.session, {
        method: 'PUT', headers: { ...auth, 'Content-Type': v.mime, 'Content-Range': `bytes ${s.offset}-${end}/${v.bytes}` }, body: bytes });
      if (res.status === 308) {
        const range = res.headers.get('range'); // e.g. "bytes=0-16777215": resume after the last byte received
        s = { ...s, offset: range ? Number(range.split('-')[1]) + 1 : 0 };
        continue;
      }
      if (res.status === 404) throw Object.assign(new NetworkError('The YouTube upload session expired. Will start again.'), { resetState: true });
      if (!res.ok) throw httpFailure(res.status, await res.text(), label);
      const out = await res.json();
      return { status: 'published', external_id: out.id, url: `https://www.youtube.com/watch?v=${out.id}` };
    }
    // All bytes sent but no final response seen: ask the session where it stands.
    const res = await fetch(s.session, { method: 'PUT', headers: { ...auth, 'Content-Range': `bytes */${v.bytes}` } });
    if (res.ok) {
      const out = await res.json();
      return { status: 'published', external_id: out.id, url: `https://www.youtube.com/watch?v=${out.id}` };
    }
    if (res.status === 308) {
      const range = res.headers.get('range');
      return { status: 'continue', state: { ...s, offset: range ? Number(range.split('-')[1]) + 1 : 0 }, delay: 0 };
    }
    throw httpFailure(res.status, await res.text(), label);
  },
};

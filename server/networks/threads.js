// Threads (graph.threads.com). Long-lived tokens last 60 days and are refreshed before they expire.
import { call, NetworkError, expiresAt, images, video } from './http.js';

const GRAPH = 'https://graph.threads.com/v1.0';
const label = 'Threads';
const done = (external_id, url) => ({ status: 'published', external_id: String(external_id), url });

export const threads = {
  key: 'threads',
  label,
  authorizeUrl({ clientId, redirectUri, state }) {
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state, response_type: 'code', scope: 'threads_basic,threads_content_publish' });
    return `https://threads.com/oauth/authorize?${q}`;
  },
  async exchange({ clientId, clientSecret, code, redirectUri }) {
    const short = await call('https://graph.threads.com/oauth/access_token', {
      form: { client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', redirect_uri: redirectUri, code: String(code).replace(/#_$/, '') }, label });
    const long = await call(`https://graph.threads.com/access_token?${new URLSearchParams({ grant_type: 'th_exchange_token', client_secret: clientSecret, access_token: short.access_token })}`, { label });
    return { access_token: long.access_token, expires_at: expiresAt(long.expires_in), user_id: String(short.user_id) };
  },
  async accounts(token) {
    let name = 'Threads account';
    let url = '';
    try {
      const me = await call(`${GRAPH}/me?${new URLSearchParams({ fields: 'id,username', access_token: token.access_token })}`, { label });
      if (me.username) { name = `@${me.username}`; url = `https://www.threads.com/@${me.username}`; }
    } catch { /* the id from the token exchange is enough to post */ }
    return [{ id: token.user_id, name, url, token }];
  },
  /** Refresh when less than a week is left (allowed once the token is a day old). */
  refreshDue: (token) => token.expires_at && token.expires_at - Date.now() < 7 * 86400_000,
  async refresh(token) {
    const r = await call(`https://graph.threads.com/refresh_access_token?${new URLSearchParams({ grant_type: 'th_refresh_token', access_token: token.access_token })}`, { label });
    return { ...token, access_token: r.access_token, expires_at: expiresAt(r.expires_in) };
  },
  async publish(ctx) {
    const uid = ctx.account.id;
    const t = ctx.token.access_token;
    const s = ctx.state;
    if (!s.container) {
      const v = video(ctx.media);
      const imgs = images(ctx.media);
      let form;
      if (v) form = { media_type: 'VIDEO', video_url: await ctx.mediaUrl(v), text: ctx.text };
      else if (imgs.length === 1) form = { media_type: 'IMAGE', image_url: await ctx.mediaUrl(imgs[0]), text: ctx.text };
      else if (imgs.length > 1) {
        const children = [];
        for (const img of imgs.slice(0, 20)) {
          const c = await call(`${GRAPH}/${uid}/threads`, { form: { access_token: t, media_type: 'IMAGE', image_url: await ctx.mediaUrl(img), is_carousel_item: 'true' }, label });
          children.push(c.id);
        }
        form = { media_type: 'CAROUSEL', children: children.join(','), text: ctx.text };
      } else form = { media_type: 'TEXT', text: ctx.text };
      const c = await call(`${GRAPH}/${uid}/threads`, { form: { access_token: t, ...form }, label });
      // Threads asks for about 30 seconds before publishing a media container.
      return { status: 'continue', state: { container: c.id, checks: 0 }, delay: form.media_type === 'TEXT' ? 0 : 30 };
    }
    let st = null;
    try {
      st = await call(`${GRAPH}/${s.container}?${new URLSearchParams({ fields: 'status,error_message', access_token: t })}`, { label });
    } catch { /* status check is advisory; try publishing */ }
    if (st?.status === 'IN_PROGRESS') {
      if (s.checks >= 30) throw new NetworkError('Threads is still processing the media after 15 minutes.', { permanent: true });
      return { status: 'continue', state: { ...s, checks: s.checks + 1 }, delay: 30 };
    }
    if (st?.status === 'ERROR' || st?.status === 'EXPIRED') {
      throw new NetworkError(`Threads could not process the media${st.error_message ? `: ${st.error_message}` : ''}.`, { permanent: true });
    }
    const p = await call(`${GRAPH}/${uid}/threads_publish`, { form: { access_token: t, creation_id: s.container }, label });
    let url = '';
    try {
      url = (await call(`${GRAPH}/${p.id}?${new URLSearchParams({ fields: 'permalink', access_token: t })}`, { label })).permalink || '';
    } catch { /* published; link optional */ }
    return done(p.id, url);
  },
};

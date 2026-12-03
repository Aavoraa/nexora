// Pinterest API v5. A channel connects to one board; posts become image Pins on it.
// Video Pins need a separate media-upload flow and are not built yet.
import { call, NetworkError, expiresAt, images, video, firstLine } from './http.js';

const API = 'https://api.pinterest.com/v5';
const label = 'Pinterest';

export const pinterest = {
  key: 'pinterest',
  label,
  authorizeUrl({ clientId, redirectUri, state }) {
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state, scope: 'boards:read,pins:write,user_accounts:read' });
    return `https://www.pinterest.com/oauth/?${q}`;
  },
  async exchange({ clientId, clientSecret, code, redirectUri }) {
    const r = await call(`${API}/oauth/token`, { basic: [clientId, clientSecret], form: { grant_type: 'authorization_code', code, redirect_uri: redirectUri }, label });
    return { access_token: r.access_token, expires_at: expiresAt(r.expires_in), refresh_token: r.refresh_token || null };
  },
  /** One choice per board. */
  async accounts(token) {
    const me = await call(`${API}/user_account`, { token: token.access_token, label });
    const boards = [];
    let bookmark = null;
    for (let i = 0; i < 10; i++) {
      const q = new URLSearchParams({ page_size: '100', ...(bookmark ? { bookmark } : {}) });
      const r = await call(`${API}/boards?${q}`, { token: token.access_token, label });
      boards.push(...(r.items || []));
      bookmark = r.bookmark;
      if (!bookmark) break;
    }
    if (!boards.length) throw new NetworkError('This Pinterest account has no boards. Create a board first.', { permanent: true });
    return boards.map((b) => ({ id: b.id, name: `${me.username ? `${me.username} / ` : ''}${b.name}`, url: me.username ? `https://www.pinterest.com/${me.username}/` : '', token }));
  },
  refreshDue: (token) => token.expires_at && token.expires_at - Date.now() < 3 * 86400_000,
  async refresh(token, creds) {
    if (!token.refresh_token) throw new NetworkError('The Pinterest login has expired. Connect the channel again.', { reconnect: true });
    const r = await call(`${API}/oauth/token`, {
      basic: [creds.client_id, creds.client_secret], form: { grant_type: 'refresh_token', refresh_token: token.refresh_token }, label });
    return { ...token, access_token: r.access_token, expires_at: expiresAt(r.expires_in), refresh_token: r.refresh_token || token.refresh_token };
  },
  async publish(ctx) {
    if (video(ctx.media)) throw new NetworkError('Video Pins are not supported yet. Use photos for Pinterest.', { permanent: true });
    const imgs = images(ctx.media);
    if (!imgs.length) throw new NetworkError('Pinterest needs at least one photo.', { permanent: true });
    const urls = [];
    for (const img of imgs.slice(0, 5)) urls.push(await ctx.mediaUrl(img));
    const body = {
      board_id: ctx.account.id,
      title: firstLine(ctx.text, 100),
      description: ctx.text.slice(0, 500),
      media_source: urls.length === 1 ? { source_type: 'image_url', url: urls[0] } : { source_type: 'multiple_image_urls', items: urls.map((url) => ({ url })) },
    };
    const link = ctx.text.match(/https?:\/\/\S+/)?.[0];
    if (link) body.link = link;
    const r = await call(`${API}/pins`, { token: ctx.token.access_token, json: body, label });
    return { status: 'published', external_id: r.id, url: `https://www.pinterest.com/pin/${r.id}/` };
  },
};

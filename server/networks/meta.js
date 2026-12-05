// Facebook Pages and Instagram professional accounts.
// - Facebook (and Instagram the "Facebook login" way) use Facebook Login on graph.facebook.com;
//   Instagram then posts with the token of the Facebook Page it is linked to.
// - Instagram the "Instagram login" way (Business Login for Instagram) needs no Facebook Page:
//   the person signs in with Instagram and Nexora posts on graph.instagram.com with their
//   60-day Instagram token, refreshed before it expires. Each connection's token records
//   which way it was made (method: 'instagram'), so it keeps using the right host.
import { call, NetworkError, expiresAt, images, video } from './http.js';

const V = 'v27.0';
const GRAPH = `https://graph.facebook.com/${V}`;
const GRAPH_FB = GRAPH;
const GRAPH_VIDEO = `https://graph-video.facebook.com/${V}`;
const IG_GRAPH = `https://graph.instagram.com/${V}`;

/** Instagram app details say which sign-in to use: Instagram login needs no Facebook Page. */
export const usesInstagramLogin = (creds) => creds?.provider === 'Instagram login';
/** Instagram Login responses are sometimes wrapped as {data: [ … ]}. */
const unwrap = (r) => (Array.isArray(r?.data) ? r.data[0] || {} : r || {});

const SCOPES = {
  facebook: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'publish_video'],
  instagram: ['pages_show_list', 'pages_read_engagement', 'instagram_basic', 'instagram_content_publish'],
};

function authorizeUrl(key, { clientId, redirectUri, state }) {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state, response_type: 'code', scope: SCOPES[key].join(',') });
  return `https://www.facebook.com/${V}/dialog/oauth?${q}`;
}

/** Code → short-lived user token → long-lived (about 60 days) user token. */
async function exchange({ clientId, clientSecret, code, redirectUri }) {
  const short = await call(`${GRAPH}/oauth/access_token?${new URLSearchParams({ client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code })}`, { label: 'Facebook' });
  const long = await call(`${GRAPH}/oauth/access_token?${new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: clientId, client_secret: clientSecret, fb_exchange_token: short.access_token })}`, { label: 'Facebook' });
  return { access_token: long.access_token, expires_at: expiresAt(long.expires_in) };
}

async function pages(userToken, fields) {
  const out = [];
  let url = `${GRAPH}/me/accounts?${new URLSearchParams({ fields, limit: '100', access_token: userToken })}`;
  for (let i = 0; url && i < 10; i++) {
    const r = await call(url, { label: 'Facebook' });
    out.push(...(r.data || []));
    url = r.paging?.next || null;
  }
  return out;
}

const done = (external_id, url) => ({ status: 'published', external_id: String(external_id), url });

export const facebook = {
  key: 'facebook',
  label: 'Facebook',
  authorizeUrl: (o) => authorizeUrl('facebook', o),
  exchange,
  /** Each Page the person manages, with its own Page token (which does not expire). */
  async accounts(token) {
    const list = await pages(token.access_token, 'id,name,access_token,tasks');
    return list.filter((p) => !p.tasks || p.tasks.includes('CREATE_CONTENT'))
      .map((p) => ({ id: p.id, name: p.name, url: `https://www.facebook.com/${p.id}`, token: { access_token: p.access_token } }));
  },
  async publish(ctx) {
    const page = ctx.account.id;
    const t = ctx.token.access_token;
    const v = video(ctx.media);
    const imgs = images(ctx.media);
    if (v) {
      const r = await call(`${GRAPH_VIDEO}/${page}/videos`, { form: { access_token: t, file_url: await ctx.mediaUrl(v), description: ctx.text }, label: 'Facebook' });
      return done(r.id, `https://www.facebook.com/${page}/videos/${r.id}`);
    }
    if (imgs.length === 1) {
      const r = await call(`${GRAPH}/${page}/photos`, { form: { access_token: t, url: await ctx.mediaUrl(imgs[0]), message: ctx.text }, label: 'Facebook' });
      const id = r.post_id || r.id;
      return done(id, `https://www.facebook.com/${id}`);
    }
    const form = { access_token: t, message: ctx.text };
    for (const [i, img] of imgs.entries()) {
      // Several photos: upload each unpublished, then attach them all to one feed post.
      const p = await call(`${GRAPH}/${page}/photos`, { form: { access_token: t, url: await ctx.mediaUrl(img), published: 'false' }, label: 'Facebook' });
      form[`attached_media[${i}]`] = JSON.stringify({ media_fbid: p.id });
    }
    const r = await call(`${GRAPH}/${page}/feed`, { form, label: 'Facebook' });
    return done(r.id, `https://www.facebook.com/${r.id}`);
  },
};

export const instagram = {
  key: 'instagram',
  label: 'Instagram',
  authorizeUrl(o) {
    if (!usesInstagramLogin(o.creds)) return authorizeUrl('instagram', o);
    const q = new URLSearchParams({ client_id: o.clientId, redirect_uri: o.redirectUri, response_type: 'code', state: o.state,
      scope: 'instagram_business_basic,instagram_business_content_publish' });
    return `https://www.instagram.com/oauth/authorize?${q}`;
  },
  /** Facebook Login: long-lived user token. Instagram Login: short-lived → 60-day Instagram token. */
  async exchange(o, creds) {
    if (!usesInstagramLogin(creds)) return exchange(o);
    const short = unwrap(await call('https://api.instagram.com/oauth/access_token', {
      form: { client_id: o.clientId, client_secret: o.clientSecret, grant_type: 'authorization_code', redirect_uri: o.redirectUri,
        code: String(o.code).replace(/#_$/, '') }, label: 'Instagram' }));
    const long = await call(`https://graph.instagram.com/access_token?${new URLSearchParams({ grant_type: 'ig_exchange_token', client_secret: o.clientSecret, access_token: short.access_token })}`, { label: 'Instagram' });
    return { method: 'instagram', access_token: long.access_token, expires_at: expiresAt(long.expires_in), user_id: String(short.user_id || '') };
  },
  /** Refresh Instagram-login tokens when less than a week is left (Page tokens don't expire). */
  refreshDue: (token) => token.method === 'instagram' && token.expires_at && token.expires_at - Date.now() < 7 * 86400_000,
  async refresh(token) {
    const r = await call(`https://graph.instagram.com/refresh_access_token?${new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: token.access_token })}`, { label: 'Instagram' });
    return { ...token, access_token: r.access_token, expires_at: expiresAt(r.expires_in) };
  },
  /** Instagram login: the signed-in account itself. Facebook login: accounts linked to the person's Pages. */
  async accounts(token) {
    if (token.method === 'instagram') {
      const me = unwrap(await call(`${IG_GRAPH}/me?${new URLSearchParams({ fields: 'user_id,username,account_type', access_token: token.access_token })}`, { label: 'Instagram' }));
      const id = String(me.user_id || token.user_id || me.id || '');
      if (!id) throw new NetworkError('Instagram did not say which account signed in. Try connecting again.', { permanent: true });
      return [{ id, name: me.username ? `@${me.username}` : 'Instagram account', url: me.username ? `https://www.instagram.com/${me.username}/` : '', token }];
    }
    const list = await pages(token.access_token, 'id,name,access_token,instagram_business_account{id,username}');
    return list.filter((p) => p.instagram_business_account?.id).map((p) => {
      const ig = p.instagram_business_account;
      return { id: ig.id, name: ig.username ? `@${ig.username}` : p.name, url: ig.username ? `https://www.instagram.com/${ig.username}/` : '',
        token: { access_token: p.access_token }, extra: { page_id: p.id } };
    });
  },
  /** Container → wait until FINISHED → media_publish → permalink. Resumes across runs. */
  async publish(ctx) {
    const GRAPH = ctx.token.method === 'instagram' ? IG_GRAPH : GRAPH_FB;
    const ig = ctx.account.id;
    const t = ctx.token.access_token;
    const s = ctx.state;
    const label = 'Instagram';
    if (!s.container) {
      const v = video(ctx.media);
      const imgs = images(ctx.media);
      if (!v && !imgs.length) throw new NetworkError('Instagram needs a photo or a video.', { permanent: true });
      const notJpeg = imgs.find((m) => m.mime !== 'image/jpeg');
      if (notJpeg) throw new NetworkError(`Instagram only accepts JPEG photos; "${notJpeg.filename || 'one photo'}" is ${notJpeg.mime.split('/')[1].toUpperCase()}.`, { permanent: true });
      let form;
      if (v) form = { media_type: 'REELS', video_url: await ctx.mediaUrl(v), caption: ctx.text };
      else if (imgs.length === 1) form = { image_url: await ctx.mediaUrl(imgs[0]), caption: ctx.text };
      else {
        const children = [];
        for (const img of imgs.slice(0, 10)) {
          const c = await call(`${GRAPH}/${ig}/media`, { form: { access_token: t, image_url: await ctx.mediaUrl(img), is_carousel_item: 'true' }, label });
          children.push(c.id);
        }
        form = { media_type: 'CAROUSEL', children: children.join(','), caption: ctx.text };
      }
      const c = await call(`${GRAPH}/${ig}/media`, { form: { access_token: t, ...form }, label });
      return { status: 'continue', state: { container: c.id, checks: 0 }, delay: v ? 30 : 5 };
    }
    const st = await call(`${GRAPH}/${s.container}?${new URLSearchParams({ fields: 'status_code,status', access_token: t })}`, { label });
    if (st.status_code === 'IN_PROGRESS') {
      if (s.checks >= 40) throw new NetworkError('Instagram is still processing the video after 20 minutes.', { permanent: true });
      return { status: 'continue', state: { ...s, checks: s.checks + 1 }, delay: 30 };
    }
    if (st.status_code === 'ERROR' || st.status_code === 'EXPIRED') {
      throw new NetworkError(`Instagram could not process the media (${st.status || st.status_code}).`, { permanent: true });
    }
    const p = await call(`${GRAPH}/${ig}/media_publish`, { form: { access_token: t, creation_id: s.container }, label });
    let url = '';
    try {
      url = (await call(`${GRAPH}/${p.id}?${new URLSearchParams({ fields: 'permalink', access_token: t })}`, { label })).permalink || '';
    } catch { /* the post is live; the link is a nice-to-have */ }
    return done(p.id, url);
  },
};

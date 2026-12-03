// LinkedIn: posts as the member (personal profile) or as company pages they administer.
// Posts API with images and videos uploaded through the Images and Videos APIs.
import { call, NetworkError, expiresAt, images, video, httpFailure } from './http.js';

const API = 'https://api.linkedin.com';
const VERSION = '202611';
const label = 'LinkedIn';
const rest = (token) => ({ token, label, headers: { 'Linkedin-Version': VERSION, 'X-Restli-Protocol-Version': '2.0.0' } });

/** Little-text format: escape reserved characters, but keep #hashtags working. */
export function escapeCommentary(text) {
  return String(text || '').replace(/[|{}@[\]()<>\\*_~]/g, (c) => `\\${c}`).replace(/#(?![\p{L}\p{N}_])/gu, '\\#');
}

const companyMode = (creds) => creds.provider === 'Company pages';

async function uploadImage(ctx, owner, img) {
  const init = await call(`${API}/rest/images?action=initializeUpload`, { ...rest(ctx.token.access_token), json: { initializeUploadRequest: { owner } } });
  const bytes = await ctx.readBytes(img, 0, img.bytes);
  const put = await fetch(init.value.uploadUrl, { method: 'PUT', headers: { Authorization: `Bearer ${ctx.token.access_token}` }, body: bytes });
  if (!put.ok) throw httpFailure(put.status, await put.text(), label);
  return init.value.image;
}

async function createPost(ctx, content) {
  const res = await call(`${API}/rest/posts`, {
    ...rest(ctx.token.access_token), raw: true,
    json: {
      author: ctx.account.id, commentary: escapeCommentary(ctx.text), visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false, ...(content ? { content } : {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* keep text */ }
    // Media still settling on LinkedIn's side: retry later rather than fail.
    if (res.status === 400 && /WAITING_UPLOAD|PROCESSING(?!_FAILED)/.test(text)) throw new NetworkError('LinkedIn is still processing the media. Will retry.');
    throw httpFailure(res.status, data, label);
  }
  const urn = res.headers.get('x-restli-id') || '';
  return { status: 'published', external_id: urn, url: urn ? `https://www.linkedin.com/feed/update/${urn}/` : '' };
}

export const linkedin = {
  key: 'linkedin',
  label,
  authorizeUrl({ clientId, redirectUri, state, creds }) {
    const scopes = ['openid', 'profile', 'w_member_social'];
    if (companyMode(creds)) scopes.push('w_organization_social', 'r_organization_social', 'rw_organization_admin');
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state, scope: scopes.join(' ') });
    return `https://www.linkedin.com/oauth/v2/authorization?${q}`;
  },
  async exchange({ clientId, clientSecret, code, redirectUri }) {
    const r = await call('https://www.linkedin.com/oauth/v2/accessToken', {
      form: { grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri }, label });
    return { access_token: r.access_token, expires_at: expiresAt(r.expires_in), refresh_token: r.refresh_token || null,
      refresh_expires_at: expiresAt(r.refresh_token_expires_in) };
  },
  async accounts(token, creds) {
    const me = await call(`${API}/v2/userinfo`, { token: token.access_token, label });
    const out = [{ id: `urn:li:person:${me.sub}`, name: `${me.name || 'Your profile'} (personal profile)`, url: '', token }];
    if (!companyMode(creds)) return out;
    const ids = new Set();
    let url = `${API}/rest/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=100`;
    for (let i = 0; url && i < 5; i++) {
      const r = await call(url, rest(token.access_token));
      for (const el of r.elements || []) {
        const urn = el.organization || el.organizationTarget;
        if (urn) ids.add(String(urn).split(':').pop());
      }
      const next = r.paging?.links?.find((l) => l.rel === 'next')?.href;
      url = next ? `${API}${next}` : null;
    }
    if (ids.size) {
      const r = await call(`${API}/rest/organizations?ids=List(${[...ids].join(',')})`, rest(token.access_token));
      for (const id of ids) {
        const org = r.results?.[id];
        out.push({ id: `urn:li:organization:${id}`, name: org?.localizedName || org?.name?.localized?.en_US || `Company page ${id}`,
          url: `https://www.linkedin.com/company/${org?.vanityName || id}/`, token });
      }
    }
    return out;
  },
  refreshDue: (token) => token.expires_at && token.expires_at - Date.now() < 5 * 60_000,
  /** Only approved Marketing Developer Platform partners get refresh tokens; others reconnect every 60 days. */
  async refresh(token, creds) {
    if (!token.refresh_token) throw new NetworkError('The LinkedIn login has expired (LinkedIn logins last 60 days). Connect the channel again.', { reconnect: true });
    const r = await call('https://www.linkedin.com/oauth/v2/accessToken', {
      form: { grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: creds.client_id, client_secret: creds.client_secret }, label });
    return { ...token, access_token: r.access_token, expires_at: expiresAt(r.expires_in), refresh_token: r.refresh_token || token.refresh_token };
  },
  async publish(ctx) {
    const v = video(ctx.media);
    const imgs = images(ctx.media);
    const owner = ctx.account.id;
    if (!v) {
      if (!imgs.length) return createPost(ctx, null);
      const urns = [];
      for (const img of imgs.slice(0, 20)) urns.push(await uploadImage(ctx, owner, img));
      return createPost(ctx, urns.length === 1 ? { media: { id: urns[0] } } : { multiImage: { images: urns.map((id) => ({ id })) } });
    }
    // Video: initialize → upload each part (resumable across runs) → finalize → wait until AVAILABLE → post.
    let s = ctx.state;
    if (!s.video) {
      const init = await call(`${API}/rest/videos?action=initializeUpload`, {
        ...rest(ctx.token.access_token), json: { initializeUploadRequest: { owner, fileSizeBytes: v.bytes, uploadCaptions: false, uploadThumbnail: false } } });
      s = { video: init.value.video, uploadToken: init.value.uploadToken || '', parts: init.value.uploadInstructions, etags: [], checks: 0 };
    }
    while (s.etags.length < s.parts.length) {
      if (ctx.timeLeft() < 15_000) return { status: 'continue', state: s, delay: 0 };
      const part = s.parts[s.etags.length];
      const bytes = await ctx.readBytes(v, part.firstByte, part.lastByte - part.firstByte + 1);
      const put = await fetch(part.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes });
      if (!put.ok) throw httpFailure(put.status, await put.text(), label);
      s = { ...s, etags: [...s.etags, put.headers.get('etag')] };
    }
    if (!s.finalized) {
      await call(`${API}/rest/videos?action=finalizeUpload`, {
        ...rest(ctx.token.access_token), json: { finalizeUploadRequest: { video: s.video, uploadToken: s.uploadToken, uploadedPartIds: s.etags } } });
      return { status: 'continue', state: { ...s, finalized: true }, delay: 20 };
    }
    try {
      const st = await call(`${API}/rest/videos/${encodeURIComponent(s.video)}`, rest(ctx.token.access_token));
      if (st.status === 'PROCESSING_FAILED') throw new NetworkError(`LinkedIn could not process the video (${st.processingFailureReason || 'processing failed'}).`, { permanent: true });
      if (st.status !== 'AVAILABLE') {
        if (s.checks >= 40) throw new NetworkError('LinkedIn is still processing the video after 20 minutes.', { permanent: true });
        return { status: 'continue', state: { ...s, checks: s.checks + 1 }, delay: 30 };
      }
    } catch (err) {
      // Member-only tokens can't read video status (write-only scope): post and let LinkedIn decide.
      if (!(err instanceof NetworkError) || err.status !== 403) throw err;
    }
    return createPost(ctx, { media: { id: s.video, title: ctx.text.split('\n')[0].slice(0, 200) } });
  },
};

// Pinterest API v5. A channel connects to one board; posts become image or video Pins on it.
// Video: register media → upload the file to the returned S3 form (one streamed POST) →
// wait until processing succeeds → create the Pin with source_type video_id.
import { call, NetworkError, expiresAt, images, video, firstLine, httpFailure } from './http.js';

const API = 'https://api.pinterest.com/v5';
const label = 'Pinterest';
const UPLOAD_TRIES = 3;
const READ_CHUNK = 8 * 1024 * 1024;

/**
 * POST the video to Pinterest's upload URL as multipart/form-data: every upload parameter as a
 * field, then the file. Streamed from storage in 8 MB reads, with an exact Content-Length.
 */
async function uploadVideo(ctx, v, uploadUrl, params) {
  const boundary = `----nexora${Date.now().toString(16)}`;
  const enc = new TextEncoder();
  const head = enc.encode(Object.entries(params).map(([k, val]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${val}\r\n`).join('')
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="video.mp4"\r\nContent-Type: ${v.mime}\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  let offset = 0;
  let stage = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (stage === 0) { controller.enqueue(head); stage = 1; return; }
      if (stage === 1) {
        if (offset < v.bytes) {
          const chunk = await ctx.readBytes(v, offset, Math.min(READ_CHUNK, v.bytes - offset));
          if (!chunk.length) throw new Error('The video file is shorter than expected');
          offset += chunk.length;
          controller.enqueue(new Uint8Array(chunk));
          return;
        }
        stage = 2;
      }
      controller.enqueue(tail);
      controller.close();
    },
  });
  let res;
  try {
    res = await fetch(uploadUrl, {
      method: 'POST', body, duplex: 'half',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': String(head.length + v.bytes + tail.length) },
    });
  } catch (err) {
    throw new NetworkError(`The video upload to Pinterest was interrupted (${err.cause?.code || err.message}). Will retry.`);
  }
  if (!res.ok) throw httpFailure(res.status, await res.text(), label);
}

const pinBody = (ctx, mediaSource) => {
  const body = { board_id: ctx.account.id, title: firstLine(ctx.text, 100), description: ctx.text.slice(0, 500), media_source: mediaSource };
  const link = ctx.text.match(/https?:\/\/\S+/)?.[0];
  if (link) body.link = link;
  return body;
};

async function createPin(ctx, mediaSource) {
  const r = await call(`${API}/pins`, { token: ctx.token.access_token, json: pinBody(ctx, mediaSource), label });
  return { status: 'published', external_id: r.id, url: `https://www.pinterest.com/pin/${r.id}/` };
}

/** Video Pin, resumable: register → upload (each try recorded first) → wait for processing → Pin. */
async function publishVideo(ctx, v) {
  const t = ctx.token.access_token;
  const s = ctx.state;
  if (!s.mediaId) {
    const m = await call(`${API}/media`, { token: t, json: { media_type: 'video' }, label });
    return { status: 'continue', state: { mediaId: m.media_id, uploadUrl: m.upload_url, params: m.upload_parameters || {}, tries: 0, checks: 0 }, delay: 0 };
  }
  if (!s.uploaded) {
    if (s.tries >= UPLOAD_TRIES) {
      throw new NetworkError(`The video could not be uploaded to Pinterest in ${UPLOAD_TRIES} tries (it may be too large to send within the time limit). Try a shorter or smaller video.`, { permanent: true });
    }
    // A big upload needs a fresh time budget: wait for the next run rather than start late.
    const needMs = 10_000 + v.bytes / (15 * 1024 * 1024) * 1000;
    if (ctx.timeLeft() < Math.min(needMs, 35_000)) return { status: 'continue', state: { ...s, triedAt: 0 }, delay: 1 };
    // Record each try (saved) before starting it, so a run cut off mid-upload still counts.
    // A try mark from this same run is fresh; an older one means that try ended or was cut off.
    if (!(Date.now() - (s.triedAt || 0) < 30_000)) {
      return { status: 'continue', state: { ...s, triedAt: Date.now(), tries: s.tries + 1 }, checkpoint: true };
    }
    await uploadVideo(ctx, v, s.uploadUrl, s.params);
    return { status: 'continue', state: { ...s, uploaded: true, triedAt: 0 }, delay: 10 };
  }
  const m = await call(`${API}/media/${s.mediaId}`, { token: t, label });
  if (m.status === 'failed') throw new NetworkError('Pinterest could not process the video. Check it is an MP4 or MOV in H.264.', { permanent: true });
  if (m.status !== 'succeeded') {
    if (s.checks >= 80) throw new NetworkError('Pinterest is still processing the video after 20 minutes.', { permanent: true });
    return { status: 'continue', state: { ...s, checks: s.checks + 1 }, delay: 15 };
  }
  return createPin(ctx, { source_type: 'video_id', media_id: String(s.mediaId), cover_image_key_frame_time: 1 });
}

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
    const v = video(ctx.media);
    if (v) return publishVideo(ctx, v);
    const imgs = images(ctx.media);
    if (!imgs.length) throw new NetworkError('Pinterest needs a photo or a video.', { permanent: true });
    const urls = [];
    for (const img of imgs.slice(0, 5)) urls.push(await ctx.mediaUrl(img));
    return createPin(ctx, urls.length === 1 ? { source_type: 'image_url', url: urls[0] }
      : { source_type: 'multiple_image_urls', items: urls.map((url) => ({ url })) });
  },
};

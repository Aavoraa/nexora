import { test } from 'node:test';
import assert from 'node:assert/strict';
import { httpFailure, NetworkError } from '../../server/networks/http.js';
import { escapeCommentary } from '../../server/networks/linkedin.js';
import { instagram } from '../../server/networks/meta.js';
import { youtube } from '../../server/networks/youtube.js';
import { x } from '../../server/networks/x.js';

/** Replace fetch for one test with `handler(url, init) → {status, body, headers}`; returns the call log. */
function fakeFetch(t, handler) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const r = handler(String(url), init, calls.length);
    const body = r.body === undefined ? null : (typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
    return new Response(body, { status: r.status || 200, headers: { 'content-type': 'application/json', ...(r.headers || {}) } });
  };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}

/** A publish context like delivery.js builds, with a fake media store. */
function ctx(media, extra = {}) {
  return {
    text: 'Open house this Saturday', media, token: { access_token: 'tok' }, creds: {}, state: {},
    account: { id: 'acct-1', name: 'Acct', extra: {} },
    mediaUrl: async (m) => `https://blob.example/${m.id}`,
    readBytes: async (m, start, len) => Buffer.alloc(Math.max(0, Math.min(len, m.bytes - start)), 1),
    timeLeft: () => 60_000,
    ...extra,
  };
}

/** Run an adapter to completion the way the delivery engine does (ignoring delays). */
async function runToEnd(adapter, c, maxSteps = 50) {
  for (let i = 0; i < maxSteps; i++) {
    const r = await adapter.publish(c);
    if (r.status === 'published') return r;
    c.state = r.state;
  }
  throw new Error('did not finish');
}

test('errors: 401 means reconnect, 429/5xx retry, other 4xx fail at once', () => {
  const e401 = httpFailure(401, { message: 'expired' }, 'X');
  assert.ok(e401 instanceof NetworkError && e401.reconnect && e401.permanent);
  assert.ok(!httpFailure(429, {}, 'X').permanent);
  assert.ok(!httpFailure(503, {}, 'X').permanent);
  const e400 = httpFailure(400, { error: { message: 'Bad caption' } }, 'Facebook');
  assert.ok(e400.permanent && !e400.reconnect);
  assert.equal(e400.message, 'Facebook: Bad caption');
});

test('LinkedIn commentary escapes reserved characters but keeps hashtags', () => {
  assert.equal(escapeCommentary('Rates (fixed) @ 7% *today* #homeloans # done'),
    'Rates \\(fixed\\) \\@ 7% \\*today\\* #homeloans \\# done');
});

test('Instagram: only JPEG photos', async () => {
  await assert.rejects(instagram.publish(ctx([{ id: 1, kind: 'image', mime: 'image/png', filename: 'a.png', bytes: 10 }])),
    (e) => e.permanent && /only accepts JPEG/.test(e.message));
  await assert.rejects(instagram.publish(ctx([])), /needs a photo or a video/);
});

test('Instagram reel: container → waits while processing → publishes with permalink', async (t) => {
  let checks = 0;
  const calls = fakeFetch(t, (u) => {
    if (u.endsWith('/acct-1/media')) return { body: { id: 'C1' } };
    if (u.includes('/C1?')) return { body: { status_code: ++checks < 2 ? 'IN_PROGRESS' : 'FINISHED' } };
    if (u.endsWith('/media_publish')) return { body: { id: 'M9' } };
    if (u.includes('/M9?')) return { body: { permalink: 'https://www.instagram.com/reel/abc/' } };
    return { status: 404, body: {} };
  });
  const c = ctx([{ id: 5, kind: 'video', mime: 'video/mp4', bytes: 1000 }]);
  const first = await instagram.publish(c);
  assert.equal(first.status, 'continue');
  assert.equal(first.delay, 30);
  assert.match(calls[0].init.body, /media_type=REELS/);
  assert.match(calls[0].init.body, /video_url=https%3A%2F%2Fblob.example%2F5/);
  c.state = first.state;
  const r = await runToEnd(instagram, c);
  assert.deepEqual(r, { status: 'published', external_id: 'M9', url: 'https://www.instagram.com/reel/abc/' });
});

test('YouTube: resumable upload in 16 MiB chunks, resuming from the byte the server confirms', async (t) => {
  const size = 40 * 1024 * 1024;
  const ranges = [];
  fakeFetch(t, (u, init) => {
    if (u.includes('uploadType=resumable')) return { headers: { location: 'https://upload.example/session1' } };
    if (u === 'https://upload.example/session1') {
      const cr = init.headers['Content-Range'];
      ranges.push(cr);
      const [, a, b] = cr.match(/bytes (\d+)-(\d+)\//);
      // The server keeps only half of the second chunk: the client must resume from there.
      if (ranges.length === 2) return { status: 308, headers: { range: `bytes=0-${Number(a) + 8 * 1024 * 1024 - 1}` } };
      if (Number(b) + 1 < size) return { status: 308, headers: { range: `bytes=0-${b}` } };
      return { status: 201, body: { id: 'vid123' } };
    }
    return { status: 404, body: {} };
  });
  const r = await runToEnd(youtube, ctx([{ id: 7, kind: 'video', mime: 'video/mp4', bytes: size, filename: 'tour.mp4' }]));
  assert.equal(r.url, 'https://www.youtube.com/watch?v=vid123');
  assert.equal(ranges[0], `bytes 0-16777215/${size}`);
  assert.equal(ranges[2], `bytes 25165824-41943039/${size}`, 'resumed after the confirmed byte');
});

test('YouTube: stops early when the time budget runs out and continues next run', async (t) => {
  fakeFetch(t, (u) => (u.includes('uploadType=resumable') ? { headers: { location: 'https://upload.example/s2' } } : { status: 404, body: {} }));
  const r = await youtube.publish(ctx([{ id: 8, kind: 'video', mime: 'video/mp4', bytes: 1e8 }], { timeLeft: () => 5_000 }));
  assert.equal(r.status, 'continue');
  assert.equal(r.state.session, 'https://upload.example/s2');
  assert.equal(r.state.offset, 0);
});

test('X video: initialize → append segments → finalize → status → post', async (t) => {
  let statusCalls = 0;
  const calls = fakeFetch(t, (u) => {
    if (u.endsWith('/media/upload/initialize')) return { body: { data: { id: 'MID' } } };
    if (u.endsWith('/MID/append')) return { status: 204 };
    if (u.endsWith('/MID/finalize')) return { body: { data: { id: 'MID', processing_info: { state: 'pending', check_after_secs: 2 } } } };
    if (u.includes('command=STATUS')) return { body: { data: { processing_info: { state: ++statusCalls < 2 ? 'in_progress' : 'succeeded' } } } };
    if (u.endsWith('/2/tweets')) return { status: 201, body: { data: { id: '1900', text: 'x' } } };
    return { status: 404, body: {} };
  });
  const c = ctx([{ id: 9, kind: 'video', mime: 'video/mp4', bytes: 9 * 1024 * 1024 }], { account: { id: 'u1', extra: { username: 'acme' } } });
  const r = await runToEnd(x, c);
  assert.equal(r.url, 'https://x.com/acme/status/1900');
  assert.equal(calls.filter((k) => k.url.endsWith('/append')).length, 3, '9 MB in 4 MB segments');
  const tweet = JSON.parse(calls.find((k) => k.url.endsWith('/2/tweets')).init.body);
  assert.deepEqual(tweet.media, { media_ids: ['MID'] });
});

test('Pinterest video: register → streamed form upload → wait for processing → video Pin', async (t) => {
  const { pinterest } = await import('../../server/networks/pinterest.js');
  let checks = 0;
  let upload = null;
  const calls = fakeFetch(t, (u, init) => {
    if (u.endsWith('/v5/media') && init.method === 'POST') {
      return { status: 201, body: { media_id: '555', media_type: 'video', upload_url: 'https://pinterest-media-upload.example/', upload_parameters: { key: 'uploads/555', policy: 'POLICY', 'x-amz-signature': 'SIG', 'Content-Type': 'multipart/form-data' } } };
    }
    if (u === 'https://pinterest-media-upload.example/') { upload = init; return { status: 204 }; }
    if (u.endsWith('/v5/media/555')) return { body: { media_id: '555', status: ++checks < 2 ? 'processing' : 'succeeded' } };
    if (u.endsWith('/v5/pins')) return { status: 201, body: { id: '9001' } };
    return { status: 404, body: {} };
  });
  const size = 20 * 1024 * 1024;
  const c = ctx([{ id: 3, kind: 'video', mime: 'video/mp4', bytes: size }], { account: { id: 'board-7', extra: {} } });

  // The first steps register and record the try (checkpoint) before any bytes are sent.
  let r = await pinterest.publish(c);
  c.state = r.state;
  r = await pinterest.publish(c);
  assert.equal(r.checkpoint, true);
  assert.equal(r.state.tries, 1);
  assert.equal(upload, null);
  c.state = r.state;

  const done = await runToEnd(pinterest, c);
  assert.deepEqual(done, { status: 'published', external_id: '9001', url: 'https://www.pinterest.com/pin/9001/' });

  // The upload is one multipart POST: the signed fields first, the file last, with an exact length.
  assert.match(upload.headers['Content-Type'], /^multipart\/form-data; boundary=/);
  const chunks = [];
  for await (const part of upload.body) chunks.push(Buffer.from(part));
  const sent = Buffer.concat(chunks);
  assert.equal(Number(upload.headers['Content-Length']), sent.length);
  const text = sent.toString('latin1');
  assert.ok(text.indexOf('name="policy"') < text.indexOf('name="file"'), 'fields before the file');
  assert.ok(sent.length > size && sent.length < size + 2000);

  const pin = JSON.parse(calls.find((k) => k.url.endsWith('/v5/pins')).init.body);
  assert.deepEqual(pin.media_source, { source_type: 'video_id', media_id: '555', cover_image_key_frame_time: 1 });
  assert.equal(pin.board_id, 'board-7');
});

test('Pinterest video: gives up with a clear reason after 3 cut-off upload tries', async () => {
  const { pinterest } = await import('../../server/networks/pinterest.js');
  const c = ctx([{ id: 4, kind: 'video', mime: 'video/mp4', bytes: 1000 }]);
  c.state = { mediaId: '1', uploadUrl: 'https://u.example/', params: {}, tries: 3, checks: 0, triedAt: 0 };
  await assert.rejects(pinterest.publish(c), (e) => e.permanent && /in 3 tries/.test(e.message));
});

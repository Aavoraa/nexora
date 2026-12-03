import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPayloadFromClientToken } from '@vercel/blob/client';
import { uploadTarget } from '../../server/storage-blob.js';

test('Blob upload token is limited to one file, its type and size, for a short time', async (t) => {
  const old = process.env.BLOB_READ_WRITE_TOKEN;
  process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_teststore123_notarealsecretjustfortests';
  t.after(() => { if (old === undefined) delete process.env.BLOB_READ_WRITE_TOKEN; else process.env.BLOB_READ_WRITE_TOKEN = old; });

  const key = 'ws/7/0123456789abcdef0123456789abcdef';
  const before = Date.now();
  const target = await uploadTarget(key, 'video/mp4', 60 * 1024 * 1024, 15 * 60);
  assert.equal(target.method, 'blob');
  assert.equal(target.pathname, key);
  assert.equal(target.access, 'private');
  assert.equal(target.contentType, 'video/mp4');
  assert.equal(target.multipart, true, 'files over 50 MB use multipart');
  assert.ok(!target.token.includes('notarealsecret'), 'the store secret is not handed to the browser');

  const p = getPayloadFromClientToken(target.token);
  assert.equal(p.pathname, key);
  assert.deepEqual(p.allowedContentTypes, ['video/mp4']);
  assert.equal(p.maximumSizeInBytes, 60 * 1024 * 1024);
  assert.equal(p.addRandomSuffix, false);
  assert.equal(p.allowOverwrite, false);
  assert.ok(p.validUntil > before && p.validUntil <= Date.now() + 15 * 60 * 1000);

  const small = await uploadTarget(key, 'image/png', 1000, 60);
  assert.equal(small.multipart, false);
});

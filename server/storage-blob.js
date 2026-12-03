/**
 * Vercel Blob driver for storage.js, used when BLOB_READ_WRITE_TOKEN is set (a Blob store
 * connected to the Vercel project). Files are PRIVATE blobs at the same keys as on disk.
 *
 * - Upload: a client token scoped to one pathname, content type and size, valid 15 minutes.
 *   The browser sends the bytes straight to Blob (functions accept at most 4.5 MB per request).
 * - View: our signed /media-store URL redirects to a short-lived presigned Blob URL.
 * - Reads for inspection use HTTP Range requests on a presigned URL.
 */
import { del, head, issueSignedToken, presignUrl, BlobNotFoundError } from '@vercel/blob';
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client';

const ACCESS = 'private';
const MULTIPART_FROM = 50 * 1024 * 1024; // Larger files go up in parallel, retried parts.

/** Client upload instructions for the browser (see uploadFile in public/js/app.js). */
export async function uploadTarget(key, mime, bytes, ttlSeconds) {
  const token = await generateClientTokenFromReadWriteToken({
    pathname: key,
    allowedContentTypes: [mime],
    maximumSizeInBytes: bytes,
    validUntil: Date.now() + ttlSeconds * 1000,
    addRandomSuffix: false,
    allowOverwrite: false,
  });
  return { method: 'blob', pathname: key, token, contentType: mime, access: ACCESS, multipart: bytes > MULTIPART_FROM };
}

// One read delegation for the whole store, reused until 10 minutes before it expires.
let delegation = null;
async function readDelegation() {
  if (!delegation || delegation.validUntil - Date.now() < 10 * 60_000) {
    delegation = await issueSignedToken({ pathname: '*', operations: ['get', 'head'], validUntil: Date.now() + 60 * 60_000 });
  }
  return delegation;
}

/** A presigned GET URL for the blob, valid for `ttlSeconds` (capped by the delegation). */
export async function signedGetUrl(key, ttlSeconds = 15 * 60) {
  const d = await readDelegation();
  const { presignedUrl } = await presignUrl(d, {
    operation: 'get', pathname: key, access: ACCESS, validUntil: Math.min(d.validUntil, Date.now() + ttlSeconds * 1000),
  });
  return presignedUrl;
}

export async function stat(key) {
  try {
    return (await head(key)).size;
  } catch (err) {
    if (err instanceof BlobNotFoundError) return null;
    throw err;
  }
}

export async function read(key, start, length) {
  if (length <= 0) return Buffer.alloc(0);
  const res = await fetch(await signedGetUrl(key, 60), { headers: { Range: `bytes=${start}-${start + length - 1}` } });
  if (res.status === 416) return Buffer.alloc(0);
  if (!res.ok) throw new Error(`Blob read failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  // A server that ignores Range sends the whole file: keep only the slice asked for.
  return res.status === 200 ? buf.subarray(start, start + length) : buf.subarray(0, length);
}

export async function remove(key) {
  try {
    await del(key);
  } catch (err) {
    if (!(err instanceof BlobNotFoundError)) throw err;
  }
}

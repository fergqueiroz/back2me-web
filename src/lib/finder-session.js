import crypto from 'node:crypto';

export const FINDER_COOKIE_NAME = 'b2m_finder_token';
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
export const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FINDER_SID_REGEX = /^finder_[a-f0-9]{32}$/;
const MAX_AUTHORIZED_TAGS = 20;
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

function getSigningKey(overrideSecret) {
  const rawSecret =
    overrideSecret ||
    process.env.FINDER_SESSION_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!rawSecret) {
    throw new Error('Server signing secret is not configured.');
  }

  return crypto
    .createHash('sha256')
    .update(`back2me-finder-session-v1:${rawSecret}`)
    .digest();
}

function hmacSign(payloadB64, secret) {
  return crypto
    .createHmac('sha256', getSigningKey(secret))
    .update(payloadB64)
    .digest('base64url');
}

function timingSafeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function generateFinderSessionId() {
  return `finder_${crypto.randomBytes(16).toString('hex')}`;
}

export function createFinderSessionPayload(existingSession, authorizedTagId, nowSec = Math.floor(Date.now() / 1000)) {
  const existingSid =
    existingSession && typeof existingSession.sid === 'string' && FINDER_SID_REGEX.test(existingSession.sid)
      ? existingSession.sid
      : generateFinderSessionId();

  const existingTags = Array.isArray(existingSession?.tags)
    ? existingSession.tags.filter((id) => isUuid(id))
    : [];

  const nextTags = existingTags.filter((id) => id !== authorizedTagId);
  if (isUuid(authorizedTagId)) {
    nextTags.push(authorizedTagId);
  }
  const boundedTags = nextTags.slice(-MAX_AUTHORIZED_TAGS);

  return {
    v: 1,
    sid: existingSid,
    tags: boundedTags,
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SECONDS,
  };
}

export function signFinderSession(payload, secret) {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = hmacSign(payloadB64, secret);
  return `${payloadB64}.${sig}`;
}

export function verifyFinderSession(token, { secret, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return null;

  let expectedSig;
  try {
    expectedSig = hmacSign(payloadB64, secret);
  } catch {
    return null;
  }

  if (!timingSafeMatch(sig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed || parsed.v !== 1) return null;
    if (typeof parsed.sid !== 'string' || !FINDER_SID_REGEX.test(parsed.sid)) return null;
    if (!Array.isArray(parsed.tags)) return null;
    if (typeof parsed.exp !== 'number' || parsed.exp <= nowSec) return null;

    return {
      v: 1,
      sid: parsed.sid,
      tags: parsed.tags.filter((id) => isUuid(id)),
      iat: parsed.iat,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export function isFinderAuthorizedForTag(session, tagId) {
  if (!session || !isUuid(tagId)) return false;
  return Array.isArray(session.tags) && session.tags.includes(tagId);
}

export function buildFinderCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  };
}

/**
 * Short-lived HMAC token bound to a single active tag's photo SSR render.
 * /api/media/tag-photo still checks live tag.status === 'active' in the DB on every request,
 * so permanently deactivated tags immediately return 403 even before token expiry.
 */
export function signTagPhotoToken(tagId, { ttlSeconds = 300, secret, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!isUuid(tagId)) {
    throw new Error('Invalid tagId for media token.');
  }
  const payload = {
    v: 1,
    kind: 'tag-photo',
    tagId,
    exp: nowSec + ttlSeconds,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = hmacSign(payloadB64, secret);
  return `${payloadB64}.${sig}`;
}

export function verifyTagPhotoToken(token, expectedTagId, { secret, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!token || typeof token !== 'string' || !isUuid(expectedTagId)) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sig] = parts;

  let expectedSig;
  try {
    expectedSig = hmacSign(payloadB64, secret);
  } catch {
    return false;
  }
  if (!timingSafeMatch(sig, expectedSig)) return false;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    return (
      parsed &&
      parsed.v === 1 &&
      parsed.kind === 'tag-photo' &&
      parsed.tagId === expectedTagId &&
      typeof parsed.exp === 'number' &&
      parsed.exp > nowSec
    );
  } catch {
    return false;
  }
}

export function extractTagPhotoStoragePath(photoUrl) {
  if (!photoUrl || typeof photoUrl !== 'string') return null;
  const trimmed = photoUrl.trim();
  if (!trimmed) return null;

  // 1. Proxy URL format: /api/media/tag-photo?tagId=<uuid>&p=<encodedPath>
  if (trimmed.startsWith('/api/media/tag-photo')) {
    try {
      const parsed = new URL(trimmed, 'http://localhost');
      const p = parsed.searchParams.get('p');
      if (p) return sanitizeStoragePath(p);
    } catch {
      return null;
    }
    return null;
  }

  // 2. Legacy Supabase public URL format: https://<ref>.supabase.co/storage/v1/object/public/tag-photos/<path>
  const legacyMarker = '/storage/v1/object/public/tag-photos/';
  const legacyIdx = trimmed.indexOf(legacyMarker);
  if (legacyIdx !== -1) {
    const rawPath = trimmed.slice(legacyIdx + legacyMarker.length).split('?')[0];
    try {
      return sanitizeStoragePath(decodeURIComponent(rawPath));
    } catch {
      return null;
    }
  }

  // 3. Direct relative object path: <userId>/<filename> or <legacyFilename>
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://') && !trimmed.startsWith('/')) {
    return sanitizeStoragePath(trimmed);
  }

  return null;
}

export function extractChatPhotoStoragePath(photoRef) {
  if (!photoRef || typeof photoRef !== 'string') return null;
  const trimmed = photoRef.trim();
  if (!trimmed) return null;

  // 1. Proxy URL format: /api/media/chat-photo?path=<encodedPath>&tagId=<uuid>
  if (trimmed.startsWith('/api/media/chat-photo')) {
    try {
      const parsed = new URL(trimmed, 'http://localhost');
      const p = parsed.searchParams.get('path');
      if (p) return sanitizeStoragePath(p);
    } catch {
      return null;
    }
    return null;
  }

  // 2. Legacy public URL format: .../storage/v1/object/public/chat-photos/<path>
  const legacyMarker = '/storage/v1/object/public/chat-photos/';
  const legacyIdx = trimmed.indexOf(legacyMarker);
  if (legacyIdx !== -1) {
    const rawPath = trimmed.slice(legacyIdx + legacyMarker.length).split('?')[0];
    try {
      return sanitizeStoragePath(decodeURIComponent(rawPath));
    } catch {
      return null;
    }
  }

  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://') && !trimmed.startsWith('/')) {
    return sanitizeStoragePath(trimmed);
  }

  return null;
}

export function sanitizeStoragePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  const clean = rawPath.trim();
  if (!clean || clean.length > 300) return null;
  if (clean.startsWith('/') || clean.includes('..') || clean.includes('\\') || clean.includes('\0')) {
    return null;
  }
  if (!/^[a-zA-Z0-9._/-]+$/.test(clean)) return null;
  return clean;
}

/**
 * Validates that a tag photo path belongs to the tag owner.
 * New uploads MUST live under `<ownerUserId>/<file>`.
 * Legacy root-level paths (no slash) are allowed only when already persisted on that tag row.
 */
export function isTagPhotoPathOwnedBy(objectPath, ownerUserId, { allowLegacyRootFile = true } = {}) {
  const clean = sanitizeStoragePath(objectPath);
  if (!clean || !isUuid(ownerUserId)) return false;

  if (clean.includes('/')) {
    const [folder, ...rest] = clean.split('/');
    return folder === ownerUserId && rest.length === 1 && rest[0].length > 0;
  }

  return allowLegacyRootFile;
}

export function buildTagPhotoProxyUrl(tagId, objectPath) {
  return `/api/media/tag-photo?tagId=${encodeURIComponent(tagId)}&p=${encodeURIComponent(objectPath)}`;
}

export function buildChatPhotoProxyUrl(tagId, objectPath, finderSessionId = null) {
  const base = `/api/media/chat-photo?tagId=${encodeURIComponent(tagId)}&path=${encodeURIComponent(objectPath)}`;
  if (finderSessionId) {
    return `${base}&session=${encodeURIComponent(finderSessionId)}`;
  }
  return base;
}

/**
 * Validates uploaded image MIME type, size limit (5 MB), and file header magic bytes.
 */
export function validateUploadedImage(buffer, declaredMimeType) {
  if (!buffer || buffer.length === 0) {
    return { valid: false, error: 'Image file is empty.' };
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    return { valid: false, error: 'Photo must be less than 5MB.' };
  }
  if (!declaredMimeType || !ALLOWED_IMAGE_MIME_TYPES.has(declaredMimeType.toLowerCase())) {
    return { valid: false, error: 'Only JPEG, PNG, WebP, and GIF images are allowed.' };
  }

  const detected = detectImageMimeFromBytes(buffer);
  if (!detected || !ALLOWED_IMAGE_MIME_TYPES.has(detected)) {
    return { valid: false, error: 'File content is not a valid supported image.' };
  }

  return {
    valid: true,
    mimeType: detected,
    extension: MIME_TO_EXT[detected],
  };
}

export function detectImageMimeFromBytes(buf) {
  if (!buf || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // GIF: GIF87a or GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

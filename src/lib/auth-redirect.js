const DUMMY_ORIGIN = 'https://back2me-internal.invalid';
const DISALLOWED_REDIRECT_PATHS = new Set(['/login', '/auth/callback']);

/**
 * Strictly validates an internal post-authentication redirect destination.
 *
 * Security guarantees:
 *   - Accepts ONLY relative single-slash internal paths (preserving valid query
 *     strings such as `/dashboard/chat?session=<id>`, `/dashboard/alerts`,
 *     `/checkout?plan=plus&billing=annual`, `/admin/...`, `/update-password`).
 *   - Rejects external URLs, protocol-relative URLs (`//evil.com`), backslashes,
 *     ASCII control characters, encoded slash/backslash bypasses (`/%2f`, `/%5c`),
 *     and redirect loops back to `/login` or `/auth/callback`.
 *   - Parses against a fixed dummy origin and verifies the resolved URL stays
 *     strictly on that exact origin.
 */
export function sanitizeAuthRedirect(rawTarget, fallback = '/dashboard') {
  if (typeof rawTarget !== 'string') return fallback;
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.length > 2048) return fallback;

  // Reject ASCII control characters, backslashes, or non-leading-slash inputs
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) return fallback;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return fallback;

  // Reject encoded slash/backslash/control-char smuggling in the path portion
  const pathOnlyRaw = trimmed.split(/[?#]/, 1)[0];
  if (/^\/%(?:2f|5c|09|0a|0d)/i.test(pathOnlyRaw) || /%5c/i.test(pathOnlyRaw)) {
    return fallback;
  }

  let parsed;
  try {
    parsed = new URL(trimmed, DUMMY_ORIGIN);
  } catch {
    return fallback;
  }

  if (parsed.origin !== DUMMY_ORIGIN) return fallback;
  if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return fallback;
  if (parsed.username || parsed.password) return fallback;

  const normalizedPath = parsed.pathname.replace(/\/+$/, '') || '/';
  if (DISALLOWED_REDIRECT_PATHS.has(normalizedPath)) {
    return fallback;
  }

  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * Resolves a validated same-origin URL object for server-side redirects,
 * verifying the final resolved URL shares the exact origin of `requestUrl`.
 */
export function buildSafeRedirectUrl(rawTarget, requestUrl, fallback = '/dashboard') {
  const safePath = sanitizeAuthRedirect(rawTarget, fallback);
  const base = new URL(requestUrl);
  const resolved = new URL(safePath, base.origin);
  if (resolved.origin !== base.origin) {
    return new URL(fallback, base.origin);
  }
  return resolved;
}

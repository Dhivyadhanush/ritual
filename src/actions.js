import crypto from 'node:crypto';

export const ACTION_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Normalise URLSearchParams, a plain object or an array of pairs into a list
 * of [key, value] string pairs. Duplicate keys are preserved; the `t` token
 * parameter itself is never part of the signed payload.
 */
function paramEntries(params) {
  const entries = [];
  const add = (key, value) => {
    if (key === 't') return;
    if (Array.isArray(value)) {
      for (const item of value) add(key, item);
      return;
    }
    entries.push([String(key), value == null ? '' : String(value)]);
  };

  if (!params) return entries;
  if (params instanceof URLSearchParams) {
    for (const [key, value] of params) add(key, value);
    return entries;
  }
  if (Array.isArray(params)) {
    for (const pair of params) {
      if (Array.isArray(pair) && pair.length >= 2) add(pair[0], pair[1]);
    }
    return entries;
  }
  if (typeof params === 'object') {
    for (const [key, value] of Object.entries(params)) add(key, value);
  }
  return entries;
}

/**
 * Deterministic string signed by the HMAC. Sorting by key then value makes the
 * signature independent of query-parameter order while still covering every
 * value, so a token for one habit/date cannot be replayed for another.
 */
function canonicalString(pathname, params, exp) {
  const pairs = paramEntries(params)
    .map(([key, value]) => [encodeURIComponent(key), encodeURIComponent(value)])
    .sort(([aKey, aValue], [bKey, bValue]) => {
      if (aKey !== bKey) return aKey < bKey ? -1 : 1;
      if (aValue !== bValue) return aValue < bValue ? -1 : 1;
      return 0;
    })
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  return `${pathname}?${pairs}${pairs ? '&' : ''}exp=${exp}`;
}

function hmac(secret, canonical) {
  return crypto.createHmac('sha256', secret).update(canonical).digest('base64url');
}

/**
 * Create a short-lived, action-scoped token: `v1.<expUnixSeconds>.<hmac>`.
 * The secret is configured via ACTION_TOKEN. Tokens expire after `ttlSeconds`
 * (7 days by default, matching the dashboard session lifetime).
 */
export function signAction(
  secret,
  pathname,
  params,
  { now = Date.now(), ttlSeconds = ACTION_TOKEN_TTL_SECONDS } = {},
) {
  if (typeof secret !== 'string' || !secret) {
    throw new TypeError('Action signing secret is required');
  }
  const exp = Math.floor(now / 1000) + Math.max(0, Math.floor(ttlSeconds));
  return `v1.${exp}.${hmac(secret, canonicalString(pathname, params, exp))}`;
}

/**
 * Verify the format, expiry and HMAC of an action token. Returns false for any
 * malformed input rather than throwing, so request handlers can fail closed.
 */
export function verifyActionToken(
  secret,
  pathname,
  params,
  token,
  { now = Date.now() } = {},
) {
  if (typeof secret !== 'string' || !secret) return false;
  if (typeof token !== 'string') return false;
  const match = /^v1\.(\d{1,12})\.([A-Za-z0-9_-]+)$/.exec(token);
  if (!match) return false;

  const exp = Number(match[1]);
  if (!Number.isSafeInteger(exp) || exp <= 0) return false;
  if (exp < now / 1000) return false;

  let canonical;
  try {
    canonical = canonicalString(pathname, params, exp);
  } catch {
    return false;
  }

  const expected = Buffer.from(hmac(secret, canonical), 'base64url');
  const supplied = Buffer.from(match[2], 'base64url');
  return expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
}
